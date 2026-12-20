"""
One-time fix for photos scanned before RAW+JPG pairs were handled (see scan_exif.py):
where a RAW and a JPG of the same name in the same folder are BOTH stored as photos,
the RAW stops being a photo of its own and is linked to the JPG in photo_companions.

For each such RAW: its photos row goes (its faces, duplicate entries and guest matches
go with it), its small preview in previews/ is removed. The RAW file itself is never
moved or deleted. Duplicate groups left with one photo are cleared.

Usage (from the ai folder, venv active):
    python link_raw_pairs.py                    # only shows what would change
    python link_raw_pairs.py --apply            # does it, every client
    python link_raw_pairs.py --client 3 --apply # one client
"""

import sys
from pathlib import Path

import psycopg2

from scan_exif import client_filter, load_config, split_pairs

PREVIEW_DIR = (Path(__file__).resolve().parent.parent / "previews").resolve()


def main():
    apply = "--apply" in sys.argv
    only = client_filter()

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            if only is None:
                cur.execute("SELECT id, path, file_size, preview_path FROM photos")
            else:
                cur.execute("SELECT id, path, file_size, preview_path FROM photos WHERE client_id = %s", (only,))
            rows = {r[1]: r for r in cur.fetchall()}  # path -> (id, path, size, preview)

            _, companions = split_pairs([Path(p) for p in rows])
            pairs = 0
            raws_done = 0
            previews = []
            for jpg, raws in companions.items():
                jpg_row = rows[jpg.as_posix()]
                pairs += 1
                for raw in raws:
                    raw_id, raw_path, raw_size, raw_preview = rows[raw.as_posix()]
                    raws_done += 1
                    if not apply:
                        continue
                    cur.execute(
                        """
                        INSERT INTO photo_companions (photo_id, path, file_size) VALUES (%s, %s, %s)
                        ON CONFLICT (path) DO UPDATE SET photo_id = EXCLUDED.photo_id, file_size = EXCLUDED.file_size
                        """,
                        (jpg_row[0], raw_path, raw_size),
                    )
                    cur.execute("DELETE FROM photos WHERE id = %s", (raw_id,))
                    if raw_preview:
                        previews.append(Path(raw_preview))

            print(f"{len(rows)} photos checked: {pairs} RAW+JPG pairs, {raws_done} RAW files "
                  f"{'linked to their JPG' if apply else 'would be linked to their JPG'}")
            if not apply:
                print("Nothing changed. Run again with --apply to do it.")
                return

            # groups that only had the JPG and its RAW are no duplicates any more
            cur.execute(
                "DELETE FROM duplicates WHERE group_id IN "
                "(SELECT group_id FROM duplicates GROUP BY group_id HAVING count(*) < 2)"
            )
            print(f"  {cur.rowcount} duplicate entries left alone in their group cleared")

        # previews only after the database change is saved
        removed = 0
        for p in previews:
            p = p.resolve()
            if p.parent == PREVIEW_DIR and p.exists():  # never outside previews/
                p.unlink()
                removed += 1
        print(f"  {removed} previews of those RAW files removed")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
