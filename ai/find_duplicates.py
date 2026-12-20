"""
Phase 2 (part 2): find duplicate and look-alike photos.
- Exact copies: same sha256 -> same group
- Look-alikes: phash Hamming distance <= THRESHOLD -> same group
Photos are only compared with photos of the SAME client (or, with --by-event, of the same
event folder too). A ~ B and B ~ C puts A, B and C in one group (Union-Find).
Results are written to the `duplicates` table (group ids only). No photo is moved or deleted.

Finding the look-alikes uses multi-index hashing (default) or a BK-tree, so a photo is
compared with a few others instead of with every other photo. --slow uses the old way
(every pair), to check that they all find the same groups.

Usage (from the ai folder, venv active):
    python find_duplicates.py                    # every client, each on its own
    python find_duplicates.py --client 3         # one client; other clients' groups are kept
    python find_duplicates.py --by-event         # only compare photos of the same event folder
    python find_duplicates.py --threshold 6      # stricter (default: DUP_THRESHOLD in .env, else 8)
    python find_duplicates.py --method bktree    # BK-tree instead of multi-index hashing
    python find_duplicates.py --slow             # old way: every pair compared
"""

import os
import sys
import time
from collections import defaultdict

import psycopg2

from scan_exif import client_filter, load_config

DEFAULT_THRESHOLD = 8  # Hamming distance: 0 = identical, 64 = every bit different


def hamming(a: int, b: int) -> int:
    """How many of the 64 bits differ: XOR leaves a 1 where they differ, then count the 1s."""
    return (a ^ b).bit_count()


class UnionFind:
    def __init__(self, n):
        self.parent = list(range(n))

    def find(self, x):
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]  # shortcut: keeps the paths short
            x = self.parent[x]
        return x

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra


class BKTree:
    """Each node holds one hash (and every item with exactly that hash). Its children are
    filed by their distance to it: child d = "this hash is d bits away from me".

    Why a search can skip most nodes: distances obey the triangle inequality. If the query is
    q bits from a node, an item x within t bits of the query can only be q-t ... q+t bits
    from that node; so only the children filed under d = q-t ... q+t can lead to it."""

    def __init__(self):
        self.root = None  # node = [hash, [items], {distance: child node}]
        self.compared = 0  # how many distances were computed (for the report)

    def add(self, h: int, item):
        if self.root is None:
            self.root = [h, [item], {}]
            return
        node = self.root
        while True:
            d = hamming(h, node[0])
            if d == 0:
                node[1].append(item)  # same hash: same node
                return
            child = node[2].get(d)
            if child is None:
                node[2][d] = [h, [item], {}]
                return
            node = child

    def search(self, h: int, t: int):
        """Every item whose hash is at most t bits from h."""
        found, todo = [], [self.root] if self.root else []
        while todo:
            node = todo.pop()
            d = hamming(h, node[0])
            self.compared += 1
            if d <= t:
                found.extend(node[1])
            for dist, child in node[2].items():
                if d - t <= dist <= d + t:
                    todo.append(child)
        return found


def group_bktree(hashes, threshold):
    """hashes: list of 64-bit ints. Returns (Union-Find over their indexes, distances computed).
    Each photo searches the tree of the photos before it, then joins it."""
    uf, tree = UnionFind(len(hashes)), BKTree()
    for i, h in enumerate(hashes):
        for j in tree.search(h, threshold):
            uf.union(j, i)
        tree.add(h, i)
    return uf, tree.compared


