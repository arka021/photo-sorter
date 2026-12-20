"""
Phase 1: scan a folder of DSLR photos (JPG and RAW), read EXIF metadata
with exiftool, and store it in PostgreSQL. Originals are never modified.

RAW+JPG pairs: a RAW file and a JPG with the same name (case ignored) in the same folder
are one shot. Only the JPG becomes a photo (later steps make its preview, hashes,
duplicates and faces); the RAW is linked to it in photo_companions (path and size only,
db/raw_companions.sql). A RAW without a JPG, or a JPG without a RAW, is a normal photo.
No file is moved or deleted.

Usage:
    python scan_exif.py "D:\\Photos\\ClientA"

Requires:
    - exiftool.exe on PATH (https://exiftool.org)
    - .env file in the project root (see .env.example)
"""

import os
import sys
from datetime import datetime
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

from exif_tool import exiftool
from progress import Progress

JPG_EXTENSIONS = {".jpg", ".jpeg"}
# Common DSLR RAW formats
RAW_EXTENSIONS = {".nef", ".cr2", ".cr3", ".arw", ".dng", ".orf", ".raf", ".rw2"}
PHOTO_EXTENSIONS = JPG_EXTENSIONS | RAW_EXTENSIONS | {".png"}
# what exiftool's FileType says for those (MPO: JPEG with two pictures; NRW: small Nikon RAW)
PHOTO_FILE_TYPES = {"JPEG", "MPO", "PNG", "NEF", "NRW", "CR2", "CR3", "ARW", "DNG", "ORF", "RAF", "RW2", "TIFF"}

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


def split_pairs(paths):
    """Find RAW+JPG pairs: same folder and same name without the extension, case ignored.
    Returns (photos, companions): the files to process as photos, and for each JPG that
    has a RAW partner, its RAW files ({jpg path: [raw paths]})."""
    shots = {}
    for p in paths:
        key = (str(p.parent).lower(), p.stem.lower())  # Windows names: case doesn't matter
        shots.setdefault(key, []).append(p)

    photos, companions = [], {}
    for files in shots.values():
        jpgs = sorted(f for f in files if f.suffix.lower() in JPG_EXTENSIONS)
        raws = sorted(f for f in files if f.suffix.lower() in RAW_EXTENSIONS)
        if jpgs and raws:
            photos.extend(jpgs)            # the JPG (or JPGs) are the photo
            companions[jpgs[0]] = raws     # the RAW rides along with the first JPG
            photos.extend(f for f in files if f not in jpgs and f not in raws)  # e.g. a PNG
        else:
            photos.extend(files)           # RAW alone, JPG alone, PNG: normal photos
    return sorted(photos), companions


def link_companions(cur, photo_id, raws):
    """Store the RAW files of a JPG photo. A RAW that an older scan stored as a photo of its
    own stops being one (its row, and with it its faces and duplicate entries, go; the file stays)."""
    for raw in raws:
        path = raw.as_posix()  # same form as photos.path (exiftool writes C:/a/b.jpg)
        cur.execute(
            """
            INSERT INTO photo_companions (photo_id, path, file_size) VALUES (%s, %s, %s)
            ON CONFLICT (path) DO UPDATE SET photo_id = EXCLUDED.photo_id, file_size = EXCLUDED.file_size
            """,
            (photo_id, path, raw.stat().st_size),
        )
        cur.execute("DELETE FROM photos WHERE path = %s", (path,))


