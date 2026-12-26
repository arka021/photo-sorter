"""
Phase 4 (part 1): find faces in each photo and store them.
For every face: its box in the 512 px preview's pixels (bbox, the web app draws with it),
its box in the work copy's pixels (work_bbox; on the original: divide by photos.work_scale),
the detector's confidence (score), and a 512-number face fingerprint (embedding).
Faces of the same person get very similar fingerprints, so they can be grouped
(cluster_faces.py) and searched (face_worker.py, used by the web app).

Faces are found in the photo's upright 1600 px WORK COPY (work/<id>.jpg, made by
analyze_photos.py), never in the original: the original was opened once, there.

A photo whose faces were found is marked (photos.faces_at) and saved every SAVE_EVERY
photos, so a stopped run (Pause in the web app) goes on with the photos not done yet.

Usage (from the ai folder, venv active):
    python scan_faces.py                       # every client, photos not done yet
    python scan_faces.py --client 3            # one client
    python scan_faces.py --client 3 --redo     # find every face of that client again
"""

import sys
from pathlib import Path

import psycopg2
from PIL import Image

from face_engine import FaceEngine
from progress import Progress
from scan_exif import client_filter, load_config


def open_upright(original: str, preview: str) -> Image.Image:
    """The original photo, upright, decoded at about 1600 px (RAW: the JPEG inside it).
    Falls back to the preview if the original is gone. Used by quality_check.py."""
    from analyze_photos import picture  # noqa: PLC0415  (only needed here)

    try:
        img, _size = picture(Path(original).read_bytes(), Path(original))
        return img
    except Exception as e:  # noqa: BLE001
        print(f"  original not readable ({e}), using preview: {original}")
        return Image.open(preview)

SAVE_EVERY = 20


def main():
    client_id = client_filter()
    redo = "--redo" in sys.argv
    engine = FaceEngine()

    conn = psycopg2.connect(**load_config())
    try:
        with conn.cursor() as cur:
            # columns added after the first version (only does something the first time)
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS embedding REAL[]")
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS score REAL")
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS work_bbox INT[]")
            cur.execute("ALTER TABLE photos ADD COLUMN IF NOT EXISTS faces_at TIMESTAMPTZ")
            if redo:
                cur.execute(
                    "UPDATE photos SET faces_at = NULL WHERE %s::int IS NULL OR client_id = %s",
                    (client_id, client_id),
                )
            conn.commit()

            cur.execute(
                "SELECT id, work_path, preview_path FROM photos "
                "WHERE (%s::int IS NULL OR client_id = %s) AND faces_at IS NULL ORDER BY id",
                (client_id, client_id),
            )
            photos = cur.fetchall()
            missing = [p for p in photos if not (p[1] and p[2])]
            photos = [p for p in photos if p[1] and p[2]]
            print(f"Looking for faces in {len(photos)} photos")
            if missing:
                print(f"  {len(missing)} photos have no work copy yet (run analyze_photos.py): skipped")

            progress = Progress(total=len(photos))
            total_faces = 0
            for i, (photo_id, work_path, preview_path) in enumerate(photos, 1):
                progress.working_on(Path(work_path).name)
                try:
                    img = Image.open(work_path)  # already upright and 1600 px
                    (work_w, work_h), faces = engine.find(img)
                    prev_w, prev_h = Image.open(preview_path).size  # reads only the header
                except Exception as e:  # noqa: BLE001
                    print(f"  skipped {Path(work_path).name}: {e}")
                    progress.advance(error=True)
                    continue

                # faces left from a run that stopped half-way through this photo
                cur.execute("DELETE FROM faces WHERE photo_id = %s", (photo_id,))
                sx, sy = prev_w / work_w, prev_h / work_h
                for f in faces:
                    x, y, w, h = f["box"]
                    work_bbox = [round(x), round(y), max(1, round(w)), max(1, round(h))]
                    bbox = [round(x * sx), round(y * sy), max(1, round(w * sx)), max(1, round(h * sy))]
                    cur.execute(
                        "INSERT INTO faces (photo_id, bbox, work_bbox, embedding, score) VALUES (%s, %s, %s, %s, %s)",
                        (photo_id, bbox, work_bbox, [float(v) for v in f["embedding"]], f["prob"]),
                    )
                    total_faces += 1
                cur.execute("UPDATE photos SET faces_at = now() WHERE id = %s", (photo_id,))
                progress.advance()
                if i % SAVE_EVERY == 0:
                    conn.commit()  # a stopped run keeps what was done

                if i % 5 == 0 or i == len(photos):
                    print(f"  done {i}/{len(photos)} photos, {total_faces} faces so far")
            conn.commit()
            progress.finish()

        print(f"Finished. {total_faces} faces stored.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
