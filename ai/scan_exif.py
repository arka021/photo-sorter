"""
Phase 1: scan a folder of DSLR photos (JPG and RAW), read EXIF metadata
with exiftool, and store it in PostgreSQL. Originals are never modified.

Usage:
    python scan_exif.py "D:\\Photos\\ClientA"

Requires:
    - exiftool.exe on PATH (https://exiftool.org)
    - .env file in the project root (see .env.example)
"""

import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

PHOTO_EXTENSIONS = {
    ".jpg", ".jpeg", ".png",
    # Common DSLR RAW formats
    ".nef", ".cr2", ".cr3", ".arw", ".dng", ".orf", ".raf", ".rw2",
}

EXIF_TAGS = [
    "-DateTimeOriginal",
    "-Make",
    "-Model",
    "-ImageWidth",
    "-ImageHeight",
]


def load_config():
    project_root = Path(__file__).resolve().parent.parent
    load_dotenv(project_root / ".env")
    return {
        "host": os.getenv("POSTGRES_HOST", "localhost"),
        "port": int(os.getenv("POSTGRES_PORT", "5432")),
        "dbname": os.getenv("POSTGRES_DB", "photo_sorter"),
        "user": os.getenv("POSTGRES_USER", "photo"),
        "password": os.getenv("POSTGRES_PASSWORD", "change_me"),
    }


def client_filter():
    """`--client N` on the command line: work on that client only. None means every client."""
    if "--client" not in sys.argv:
        return None
    i = sys.argv.index("--client")
    try:
        return int(sys.argv[i + 1])
    except (IndexError, ValueError):
        print("--client needs a client id, e.g. --client 3")
        sys.exit(1)


def find_photos(root: Path):
    for path in root.rglob("*"):
        if path.is_file() and path.suffix.lower() in PHOTO_EXTENSIONS:
            yield path


def read_exif_batch(paths):
    """Run exiftool once on a batch of files. Much faster than one call per file."""
    if not paths:
        return []
    cmd = ["exiftool", "-j", "-n", *EXIF_TAGS, *[str(p) for p in paths]]
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    if result.returncode not in (0, 1):  # exiftool returns 1 on minor warnings
        raise RuntimeError(f"exiftool failed: {result.stderr}")
    return json.loads(result.stdout or "[]")


def parse_taken_at(value):
    if not value:
        return None
    # EXIF format: "2026:12:01 14:33:10"
    try:
        return datetime.strptime(value, "%Y:%m:%d %H:%M:%S")
    except ValueError:
        return None


def upsert_photo(cur, client_id, record):
    path = record["SourceFile"]
    file_size = Path(path).stat().st_size
    cur.execute(
        """
        INSERT INTO photos
            (client_id, path, file_size, width, height, taken_at, camera_make, camera_model)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        ON CONFLICT (path) DO UPDATE SET
            file_size = EXCLUDED.file_size,
            width = EXCLUDED.width,
            height = EXCLUDED.height,
            taken_at = EXCLUDED.taken_at,
            camera_make = EXCLUDED.camera_make,
            camera_model = EXCLUDED.camera_model,
            scanned_at = now()
        """,
        (
            client_id,
            path,
            file_size,
            record.get("ImageWidth"),
            record.get("ImageHeight"),
            parse_taken_at(record.get("DateTimeOriginal")),
            record.get("Make"),
            record.get("Model"),
        ),
    )


def main():
    if len(sys.argv) < 2:
        print("Usage: python scan_exif.py <photo_folder> [client_name]")
        sys.exit(1)

    root = Path(sys.argv[1])
    client_name = sys.argv[2] if len(sys.argv) > 2 else root.name

    if not root.is_dir():
        print(f"Folder not found: {root}")
        sys.exit(1)

    photos = list(find_photos(root))
    print(f"Found {len(photos)} photo files in {root}")

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            cur.execute(
                "INSERT INTO clients (name) VALUES (%s) RETURNING id",
                (client_name,),
            )
            client_id = cur.fetchone()[0]

            batch_size = 50
            done = 0
            for i in range(0, len(photos), batch_size):
                batch = photos[i : i + batch_size]
                for record in read_exif_batch(batch):
                    upsert_photo(cur, client_id, record)
                    done += 1
                print(f"  stored {done}/{len(photos)}")
        print(f"Done. Client '{client_name}' (id={client_id}) scanned.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()