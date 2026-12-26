"""
Export one album made in the web app:

    albums/<client>/<album name>/001_<photo>.jpg, 002_..., and <album name>.pdf

The photos are real COPIES of the originals (not links as in sorted/), so the album can be
given away or edited freely. The originals are only read.

Exporting again replaces the files of the previous export (listed in album.json in that folder).
Files you added are left alone, and a copy you edited is kept as "<name> (edited)".

Usage (from the ai folder, venv active):
    python export_album.py --album 3
"""

import json
import shutil
import sys
from pathlib import Path

import psycopg2
from PIL import Image, ImageDraw, ImageFont, ImageOps

from analyze_photos import RAW_EXTENSIONS, raw_picture
from scan_exif import load_config

from paths import ALBUMS_DIR  # Data/albums
MANIFEST = "album.json"
PAGE = (2339, 1654)   # A4 landscape at 200 dpi
MARGIN = 90
RESERVED = {"con", "prn", "aux", "nul", *(f"{n}{i}" for n in ("com", "lpt") for i in range(1, 10))}



def load_image(path: Path) -> Image.Image:
    """The photo, upright: RAW files give the JPEG the camera stored inside them."""
    if path.suffix.lower() in RAW_EXTENSIONS:
        return raw_picture(path)[0]
    return ImageOps.exif_transpose(Image.open(path))


def safe_name(text):
    """Folder-safe name (album folders keep the names they had)."""
    bad = '<>:"/\\|?*'
    out = "".join("_" if c in bad else c for c in str(text))
    return out.strip() or "unknown"

def folder_name(text):
    """safe_name(), plus the other names Windows refuses: ending in a dot, or CON, NUL..."""
    name = "".join(c for c in safe_name(text) if ord(c) >= 32).rstrip(". ") or "unknown"
    return f"_{name}" if name.split(".")[0].lower() in RESERVED else name


