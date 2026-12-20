"""
Phase 2 (part 3): remove duplicate photos safely.
For each duplicate group, the largest file (most detail) is kept.
The others are MOVED to a backup folder, not permanently deleted,
and recorded in the duplicate_backups table.

The web app does the same thing one group at a time (client page > Duplicates).

Usage (from the ai folder, venv active):
    python remove_duplicates.py                       # dry run: shows what would happen
    python remove_duplicates.py --apply               # actually moves the files
    python remove_duplicates.py --client 3 --apply    # only groups with photos of client 3
"""

import shutil
import sys
from pathlib import Path

import psycopg2

from scan_exif import client_filter, load_config

BACKUP_DIR = Path(__file__).resolve().parent.parent / "duplicates_backup"


def main():
    apply = "--apply" in sys.argv
    client_id = client_filter()

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS duplicate_backups (
                    id            SERIAL PRIMARY KEY,
                    client_id     INT REFERENCES clients(id) ON DELETE CASCADE,
                    original_path TEXT NOT NULL,
                    backup_path   TEXT NOT NULL,
                    file_size     BIGINT,
                    moved_at      TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            # largest file first inside each group, so the first one is the one we keep
            cur.execute(
                """
                SELECT d.group_id, p.id, p.path, p.file_size,
                       ARRAY[p.preview_path, p.work_path], p.client_id
                FROM duplicates d
                JOIN photos p ON p.id = d.photo_id
                WHERE %(client)s::int IS NULL OR d.group_id IN (
                    SELECT d2.group_id FROM duplicates d2
                    JOIN photos p2 ON p2.id = d2.photo_id WHERE p2.client_id = %(client)s)
                ORDER BY d.group_id, p.file_size DESC NULLS LAST, p.id
                """,
                {"client": client_id},
            )
            rows = cur.fetchall()

            groups = {}
            for group_id, photo_id, path, size, preview, owner in rows:
                groups.setdefault(group_id, []).append((photo_id, path, size, preview, owner))

            to_move = []
            for group_id, members in groups.items():
                if len(members) < 2:
                    continue
                keep = members[0]
                print(f"Group {group_id}: keep {keep[1]}")
                for m in members[1:]:
                    print(f"   move {m[1]}")
                    to_move.append(m)

            print(f"\n{len(to_move)} files to move to {BACKUP_DIR}")
            if not apply:
                print("Dry run. Nothing changed. Run with --apply to move them.")
                return

            BACKUP_DIR.mkdir(parents=True, exist_ok=True)
            moved = 0
            for photo_id, path, size, preview, owner in to_move:
                src = Path(path)
                if not src.exists():
                    print(f"  missing, skipped: {src}")
                    continue
                dest = BACKUP_DIR / f"{photo_id}_{src.name}"
                shutil.move(str(src), dest)
                for made in preview:  # its preview and work copy
                    if made and Path(made).exists():
                        Path(made).unlink()
                cur.execute(
                    "INSERT INTO duplicate_backups (client_id, original_path, backup_path, file_size) "
                    "VALUES (%s, %s, %s, %s)",
                    (owner, str(src), str(dest), size),
                )
                cur.execute("DELETE FROM photos WHERE id = %s", (photo_id,))
                moved += 1

            print(f"Moved {moved} files to {BACKUP_DIR}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
