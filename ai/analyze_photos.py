"""
Phase 2 (part 1): open every original photo ONCE and make from it:
- sha256 of the original's bytes (exact duplicate detection)
- an upright 1600 px "work copy" in work/ (faces and CLIP use only this from now on)
- a 512 px preview in previews/, made from the work copy (the web app shows these)
- phash of the work copy (look-alike detection)
plus the original's upright size and the scale between it and the work copy.
Originals are only read, never changed.

Each original is read from disk once (Path.read_bytes): the same bytes give the sha256
and the picture. While one photo is being worked on, the next ones are already being read
(at most MAX_IN_MEMORY originals in memory at a time).

A photo whose work copy and preview already exist is skipped, so a stopped run goes on
where it stopped. Results are saved every SAVE_EVERY photos.

Usage (from the ai folder, venv active):
    python analyze_photos.py               # every client
    python analyze_photos.py --client 3    # one client
    python analyze_photos.py --redo        # make every work copy and preview again
"""

import time
import hashlib
import io
import queue
import sys
import threading
from pathlib import Path

import imagehash
import psycopg2
from PIL import Image, ImageOps

from exif_tool import exiftool
from progress import Progress
from scan_exif import client_filter, load_config

RAW_EXTENSIONS = {".nef", ".cr2", ".cr3", ".arw", ".dng", ".orf", ".raf", ".rw2"}
ROOT = Path(__file__).resolve().parent.parent
WORK_DIR = ROOT / "work"
PREVIEW_DIR = ROOT / "previews"
WORK_SIZE = 1600       # longest side of the work copy
WORK_QUALITY = 90
PREVIEW_SIZE = 512
MAX_IN_MEMORY = 3      # originals in memory at once: 3 x 60 MB is at most ~180 MB
SAVE_EVERY = 20        # commit to the database every 20 photos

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
SIDEWAYS = {5, 6, 7, 8}  # these orientations swap width and height


def draft_size(w, h, side=WORK_SIZE):
    """The size to ask the JPEG decoder for: `side` px on the longest side."""
    return (side, max(1, round(side * h / w))) if w >= h else (max(1, round(side * w / h)), side)


def raw_picture(path: Path):
    """RAW files: the JPEG the camera stored inside (exiftool), upright; and the
    original's upright size (the sensor size, from EXIF)."""
    data = exiftool.run("-b", "-PreviewImage", path) or exiftool.run("-b", "-JpgFromRaw", path)
    img = Image.open(io.BytesIO(data))
    img.draft("RGB", draft_size(*img.size))
    info = exiftool.json([path], ["-Orientation", "-ImageWidth", "-ImageHeight"])[0]
    turn = info.get("Orientation", 1)
    # the embedded JPEG usually has no rotation of its own: the RAW file has it
    if img.getexif().get(0x0112, 1) == 1 and turn in ORIENTATION:
        img = img.transpose(ORIENTATION[turn])
    w, h = info.get("ImageWidth") or img.width, info.get("ImageHeight") or img.height
    return img, ((h, w) if turn in SIDEWAYS else (w, h))


def picture(data: bytes, path: Path):
    """Open the original from its bytes, decoded at about 1600 px (draft), upright.
    Returns (image, upright size of the full original)."""
    if path.suffix.lower() in RAW_EXTENSIONS:
        img, orig = raw_picture(path)
    else:
        img = Image.open(io.BytesIO(data))       # reads only the header: nothing decoded yet
        w, h = img.size
        turn = img.getexif().get(0x0112, 1)
        img.draft("RGB", draft_size(w, h))       # JPEG: decode at 1/2, 1/4 or 1/8 size
        orig = (h, w) if turn in SIDEWAYS else (w, h)
    img = ImageOps.exif_transpose(img).convert("RGB")  # decoded here, then turned upright
    return img, orig


def process_original(photo_id: int, path: Path, data: bytes = None) -> dict:
    """Everything that needs the original, from one read of it."""
    if data is None:
        data = path.read_bytes()
    sha256 = hashlib.sha256(data).hexdigest()
    img, (orig_w, orig_h) = picture(data, path)

    work = img
    work.thumbnail((WORK_SIZE, WORK_SIZE))       # from ~1600-3500 px down to 1600 px
    work_file = WORK_DIR / f"{photo_id}.jpg"
    work.save(work_file, "JPEG", quality=WORK_QUALITY)

    preview = work.copy()
    preview.thumbnail((PREVIEW_SIZE, PREVIEW_SIZE))  # from the work copy, not the original
    preview_file = PREVIEW_DIR / f"{photo_id}.jpg"
    preview.save(preview_file, "JPEG", quality=85)

    return {
        "sha256": sha256,
        "phash": str(imagehash.phash(work)),
        "work_path": str(work_file),
        "preview_path": str(preview_file),
        "work_width": work.width, "work_height": work.height,
        "orig_width": orig_w, "orig_height": orig_h,
        "work_scale": work.width / orig_w,
    }


