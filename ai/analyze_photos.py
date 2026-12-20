"""
Phase 2 (part 1): for every photo in the database, compute
- sha256 (exact duplicate detection)
- phash (look-alike detection)
- a small 512px preview JPEG (originals are never changed)

Usage (from the ai folder, venv active):
    python analyze_photos.py               # every client
    python analyze_photos.py --client 3    # one client
"""

import hashlib
import io
import subprocess
from pathlib import Path

import imagehash
import psycopg2
from PIL import Image, ImageOps

from scan_exif import client_filter, load_config

RAW_EXTENSIONS = {".nef", ".cr2", ".cr3", ".arw", ".dng", ".orf", ".raf", ".rw2"}
PREVIEW_SIZE = 512
PREVIEW_DIR = Path(__file__).resolve().parent.parent / "previews"


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


# EXIF Orientation value -> how to turn the image upright (same table Pillow's exif_transpose uses)
ORIENTATION = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}


def load_image(path: Path) -> Image.Image:
    if path.suffix.lower() in RAW_EXTENSIONS:
        # RAW files contain a small JPEG inside; take that instead
        data = subprocess.run(
            ["exiftool", "-b", "-PreviewImage", str(path)], capture_output=True
        ).stdout
        if not data:
            data = subprocess.run(
                ["exiftool", "-b", "-JpgFromRaw", str(path)], capture_output=True
            ).stdout
        img = Image.open(io.BytesIO(data))
        img.load()
        # The embedded JPEG usually has no rotation of its own: the camera writes it in the
        # RAW file instead. Without this, portrait RAW photos come out sideways.
        if img.getexif().get(0x0112, 1) == 1:
            value = subprocess.run(
                ["exiftool", "-n", "-s3", "-Orientation", str(path)], capture_output=True, text=True
            ).stdout.strip()
            if value.isdigit() and int(value) in ORIENTATION:
                img = img.transpose(ORIENTATION[int(value)])
        return img
    return Image.open(path)


def process(cur, photo_id: int, path_str: str):
    path = Path(path_str)
    img = ImageOps.exif_transpose(load_image(path)).convert("RGB")
    img.thumbnail((PREVIEW_SIZE, PREVIEW_SIZE))

    preview_file = PREVIEW_DIR / f"{photo_id}.jpg"
    img.save(preview_file, "JPEG", quality=85)

    cur.execute(
        "UPDATE photos SET sha256 = %s, phash = %s, preview_path = %s WHERE id = %s",
        (sha256_of(path), str(imagehash.phash(img)), str(preview_file), photo_id),
    )


def main():
    PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
    client_id = client_filter()

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            if client_id is None:
                cur.execute("SELECT id, path FROM photos WHERE preview_path IS NULL ORDER BY id")
            else:
                cur.execute(
                    "SELECT id, path FROM photos WHERE preview_path IS NULL AND client_id = %s ORDER BY id",
                    (client_id,),
                )
            rows = cur.fetchall()
            print(f"{len(rows)} photos need processing")

            for i, (photo_id, path) in enumerate(rows, 1):
                try:
                    process(cur, photo_id, path)
                except Exception as e:
                    print(f"  skipped {path}: {e}")
                    continue
                if i % 10 == 0 or i == len(rows):
                    print(f"  done {i}/{len(rows)}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()