def group_mih(hashes, threshold):
    """Multi-index hashing. The 64 bits are cut into m pieces. If two hashes differ in at
    most t bits, then (pigeonhole) at least one piece differs in at most t // m bits. With
    m = t // 2 + 1 that is 0 or 1 bit. So: keep, for every piece, a table "piece value ->
    photos"; for a photo look up its own piece value and the values 1 bit away, and only
    compare the photos found there. Most photos are never compared at all."""
    m = threshold // 2 + 1
    sizes = [64 // m + (1 if k < 64 % m else 0) for k in range(m)]
    pieces, start = [], 0
    for size in sizes:
        pieces.append((start, (1 << size) - 1, size))
        start += size
    tables = [defaultdict(list) for _ in pieces]

    uf, compared = UnionFind(len(hashes)), 0
    for i, h in enumerate(hashes):
        candidates = set()
        for (shift, mask, size), table in zip(pieces, tables):
            v = (h >> shift) & mask
            candidates.update(table.get(v, ()))
            for b in range(size):  # the values 1 bit away
                candidates.update(table.get(v ^ (1 << b), ()))
        for j in candidates:
            compared += 1
            if hamming(h, hashes[j]) <= threshold:
                uf.union(j, i)
        for (shift, mask, _), table in zip(pieces, tables):
            table[(h >> shift) & mask].append(i)
    return uf, compared


def group_slow(hashes, threshold):
    """The old way: every pair compared, n*(n-1)/2 distances."""
    uf = UnionFind(len(hashes))
    for i in range(len(hashes)):
        for j in range(i + 1, len(hashes)):
            if hamming(hashes[i], hashes[j]) <= threshold:
                uf.union(i, j)
    return uf, len(hashes) * (len(hashes) - 1) // 2


METHODS = {"mih": group_mih, "bktree": group_bktree, "slow": group_slow}


def find_groups(rows, threshold, method="mih"):
    """rows: (photo id, sha256, phash hex) of ONE client (or event). Returns
    (groups as lists of photo ids, distances computed)."""
    hashes = [int(r[2], 16) for r in rows]
    uf, compared = METHODS[method](hashes, threshold)

    by_sha = defaultdict(list)  # exact copies, even if their phash were far apart
    for idx, (_, sha, _) in enumerate(rows):
        if sha:
            by_sha[sha].append(idx)
    for idxs in by_sha.values():
        for other in idxs[1:]:
            uf.union(idxs[0], other)

    groups = defaultdict(list)
    for idx in range(len(rows)):
        groups[uf.find(idx)].append(rows[idx][0])
    return [g for g in groups.values() if len(g) > 1], compared


def option(name, default=None):
    if name not in sys.argv:
        return default
    try:
        return sys.argv[sys.argv.index(name) + 1]
    except IndexError:
        print(f"{name} needs a value")
        sys.exit(1)


def main():
    client_id = client_filter()
    method = "slow" if "--slow" in sys.argv else option("--method", "mih")
    if method not in METHODS:
        print(f"--method must be one of: {', '.join(METHODS)}")
        sys.exit(1)
    by_event = "--by-event" in sys.argv
    conn = psycopg2.connect(**load_config())  # load_config also reads .env (DUP_THRESHOLD)
    threshold = int(option("--threshold", os.getenv("DUP_THRESHOLD", DEFAULT_THRESHOLD)))
    try:
        with conn, conn.cursor() as cur:
            cur.execute(
                "SELECT id, sha256, phash, client_id, event_id FROM photos "
                "WHERE phash IS NOT NULL AND (%s::int IS NULL OR client_id = %s) ORDER BY id",
                (client_id, client_id),
            )
            # one bucket per client (and per event folder with --by-event): never compared across
            buckets = defaultdict(list)
            for pid, sha, phash, cid, eid in cur.fetchall():
                buckets[(cid, eid) if by_event else cid].append((pid, sha, phash))
            total = sum(len(b) for b in buckets.values())
            print(f"Checking {total} photos in {len(buckets)} "
                  f"{'client/event folders' if by_event else 'clients'}, threshold {threshold}, "
                  f"method {method}")

            started = time.time()
            dup_groups, compared = [], 0
            for key, rows in buckets.items():
                groups, n = find_groups(rows, threshold, method)
                dup_groups += groups
                compared += n
                print(f"  {'client' if not by_event else 'client/event'} {key}: {len(rows)} photos, "
                      f"{len(groups)} groups, {n:,} distances computed")
            all_pairs = sum(len(b) * (len(b) - 1) // 2 for b in buckets.values())
            print(f"  {compared:,} distances instead of {all_pairs:,} pairs, {time.time() - started:.2f} s")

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
                for photo_id in members:
                    cur.execute(
                        "INSERT INTO duplicates (group_id, photo_id) VALUES (%s, %s)",
                        (group_no, photo_id),
                    )
            total_in = sum(len(m) for m in dup_groups)
            print(f"Found {len(dup_groups)} duplicate groups, {total_in} photos involved")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