def read_ahead(rows):
    """Read the originals in a second thread, a few photos ahead of the one being worked on.
    The queue holds at most MAX_IN_MEMORY - 1 files; the reader waits when it is full."""
    q = queue.Queue(maxsize=MAX_IN_MEMORY - 1)

    def reader():
        for photo_id, path in rows:
            try:
                q.put((photo_id, path, Path(path).read_bytes(), None))
            except OSError as e:
                q.put((photo_id, path, None, e))
        q.put(None)

    threading.Thread(target=reader, daemon=True).start()
    while (item := q.get()) is not None:
        yield item


def needs_work(row, redo):
    """A photo is done when its work copy and preview files exist and its hashes are stored."""
    _, _, work_path, preview_path, sha256, phash = row
    if redo or not (sha256 and phash and work_path and preview_path):
        return True
    return not (Path(work_path).is_file() and Path(preview_path).is_file())


def main():
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
    client_id = client_filter()
    redo = "--redo" in sys.argv

    conn = psycopg2.connect(**load_config())
    try:
        with exiftool, conn.cursor() as cur:  # one exiftool for the run (RAW files)
            cur.execute(
                "SELECT id, path, work_path, preview_path, sha256, phash, client_id FROM photos "
                "WHERE %s::int IS NULL OR client_id = %s ORDER BY id",
                (client_id, client_id),
            )
            all_rows = cur.fetchall()
            todo = {r[0] for r in all_rows if needs_work(r[:6], redo)}
            rows = [(r[0], r[1]) for r in all_rows if r[0] in todo]
            client_of = {r[0]: r[6] for r in all_rows}
            # exact copies spotted straight away (look-alikes come later, in find_duplicates.py)
            seen = {(r[6], r[4]): r[0] for r in all_rows if r[4] and r[0] not in todo}
            print(f"{len(rows)} photos need processing")

            progress = Progress(total=len(rows), hold=True)
            done = 0
            last_commit = time.monotonic()
            for i, (photo_id, path, data, error) in enumerate(read_ahead(rows), 1):
                name = Path(path).name
                progress.working_on(name)
                nbytes = len(data) if data else 0
                try:
                    if error:
                        raise error
                    r = process_original(photo_id, Path(path), data)
                except Exception as e:  # noqa: BLE001
                    print(f"  skipped {path}: {e}")
                    cur.execute(  # kept, so the import page can show it after a refresh too
                        "UPDATE photos SET analyze_error = %s, analyzed_at = now() WHERE id = %s",
                        (str(e)[:500], photo_id),
                    )
                    progress.photo(photo_id, name, "error", e)
                    progress.advance(nbytes, error=True)
                    continue
                finally:
                    data = None  # this original's bytes can go now
                cur.execute(
                    """UPDATE photos SET sha256 = %s, phash = %s, preview_path = %s, work_path = %s,
                       work_width = %s, work_height = %s, orig_width = %s, orig_height = %s, work_scale = %s,
                       analyzed_at = now(), analyze_error = NULL
                       WHERE id = %s""",
                    (r["sha256"], r["phash"], r["preview_path"], r["work_path"], r["work_width"],
                     r["work_height"], r["orig_width"], r["orig_height"], r["work_scale"], photo_id),
                )
                key = (client_of[photo_id], r["sha256"])
                progress.photo(photo_id, name, "duplicate" if key in seen else "done")  # preview is on disk now
                seen.setdefault(key, photo_id)
                progress.advance(nbytes)
                done += 1
                # a stopped run keeps what was done; while the import page is open, also commit
                # about twice a second, so new tiles can load their preview straight away
                if done % SAVE_EVERY == 0 or (progress.enabled and time.monotonic() - last_commit >= 0.5):
                    conn.commit()
                    last_commit = time.monotonic()
                    progress.saved()
                if i % 10 == 0 or i == len(rows):
                    print(f"  done {i}/{len(rows)}")
            conn.commit()
            progress.saved()
            progress.finish()
    finally:
        conn.close()


if __name__ == "__main__":
    main()
