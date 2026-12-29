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
    python scan_faces.py --client 3 --add-missed   # add faces an older, coarser scan missed (keeps the rest)

When the work copy was removed, the client folder's copy (photos.client_file) or the original is read
instead (only read, never changed).
"""

import sys
from pathlib import Path

import psycopg2
from PIL import Image

from face_engine import MIN_FACE, FaceEngine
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


def work_picture(work_path, client_file, original, preview):
    """The upright 1600 px picture faces are found in: the work copy, or, when it was removed,
    the client folder's copy or the original, decoded again (never changed)."""
    if work_path and Path(work_path).is_file():
        return Image.open(work_path)
    for source in (client_file, original):
        if source and Path(source).is_file():
            return open_upright(source, preview)
    raise FileNotFoundError("no work copy, client folder copy or original")


def overlaps(a, b, limit=0.3):
    """Two boxes [x, y, w, h] cover mostly the same place (intersection over union)."""
    ix = max(0, min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1]))
    inter = ix * iy
    return inter / float(a[2] * a[3] + b[2] * b[3] - inter) > limit


def main():
    client_id = client_filter()
    redo = "--redo" in sys.argv
    # --add-missed: look again in photos scanned with a bigger smallest-face size (MIN_FACE was 40)
    # and ADD the faces not stored yet. Stored faces, their person numbers and names stay as they are.
    add_missed = "--add-missed" in sys.argv
    engine = FaceEngine()

    conn = psycopg2.connect(**load_config())
    try:
        with conn.cursor() as cur:
            # columns added after the first version (only does something the first time)
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS embedding REAL[]")
            cur.execute("ALTER TABLE photos ADD COLUMN IF NOT EXISTS faces_min_px INT")
            if redo:
                cur.execute(
                    "UPDATE photos SET faces_at = NULL WHERE %s::int IS NULL OR client_id = %s",
                    (client_id, client_id),
                )
            conn.commit()

            todo = ("faces_at IS NOT NULL AND (faces_min_px IS NULL OR faces_min_px > %s)" if add_missed
                    else "faces_at IS NULL AND %s::int IS NOT NULL")
            cur.execute(
                "SELECT id, work_path, preview_path, client_file, path FROM photos "
                f"WHERE (%s::int IS NULL OR client_id = %s) AND {todo} ORDER BY id",
                (client_id, client_id, MIN_FACE),
            )
            photos = cur.fetchall()
            missing = [p for p in photos if not p[2]]
            photos = [p for p in photos if p[2]]
            print(f"Looking for {'missed ' if add_missed else ''}faces in {len(photos)} photos")
            if missing:
                print(f"  {len(missing)} photos have no preview yet (run analyze_photos.py): skipped")

            progress = Progress(total=len(photos))
            total_faces = 0
            for i, (photo_id, work_path, preview_path, client_file, original) in enumerate(photos, 1):
                progress.working_on(Path(client_file or original or work_path or "").name)
                try:
                    img = work_picture(work_path, client_file, original, preview_path)
                    (work_w, work_h), faces = engine.find(img)
                    prev_w, prev_h = Image.open(preview_path).size  # reads only the header
                    del img
                except Exception as e:  # noqa: BLE001
                    print(f"  skipped {Path(original or work_path or '').name}: {e}")
                    progress.advance(error=True)
                    continue

                sx, sy = prev_w / work_w, prev_h / work_h
                if add_missed:
                    cur.execute("SELECT bbox FROM faces WHERE photo_id = %s", (photo_id,))
                    stored = [r[0] for r in cur.fetchall()]
                else:
                    # faces left from a run that stopped half-way through this photo
                    cur.execute("DELETE FROM faces WHERE photo_id = %s", (photo_id,))
                    stored = []
                for f in faces:
                    x, y, w, h = f["box"]
                    work_bbox = [round(x), round(y), max(1, round(w)), max(1, round(h))]
                    bbox = [round(x * sx), round(y * sy), max(1, round(w * sx)), max(1, round(h * sy))]
                    if any(overlaps(bbox, b) for b in stored):
                        continue  # already stored
                    cur.execute(
                        "INSERT INTO faces (photo_id, bbox, work_bbox, embedding, score) VALUES (%s, %s, %s, %s, %s)",
                        (photo_id, bbox, work_bbox, [float(v) for v in f["embedding"]], f["prob"]),
                    )
                    total_faces += 1
                cur.execute("UPDATE photos SET faces_at = coalesce(faces_at, now()), faces_min_px = %s WHERE id = %s",
                            (MIN_FACE, photo_id))
                progress.advance()
                if i % SAVE_EVERY == 0:
                    conn.commit()  # a stopped run keeps what was done

                if i % 5 == 0 or i == len(photos):
                    print(f"  done {i}/{len(photos)} photos, {total_faces} {'new ' if add_missed else ''}faces so far")
            conn.commit()
            progress.finish()

        print(f"Finished. {total_faces} {'new ' if add_missed else ''}faces stored."
              + (" Group them into people: cluster_faces.py" if add_missed and total_faces else ""))
    finally:
        conn.close()


if __name__ == "__main__":
    main()