def read_manifest(folder: Path):
    try:
        return json.loads((folder / MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def pick_folder(client, name, album_id):
    """The album's folder. If another album or the user's own files are in it, use another name."""
    parent = ALBUMS_DIR / folder_name(client)
    folder = parent / folder_name(name)
    for n in range(2, 1000):
        if not folder.exists() or not any(folder.iterdir()):
            return folder
        old = read_manifest(folder)
        if old and old.get("album") == album_id:
            return folder
        folder = parent / f"{folder_name(name)} ({n})"
    raise RuntimeError("no free folder name")


def stamp(path: Path):
    info = path.stat()
    return [info.st_size, info.st_mtime_ns]


def clear_previous(folder: Path):
    """Remove the files of the previous export. Changed ones are renamed, not removed."""
    for name, old in (read_manifest(folder) or {}).get("files", {}).items():
        path = folder / name
        if path.parent != folder or not path.is_file():
            continue
        if stamp(path) == old:
            path.unlink()
            continue
        kept, n = folder / f"{path.stem} (edited){path.suffix}", 2
        while kept.exists():
            kept, n = folder / f"{path.stem} (edited {n}){path.suffix}", n + 1
        path.rename(kept)
        print(f"  you changed {name}: kept as {kept.name}")


def title_font(text, size):
    # Segoe UI has no Indian scripts, Nirmala UI does
    files = ["segoeuib.ttf", "arial.ttf"] if text.isascii() else ["Nirmala.ttc", "NirmalaB.ttf", "Nirmala.ttf", "segoeuib.ttf"]
    for file in files:
        try:
            return ImageFont.truetype(file, size)
        except OSError:
            continue
    return ImageFont.load_default(size)


def pdf_page(path, title=None):
    """A white page with the whole photo on it; the cover also has the album's name."""
    page = Image.new("RGB", PAGE, "white")
    bottom = 260 if title else MARGIN
    photo = ImageOps.exif_transpose(load_image(Path(path))).convert("RGB")
    photo = ImageOps.contain(photo, (PAGE[0] - 2 * MARGIN, PAGE[1] - MARGIN - bottom), Image.Resampling.LANCZOS)
    page.paste(photo, ((PAGE[0] - photo.width) // 2, MARGIN + (PAGE[1] - MARGIN - bottom - photo.height) // 2))
    if title:
        size = 96
        while size > 30 and title_font(title, size).getlength(title) > PAGE[0] - 2 * MARGIN:
            size -= 6
        ImageDraw.Draw(page).text((PAGE[0] // 2, PAGE[1] - bottom // 2), title, fill="#1d1b2c",
                                  font=title_font(title, size), anchor="mm")
    return page


def main():
    try:
        album_id = int(sys.argv[sys.argv.index("--album") + 1])
    except (ValueError, IndexError):
        print("Usage: python export_album.py --album <id>")
        sys.exit(1)

    conn = psycopg2.connect(**load_config())
    temp = None
    try:
        with conn, conn.cursor() as cur:
            cur.execute(
                "SELECT a.name, a.cover_photo_id, c.name, now() FROM albums a JOIN clients c ON c.id = a.client_id "
                "WHERE a.id = %s", (album_id,))
            row = cur.fetchone()
            if not row:
                sys.exit("Album not found")
            name, cover_id, client, started = row
            cur.execute(
                "SELECT p.id, p.path FROM album_photos ap JOIN photos p ON p.id = ap.photo_id "
                "WHERE ap.album_id = %s ORDER BY ap.position, p.id", (album_id,))
            photos = cur.fetchall()
        if not photos:
            sys.exit("This album has no photos")

        # check everything before writing anything: no half albums
        missing = [p for _, p in photos if not Path(p).is_file()]
        if missing:
            sys.exit("Original files not found:\n  " + "\n  ".join(missing))
        folder = pick_folder(client, name, album_id)
        folder.parent.mkdir(parents=True, exist_ok=True)
        need = sum(Path(p).stat().st_size for _, p in photos) + len(photos) * 2_000_000
        if shutil.disk_usage(folder.parent).free < need + 200_000_000:
            sys.exit(f"Not enough disk space: this album needs about {need / 1e6:.0f} MB")

        print(f"Exporting {len(photos)} photos to {folder}")
        temp = folder.parent / f".export-{album_id}"
        shutil.rmtree(temp, ignore_errors=True)
        temp.mkdir()

        digits = max(3, len(str(len(photos))))
        pdf = temp / f"{folder_name(name)}.pdf"
        cover = dict(photos).get(cover_id) or photos[0][1]
        pdf_page(cover, name).save(pdf, "PDF", resolution=200, quality=90, title=name)
        for i, (_, path) in enumerate(photos, 1):
            shutil.copy2(path, temp / f"{i:0{digits}d}_{Path(path).name}")
            # one page at a time, so a big album does not fill the memory
            pdf_page(path).save(pdf, "PDF", resolution=200, quality=90, append=True)
            print(f"  done {i}/{len(photos)}")

        # the new files are complete: now replace the previous export
        folder.mkdir(exist_ok=True)
        clear_previous(folder)
        files = {}
        for file in sorted(temp.iterdir()):
            target = folder / file.name
            if target.exists():
                sys.exit(f"{target} is in the way. Move or rename it and export again.")
            file.rename(target)
            files[file.name] = stamp(target)
            # written after every file, so an interrupted export can be cleaned up next time
            (folder / MANIFEST).write_text(
                json.dumps({"album": album_id, "files": files}, ensure_ascii=False, indent=1), encoding="utf-8")

        with conn, conn.cursor() as cur:
            # the time the photos were read: a change made during the export counts as newer
            cur.execute("UPDATE albums SET exported_at = %s, export_path = %s WHERE id = %s",
                        (started, str(folder), album_id))
        print(f"ALBUM\t{album_id}\t{len(photos)}\t{folder}")
    except PermissionError as e:
        sys.exit(f"Could not replace {e.filename}. Is it open in another program (the PDF?)? Close it and export again.")
    finally:
        conn.close()
        if temp:
            shutil.rmtree(temp, ignore_errors=True)


if __name__ == "__main__":
    main()
