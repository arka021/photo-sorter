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
Each group gets a person number, saved in faces.person_cluster. A person keeps the number when the
faces are grouped (or found) again: see keep_numbers. So names and guest links stay right.

Usage (from the ai folder, venv active):
    python cluster_faces.py               # every client, each on its own
    python cluster_faces.py --client 3    # one client
"""

from collections import Counter

import numpy as np
import psycopg2

from paths import SCHEMA
from scan_exif import client_filter, load_config

# Measured on real photos: faces of one person are 0.85+ alike; look-alike strangers
# (beard, sunglasses, small faces) reached 0.77 against single faces, less against an average.
SAME_PERSON = 0.65   # join a person at this similarity or more (higher = stricter)
MERGE_PEOPLE = 0.78  # merge two people whose average faces are this similar
PEOPLE_LOCK = 72001  # database lock for everything that changes who is who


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


def keep_numbers(groups, vecs, before, anchors, important):
    """Which existing person is each new group? Returns {group: cluster}; other groups are new people.
      groups     lists of face indexes
      before     each face's person until now (None: a new face, or all faces were scanned again)
      anchors    {cluster: [average face, ...]} of this client; two or more = merged by hand
      important  clusters with a name or a guest link
    A group is the person most of its faces were; without such faces, the person whose average face
    is alike (MERGE_PEOPLE). One group per person, except for people merged by hand."""
    was = Counter(b for b in before if b is not None)
    options = []
    for g, faces in enumerate(groups):
        centre = unit(vecs[faces].mean(axis=0))
        shared = Counter(before[i] for i in faces if before[i] is not None)
        for cluster, own in anchors.items():
            n = shared[cluster]
            sim = max(float(centre @ a) for a in own)
            if n == 0 and sim < MERGE_PEOPLE:
                continue
            # a named person whose faces (half or more) went into this group must not lose the name
            # to a nameless one
            first = cluster in important and n > 0 and n * 2 >= was[cluster]
            options.append((first, n, sim, g, cluster))
    options.sort(key=lambda o: o[:3], reverse=True)
    result, used = {}, set()
    for _, n, _, g, cluster in options:
        if g in result or (cluster in used and len(anchors[cluster]) < 2):
            continue
        # a further part of a merged person: most of its faces were, or it looks like one of the parts
        if cluster in used and n * 2 < len(groups[g]):
            centre = unit(vecs[groups[g]].mean(axis=0))
            if max(float(centre @ a) for a in anchors[cluster]) < MERGE_PEOPLE:
                continue
        result[g] = cluster
        used.add(cluster)
    return result


def group_client(cur, client_id):
    """Group the faces of one client (None: photos without a client). Returns the number of people."""
    cur.execute(
        "SELECT f.id, f.photo_id, f.embedding, coalesce(f.score, 1), f.bbox[3] * f.bbox[4], f.person_cluster "
        "FROM faces f JOIN photos p ON p.id = f.photo_id "
        "WHERE f.embedding IS NOT NULL AND p.client_id IS NOT DISTINCT FROM %s ORDER BY f.id", (client_id,))
    rows = cur.fetchall()
    print(f"Grouping {len(rows)} faces" + (f" of client {client_id}" if client_id is not None else ""))
    if not rows:
        return 0
    vecs = np.array([r[2] for r in rows], dtype=np.float32)
    vecs /= np.linalg.norm(vecs, axis=1, keepdims=True)
    photos = [r[1] for r in rows]
    quality = np.array([float(r[3]) * float(r[4] or 1) for r in rows])
    people = group(vecs, photos, quality)
    groups = [np.flatnonzero(people == g).tolist() for g in range(int(people.max()) + 1)]
    print(f"  grouped {len(rows)}/{len(rows)} faces")

    cur.execute("SELECT a.cluster, a.embedding FROM person_anchors a JOIN persons s USING (cluster) "
                "WHERE s.client_id IS NOT DISTINCT FROM %s ORDER BY a.id", (client_id,))
    anchors = {}
    for cluster, v in cur.fetchall():
        anchors.setdefault(cluster, []).append(unit(np.array(v, dtype=np.float32)))
    cur.execute("SELECT cluster FROM people UNION SELECT cluster FROM guest_person_links WHERE status <> 'rejected'"
                if has_table(cur, "guest_person_links") else "SELECT cluster FROM people")
    important = {r[0] for r in cur.fetchall()}
    kept = keep_numbers(groups, vecs, [r[5] for r in rows], anchors, important)

    # new people get numbers nobody has or had (people in a backup keep theirs)
    cur.execute("SELECT greatest((SELECT max(cluster) FROM persons), (SELECT max(person_cluster) FROM faces), "
                "(SELECT max(cluster) FROM people), (SELECT max(cluster) FROM backed_up_clusters), 0)")
    number = cur.fetchone()[0]
    centres = {}
    for g, faces in enumerate(groups):
        if g not in kept:
            number += 1
            kept[g] = number
            cur.execute("INSERT INTO persons (cluster, client_id) VALUES (%s, %s)", (number, client_id))
        centres.setdefault(kept[g], []).append(unit(vecs[faces].mean(axis=0)))
        cur.execute("UPDATE faces SET person_cluster = %s WHERE id = ANY(%s)", (kept[g], [rows[i][0] for i in faces]))
        print(f"  person {kept[g]}: {len(faces)} faces")

    for cluster, new in centres.items():
        old = anchors.get(cluster, [])
        if len(old) > 1:  # merged by hand: a part without a group of its own now stays known
            new = new + [a for a in old if max(float(a @ n) for n in new) < MERGE_PEOPLE]
            if len(new) == 1:
                new = new * 2  # still "merged": it may fall apart again with other photos
        cur.execute("DELETE FROM person_anchors WHERE cluster = %s", (cluster,))
        cur.executemany("INSERT INTO person_anchors (cluster, embedding) VALUES (%s, %s)",
                        [(cluster, [float(x) for x in v]) for v in new])
    return len(centres)


def has_table(cur, name):
    cur.execute("SELECT to_regclass(%s) IS NOT NULL", (name,))
    return cur.fetchone()[0]


def main():
    client_id = client_filter()
    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            # an older database. Only then: setting up tables locks them, and client_folders.py may be running
            if not has_table(cur, "person_anchors"):
                cur.execute(SCHEMA.read_text(encoding="utf-8"))
        with conn, conn.cursor() as cur:  # all or nothing: a stopped run changes no number
            # guests are linked (guest_app/link_guests.py) and people merged under the same lock
            cur.execute("SELECT pg_advisory_xact_lock(%s)", (PEOPLE_LOCK,))
            if client_id is not None:
                clients = [client_id]
            else:
                cur.execute("SELECT DISTINCT client_id FROM photos ORDER BY client_id")
                clients = [r[0] for r in cur.fetchall()]
            found = sum(group_client(cur, c) for c in clients)

            # people without any face are forgotten, unless they have a name, a guest, were merged by
            # hand, or are only in a backup (Restore brings them back)
            links = ("AND cluster NOT IN (SELECT cluster FROM guest_person_links) "
                     if has_table(cur, "guest_person_links") else "")
            cur.execute(
                "DELETE FROM persons s WHERE NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_cluster = s.cluster) "
                "AND cluster NOT IN (SELECT cluster FROM people) "
                "AND cluster NOT IN (SELECT cluster FROM backed_up_clusters) "
                "AND (SELECT count(*) FROM person_anchors a WHERE a.cluster = s.cluster) < 2 " + links)
            print(f"Found {found} people")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
