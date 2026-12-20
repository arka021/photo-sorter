"""
Phase 2 (part 2): find duplicate and look-alike photos.
- Exact copies: same sha256 -> same group
- Look-alikes: phash distance <= THRESHOLD -> same group
Results are written to the `duplicates` table. Originals are never touched.

Usage (from the ai folder, venv active):
    python find_duplicates.py               # every client (photos of different clients can match)
    python find_duplicates.py --client 3    # inside one client only; other clients' groups are kept
"""

from collections import defaultdict

import imagehash
import psycopg2

from scan_exif import client_filter, load_config

THRESHOLD = 5  # hamming distance: 0 = identical, larger = more different


class UnionFind:
    def __init__(self, n):
        self.parent = list(range(n))

    def find(self, x):
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra


def main():
    client_id = client_filter()

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            if client_id is None:
                cur.execute("SELECT id, sha256, phash FROM photos WHERE phash IS NOT NULL ORDER BY id")
            else:
                cur.execute(
                    "SELECT id, sha256, phash FROM photos WHERE phash IS NOT NULL AND client_id = %s ORDER BY id",
                    (client_id,),
                )
            rows = cur.fetchall()
            n = len(rows)
            print(f"Checking {n} photos")

            uf = UnionFind(n)

            # 1. exact copies: same sha256
            by_sha = defaultdict(list)
            for idx, (_, sha, _) in enumerate(rows):
                by_sha[sha].append(idx)
            for idxs in by_sha.values():
                for other in idxs[1:]:
                    uf.union(idxs[0], other)

            # 2. look-alikes: phash close enough
            hashes = [imagehash.hex_to_hash(r[2]) for r in rows]
            for i in range(n):
                for j in range(i + 1, n):
                    if hashes[i] - hashes[j] <= THRESHOLD:
                        uf.union(i, j)
                if (i + 1) % 100 == 0 or i + 1 == n:
                    print(f"  compared {i + 1}/{n}")

            # collect members of each group
            groups = defaultdict(list)
            for idx in range(n):
                groups[uf.find(idx)].append(idx)
            dup_groups = [m for m in groups.values() if len(m) > 1]

            if client_id is None:
                cur.execute("TRUNCATE duplicates")
            else:
                cur.execute(
                    "DELETE FROM duplicates WHERE photo_id IN (SELECT id FROM photos WHERE client_id = %s)",
                    (client_id,),
                )
            # group numbers stay unique across clients
            cur.execute("SELECT coalesce(max(group_id), 0) FROM duplicates")
            first = cur.fetchone()[0]

            for group_no, members in enumerate(dup_groups, first + 1):
                for idx in members:
                    cur.execute(
                        "INSERT INTO duplicates (group_id, photo_id) VALUES (%s, %s)",
                        (group_no, rows[idx][0]),
                    )
            total = sum(len(m) for m in dup_groups)
            print(f"Found {len(dup_groups)} duplicate groups, {total} photos involved")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
