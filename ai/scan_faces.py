"""
Phase 4 (part 1): find faces in each photo and store them.
For every face: its box (bbox, in the 512 px preview's pixels, for the web app),
the detector's confidence (score), and a 512-number face fingerprint (embedding).
Faces of the same person get very similar fingerprints, so they can be grouped
(cluster_faces.py) and searched (face_worker.py, used by the web app).

Faces are found in an upright 1600 px copy of the ORIGINAL photo (see face_engine.py),
not in the small preview, so faces in group photos are found too.

Usage (from the ai folder, venv active):
    python scan_faces.py               # every client (all faces are found again)
    python scan_faces.py --client 3    # one client; other clients' faces are kept
"""

from pathlib import Path

import psycopg2
from PIL import Image

from analyze_photos import load_image
from face_engine import FaceEngine, upright
from scan_exif import client_filter, load_config


def open_upright(original: str, preview: str) -> Image.Image:
    """The original photo, upright. Falls back to the preview if the original is gone."""
    try:
        return upright(load_image(Path(original)))
    except Exception as e:
        print(f"  original not readable ({e}), using preview: {original}")
        return Image.open(preview)


def main():
    client_id = client_filter()
    engine = FaceEngine()

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            # columns added after the first version (only does something the first time)
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS embedding REAL[]")
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS score REAL")

            # start fresh each run
            if client_id is None:
                cur.execute("TRUNCATE faces")
                cur.execute(
                    "SELECT id, path, preview_path FROM photos WHERE preview_path IS NOT NULL ORDER BY id"
                )
            else:
                cur.execute(
                    "DELETE FROM faces WHERE photo_id IN (SELECT id FROM photos WHERE client_id = %s)",
                    (client_id,),
                )
                cur.execute(
                    "SELECT id, path, preview_path FROM photos "
                    "WHERE preview_path IS NOT NULL AND client_id = %s ORDER BY id",
                    (client_id,),
                )
            photos = cur.fetchall()
            print(f"Looking for faces in {len(photos)} photos")

            total_faces = 0
            for i, (photo_id, path, preview_path) in enumerate(photos, 1):
                try:
                    img = open_upright(path, preview_path)
                    (work_w, work_h), faces = engine.find(img)
                    prev_w, prev_h = Image.open(preview_path).size
                except Exception as e:
                    print(f"  skipped {path}: {e}")
                    continue

                # boxes are stored in preview pixels (what the web app shows)
                sx, sy = prev_w / work_w, prev_h / work_h
                for f in faces:
                    x, y, w, h = f["box"]
                    bbox = [round(x * sx), round(y * sy), max(1, round(w * sx)), max(1, round(h * sy))]
                    cur.execute(
                        "INSERT INTO faces (photo_id, bbox, embedding, score) VALUES (%s, %s, %s, %s)",
                        (photo_id, bbox, [float(v) for v in f["embedding"]], f["prob"]),
                    )
                    total_faces += 1

                if i % 5 == 0 or i == len(photos):
                    print(f"  done {i}/{len(photos)} photos, {total_faces} faces so far")

        print(f"Finished. {total_faces} faces stored.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