def read_exif_batch(paths):
    """One exiftool command for a batch of files, on the exiftool kept running (exif_tool.py).
    Returns (records, problems): a file exiftool can't read is listed in problems, and the
    scan goes on with the others."""
    names = [p.as_posix() for p in paths]
    try:
        # -FileType: what the file really is, whatever its name says (a broken "photo" is e.g. TXT)
        # -Error: exiftool only reports a read error when asked for it
        records = exiftool.json(names, [*EXIF_TAGS, "-FileType", "-Error"])
    except Exception as e:  # noqa: BLE001  (e.g. exiftool crashed on one file)
        if len(paths) == 1:
            return [], [f"{names[0]}: {e}"]
        records, problems = [], []
        for p in paths:  # find the bad file: one by one
            r, pr = read_exif_batch([p])
            records += r
            problems += pr
        return records, problems

    for r in records:
        if "Error" not in r and r.get("FileType") not in PHOTO_FILE_TYPES:
            r["Error"] = f"not a photo (exiftool sees {r.get('FileType') or 'an unknown file'})"
    problems = [f"{r['SourceFile']}: {r['Error']}" for r in records if "Error" in r]
    records = [r for r in records if "Error" not in r]
    returned = {r["SourceFile"] for r in records} | {pr.split(": ")[0] for pr in problems}
    problems += [f"{n}: not readable" for n in names if n not in returned]
    return records, problems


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
        RETURNING id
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
    return cur.fetchone()[0]


def main():
    # --client-id N: put the photos into client N instead of a new client (the web app's
    # Resume, when an import was paused during this step)
    args = sys.argv[1:]
    existing_client = None
    if "--client-id" in args:
        i = args.index("--client-id")
        existing_client = int(args[i + 1])
        del args[i:i + 2]
    if not args:
        print("Usage: python scan_exif.py <photo_folder> [client_name] [--client-id N]")
        sys.exit(1)

    root = Path(args[0])
    client_name = args[1] if len(args) > 1 else root.name

    if not root.is_dir():
        print(f"Folder not found: {root}")
        sys.exit(1)

    files = list(find_photos(root))
    photos, companions = split_pairs(files)
    raw_of = {jpg.as_posix(): raws for jpg, raws in companions.items()}
    print(f"Found {len(files)} photo files in {root}: {len(companions)} RAW+JPG pairs, "
          f"{len(photos)} to process as photos")

    conn = psycopg2.connect(**load_config())
    problems = []
    try:
        # one exiftool for the whole scan; closed at the end of the block, also after an error
        with exiftool, conn, conn.cursor() as cur:
            if existing_client is not None:
                client_id = existing_client
            else:
                cur.execute(
                    "INSERT INTO clients (name) VALUES (%s) RETURNING id",
                    (client_name,),
                )
                client_id = cur.fetchone()[0]
            print(f"Client id={client_id}")  # the web app reads this

            batch_size = 50  # 50 files per exiftool command
            done = linked = 0
            progress = Progress(total=len(photos))
            for i in range(0, len(photos), batch_size):
                batch = photos[i : i + batch_size]
                progress.working_on(batch[0].name)
                records, bad = read_exif_batch(batch)
                for line in bad:
                    print(f"  skipped (not readable) {line}")
                    progress.advance(error=True)
                problems += bad
                for record in records:
                    photo_id = upsert_photo(cur, client_id, record)
                    raws = raw_of.get(record["SourceFile"])
                    if raws:
                        link_companions(cur, photo_id, raws)
                        linked += len(raws)
                    done += 1
                    progress.advance()
                print(f"  stored {done}/{len(photos)}")
            progress.finish()

        raws_alone = sum(1 for p in photos if p.suffix.lower() in RAW_EXTENSIONS)
        jpgs_alone = sum(1 for p in photos if p.suffix.lower() in JPG_EXTENSIONS) - len(companions)
        print("Scan report")
        print(f"  total files:        {len(files)}")
        print(f"  RAW+JPG pairs:      {len(companions)}  ({linked} RAW files linked to their JPG)")
        print(f"  RAW without JPG:    {raws_alone}")
        print(f"  JPG without RAW:    {jpgs_alone}")
        print(f"  photos processed:   {done}")
        print(f"  not readable:       {len(problems)}")
        print(f"Done. Client '{client_name}' (id={client_id}) scanned.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()