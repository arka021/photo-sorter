"""
Phase 4 (part 2): group faces into people.

Each face has a fingerprint (face_engine.py). Two faces are the same person when their
fingerprints are similar enough (cosine similarity >= SAME_PERSON). Grouping:
  1. faces are taken clearest first (detector confidence x face size), so each person
     starts from a good face, and each face joins the most similar person, if similar enough;
  2. two faces from the SAME photo are never the same person;
  3. a second pass moves every face to the person it is now most similar to
     (fixes faces that joined early, before a person's average was settled);
  4. people whose averages are very similar are merged.
Each group gets a person number, saved in faces.person_cluster.

Usage (from the ai folder, venv active):
    python cluster_faces.py               # every client: people are numbered again from 1
    python cluster_faces.py --client 3    # one client: other clients' people (and names) are kept
"""

import numpy as np
import psycopg2

from scan_exif import client_filter, load_config

# Measured on real photos: faces of one person are 0.85+ alike; look-alike strangers
# (beard, sunglasses, small faces) reached 0.77 against single faces, less against an average.
SAME_PERSON = 0.65   # join a person at this similarity or more (higher = stricter)
MERGE_PEOPLE = 0.78  # merge two people whose average faces are this similar


def unit(v):
    return v / np.linalg.norm(v)


def group(vecs, photos, quality):
    """Returns a person index (0..k-1) for every face."""
    n = len(vecs)
    order = np.argsort(-quality)
    members = []      # per person: list of face indexes
    centroids = []    # per person: unit average fingerprint

    def best_person(i, exclude_self=False):
        best, best_sim = None, SAME_PERSON
        for p, c in enumerate(centroids):
            if not members[p]:
                continue
            others = [m for m in members[p] if m != i] if exclude_self else members[p]
            if not others or any(photos[m] == photos[i] for m in others):
                continue
            sim = float(vecs[i] @ c)
            if sim >= best_sim:
                best, best_sim = p, sim
        return best

    # 1. one pass, clearest faces first
    for i in order:
        p = best_person(i)
        if p is None:
            members.append([i])
            centroids.append(vecs[i].copy())
        else:
            members[p].append(i)
            centroids[p] = unit(vecs[members[p]].mean(axis=0))

    # 3. second pass: move faces to their best person now
    assign = np.empty(n, dtype=int)
    for p, ms in enumerate(members):
        assign[ms] = p
    for i in order:
        cur = assign[i]
        members[cur].remove(i)
        if members[cur]:
            centroids[cur] = unit(vecs[members[cur]].mean(axis=0))
        p = best_person(i)
        if p is None:
            p = cur if not members[cur] else len(members)
            if p == len(members):
                members.append([])
                centroids.append(vecs[i].copy())
        members[p].append(i)
        centroids[p] = unit(vecs[members[p]].mean(axis=0))
        assign[i] = p

    # 4. merge people that are clearly the same (and never share a photo)
    merged = True
    while merged:
        merged = False
        live = [p for p in range(len(members)) if members[p]]
        for a_i, a in enumerate(live):
            for b in live[a_i + 1:]:
                if float(centroids[a] @ centroids[b]) < MERGE_PEOPLE:
                    continue
                if {photos[m] for m in members[a]} & {photos[m] for m in members[b]}:
                    continue
                members[a] += members[b]
                members[b] = []
                centroids[a] = unit(vecs[members[a]].mean(axis=0))
                merged = True
                break
            if merged:
                break

    # number people by size, biggest first
    live = sorted((p for p in range(len(members)) if members[p]), key=lambda p: -len(members[p]))
    result = np.empty(n, dtype=int)
    for new, p in enumerate(live):
        result[members[p]] = new
    return result


def main():
    client_id = client_filter()
    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            # names given to people in the web app
            cur.execute("CREATE TABLE IF NOT EXISTS people (cluster INT PRIMARY KEY, name TEXT NOT NULL)")
            cur.execute("ALTER TABLE faces ADD COLUMN IF NOT EXISTS score REAL")

            sql = (
                "SELECT f.id, f.photo_id, f.embedding, coalesce(f.score, 1), f.bbox[3] * f.bbox[4] "
                "FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.embedding IS NOT NULL"
            )
            # people whose photos are all in a backup (Similar, Duplicates, Review) keep their number
            # and name, so Restore brings them back: new numbers start after theirs
            cur.execute("SELECT to_regclass('backed_up_clusters') IS NOT NULL")
            backups = cur.fetchone()[0]
            backed_up_max = 0
            if backups:
                cur.execute("SELECT coalesce(max(cluster), 0) FROM backed_up_clusters")
                backed_up_max = cur.fetchone()[0]

            if client_id is None:
                cur.execute(sql + " ORDER BY f.id")
                rows = cur.fetchall()
                first = backed_up_max
            else:
                cur.execute(sql + " AND p.client_id = %s ORDER BY f.id", (client_id,))
                rows = cur.fetchall()
                # forget this client's old people, then number the new ones after everyone else's
                cur.execute(
                    "UPDATE faces SET person_cluster = NULL "
                    "WHERE photo_id IN (SELECT id FROM photos WHERE client_id = %s)",
                    (client_id,),
                )
                cur.execute(
                    "DELETE FROM people WHERE cluster NOT IN "
                    "(SELECT DISTINCT person_cluster FROM faces WHERE person_cluster IS NOT NULL)"
                    + (" AND cluster NOT IN (SELECT cluster FROM backed_up_clusters)" if backups else "")
                )
                cur.execute("SELECT coalesce(max(person_cluster), 0) FROM faces")
                first = max(cur.fetchone()[0], backed_up_max)
            print(f"Grouping {len(rows)} faces")
            if not rows:
                print("Found 0 people")
                return

            vecs = np.array([r[2] for r in rows], dtype=np.float32)
            vecs /= np.linalg.norm(vecs, axis=1, keepdims=True)
            photos = [r[1] for r in rows]
            quality = np.array([float(r[3]) * float(r[4] or 1) for r in rows])

            people = group(vecs, photos, quality)
            print(f"  grouped {len(rows)}/{len(rows)} faces")

            cur.executemany(
                "UPDATE faces SET person_cluster = %s WHERE id = %s",
                [(first + int(p) + 1, r[0]) for r, p in zip(rows, people)],
            )

            counts = np.bincount(people)
            print(f"Found {len(counts)} people")
            for p, n in enumerate(counts):
                print(f"  person {first + p + 1}: {n} faces")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
