"""
Phase 5: organise photos into real folders, without moving or copying the originals.
Each photo is HARD-LINKED (same file, shown in more than one folder, takes no extra space):

    sorted/<client>/<folder>/         -> every photo of that folder, two levels where the folder
                                         has a main and a sub part: marriage/wedding/, travel/river/,
                                         or one level: birthday/, unsorted/
    sorted/<client>/people/person_N/  -> every photo where person N appears
                                         (or people/<name>/ once named in the web app)
    sorted/<client>/review - blurry/       -> photos that look blurred
    sorted/<client>/review - closed eyes/  -> someone's eyes look closed
    sorted/<client>/review - not sure/     -> eyes half closed, or could not be measured
The review folders need the scores from quality_check.py. Those photos stay in their event
folder too, and photos marked "Keep" are left out.

Usage (from the ai folder, venv active):
    python organize_photos.py                       # every client
    python organize_photos.py --client 3            # one client
    python organize_photos.py --client 3 --clean    # rebuild sorted/<client>/ from scratch,
                                                    # so renamed events/people leave no old folders

At the end one line per folder is printed:  FOLDER<tab><client>/<folder><tab><photo count>
(the web app reads these to show what was built).
"""

import os
import shutil
import sys
from collections import Counter
from pathlib import Path

import psycopg2

from scan_exif import client_filter, load_config

OUTPUT_DIR = Path(__file__).resolve().parent.parent / "sorted"

# which photos go into the review folders (scores: see quality_check.py)
# sharpness lower than this = blurry; whole photos (no faces) score higher than faces do
BLURRY_BELOW = {"face": 100, "photo": 300}
EYES_CLOSED_FROM = 0.5   # blink score from here = closed
EYES_UNSURE_FROM = 0.3   # from here up to EYES_CLOSED_FROM = not sure


def safe_name(text):
    bad = '<>:"/\\|?*'
    out = "".join("_" if c in bad else c for c in str(text))
    return out.strip() or "unknown"


def folder_parts(label):
    """Folder path of an event label: "marriage/wedding" -> ["marriage", "wedding"]."""
    parts = [safe_name(p) for p in str(label or "unlabeled").split("/") if p.strip()]
    return parts or ["unlabeled"]


def place(src: Path, dest_dir: Path, name: str):
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / name
    if dest.exists():
        return
    try:
        os.link(src, dest)  # hard link: no extra space
    except OSError:
        shutil.copy2(src, dest)  # fallback if the drives differ


def review_folders(cur):
    """{photo_id: [review folder, ...]} for the doubtful photos."""
    cur.execute(
        "SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() "
        "AND (table_name, column_name) IN (('photos', 'blur_score'), ('faces', 'eye_status'))"
    )
    if cur.fetchone()[0] < 2:
        return {}  # quality_check.py never ran on this database
    cur.execute(
        """
        SELECT p.id, p.blur_score, p.blur_source, p.keep_blurry, p.keep_eyes,
               max(greatest(f.blink_left, f.blink_right)),
               coalesce(bool_or(f.eye_status = 'unreadable'), false)
        FROM photos p LEFT JOIN faces f ON f.photo_id = p.id
        WHERE p.quality_checked_at IS NOT NULL
        GROUP BY p.id
        """
    )
    out = {}
    for photo_id, blur, source, keep_blurry, keep_eyes, blink, unreadable in cur.fetchall():
        found = []
        if not keep_blurry and blur is not None and blur < BLURRY_BELOW[source]:
            found.append("review - blurry")
        if not keep_eyes:
            if blink is not None and blink >= EYES_CLOSED_FROM:
                found.append("review - closed eyes")
            elif unreadable or (blink is not None and blink >= EYES_UNSURE_FROM):
                found.append("review - not sure")
        if found:
            out[photo_id] = found
    return out


def clean(client_dir: Path):
    """Remove sorted/<client>/ (only links/copies made here; originals are elsewhere)."""
    root = OUTPUT_DIR.resolve()
    target = client_dir.resolve()
    if target.parent != root or not target.is_dir():
        return  # never delete anything outside sorted/
    shutil.rmtree(target)


def main():
    client_id = client_filter()
    do_clean = "--clean" in sys.argv

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            sql = """
                SELECT p.id, p.path, c.name, e.label
                FROM photos p
                JOIN clients c ON c.id = p.client_id
                LEFT JOIN events e ON e.id = p.event_id
            """
            if client_id is None:
                cur.execute(sql)
            else:
                cur.execute(sql + " WHERE p.client_id = %s", (client_id,))
            photos = cur.fetchall()

            cur.execute(
                "SELECT photo_id, person_cluster FROM faces WHERE person_cluster IS NOT NULL"
            )
            people = {}
            for photo_id, person in cur.fetchall():
                people.setdefault(photo_id, set()).add(person)

            # names given in the web app (table may not exist if the web app never ran)
            names = {}
            cur.execute("SELECT to_regclass('people') IS NOT NULL")
            if cur.fetchone()[0]:
                cur.execute("SELECT cluster, name FROM people")
                names = dict(cur.fetchall())

            review = review_folders(cur)

            if do_clean:
                for client in sorted({row[2] for row in photos}):
                    clean(OUTPUT_DIR / safe_name(client))

            folders = Counter()
            event_links = 0
            person_links = 0
            for i, (photo_id, path, client, label) in enumerate(photos, 1):
                src = Path(path)
                if not src.exists():
                    print(f"  missing, skipped: {src}")
                    continue

                name = f"{photo_id}_{src.name}"  # photo id keeps names unique
                client_dir = OUTPUT_DIR / safe_name(client)

                parts = folder_parts(label)
                place(src, client_dir.joinpath(*parts), name)
                folders[f"{safe_name(client)}/{'/'.join(parts)}"] += 1
                event_links += 1

                for person in sorted(people.get(photo_id, [])):
                    folder = safe_name(names[person]) if person in names else f"person_{person}"
                    place(src, client_dir / "people" / folder, name)
                    folders[f"{safe_name(client)}/people/{folder}"] += 1
                    person_links += 1

                for folder in review.get(photo_id, []):
                    place(src, client_dir / folder, name)
                    folders[f"{safe_name(client)}/{folder}"] += 1

                if i % 50 == 0 or i == len(photos):
                    print(f"  done {i}/{len(photos)}")

            print(f"Processed {len(photos)} photos into {OUTPUT_DIR}")
            print(f"  event links: {event_links}, person links: {person_links}")
            for folder, count in sorted(folders.items()):
                print(f"FOLDER\t{folder}\t{count}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
