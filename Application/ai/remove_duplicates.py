"""
Phase 2 (part 3): list the duplicate photos that would move to backup.
For each duplicate group, the largest file (most detail) is kept; the others are listed.

Moving them is done by the web app, so each file goes to its client's Clients/<client>/Backup/Duplicate/
folder with a snapshot (Restore on the Backup tab puts it back): the Duplicates tab of a client, or
Settings > "Move all duplicates to backup" with Apply ticked. This script never moves or deletes a file.

Usage (from the ai folder, venv active):
    python remove_duplicates.py                # list every group
    python remove_duplicates.py --client 3     # only groups with photos of client 3
"""

import sys

import psycopg2

from scan_exif import client_filter, load_config


def main():
    client_id = client_filter()

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            # largest file first inside each group, so the first one is the one we keep
            cur.execute(
                """
                SELECT d.group_id, p.id, p.path, p.file_size,
                       COALESCE(p.client_file, p.path), p.client_id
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
            for group_id, photo_id, path, size, where, owner in rows:
                groups.setdefault(group_id, []).append((photo_id, path, size, where, owner))

            to_move = []
            for group_id, members in groups.items():
                if len(members) < 2:
                    continue
                keep = members[0]
                print(f"Group {group_id}: keep {keep[3]}")
                for m in members[1:]:
                    print(f"   move {m[3]}")
                    to_move.append(m)

            print(f"\n{len(to_move)} files would move to their client's Backup/Duplicate folder.")
            if "--apply" in sys.argv:
                print("This script does not move files. Use Settings > Move all duplicates to backup (Apply), "
                      "or the Duplicates tab of a client.")
                sys.exit(2)
            print("Nothing changed.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
