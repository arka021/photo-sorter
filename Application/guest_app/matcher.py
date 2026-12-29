"""
Find the photos of ONE event that a selfie's face appears in, using the face fingerprints
scan_faces.py already stored in faces.embedding. No face is detected again.

How it works:
  1. an event is one client (guest_events.client_id): only the faces in that client's photos are
     loaded, so a photo of another client can never be found;
  2. they stay in memory (numpy) for the next guests, and are loaded again when the client's
     faces change (a new import or a new face scan). Only the last KEEP_CLIENTS clients are kept,
     and faces are read in small parts, for PCs with little memory;
  3. similarity = dot product of two fingerprints (both have length 1, so this is the
     cosine similarity): 1.0 = identical, near 0 = unrelated;
  4. each photo gets the score of its best-matching face; ALL photos at or above
     MATCH_THRESHOLD are returned, best first;
  5. person help: a selfie is a front view, so the same person seen from the side or small in a
     group photo often scores under MATCH_THRESHOLD. When the selfie clearly matches ONE person of
     the client's people (cluster_faces.py: their best face >= MATCH_PERSON, at least MATCH_PERSON_GAP
     ahead of any other person), that person's photos whose face is still >= MATCH_PERSON_FLOOR alike
     are returned too. A look-alike stranger is in another person group, so is not added.
     Measured (selfie-like faces, best match 0.80-0.86, own photo left out): riya 53% -> 79% of a
     person's photos found (9.4 -> 14.0), dolon 16% -> 49%, photos without the person unchanged
     (0.84 and 2.76 per search). MATCH_PERSON_FLOOR 0.55 finds more (87%, 64%) but lets in more
     strangers in dolon (4.0 per search); 0.65 finds fewer (71%, 38%).

MATCH_THRESHOLD (in .env, default 0.72): the same person seen from the side or small in a group
photo often scores only 0.72-0.80. Strangers scored up to 0.73 (one of 66 matches on 138 test
photos), so going lower brings in more of them.
Higher = fewer wrong photos but more missed ones; lower = the opposite.
"""

import os
import threading
from collections import OrderedDict

import numpy as np

import db

THRESHOLD = float(os.getenv("MATCH_THRESHOLD", "0.72"))
PERSON = float(os.getenv("MATCH_PERSON", "0.78"))  # the selfie is this person (best face this alike)
PERSON_GAP = float(os.getenv("MATCH_PERSON_GAP", "0.08"))  # ... and no other person comes this close
PERSON_FLOOR = float(os.getenv("MATCH_PERSON_FLOOR", "0.60"))  # that person's faces at least this alike are added
KEEP_CLIENTS = 3  # about 2 KB per face
READ_AT_ONCE = 500

_cache = OrderedDict()  # client id -> (key, photo ids, vectors, face ids, persons), the last used one at the end
_lock = threading.Lock()

_FACES = ("FROM faces f JOIN photos p ON p.id = f.photo_id "
          "WHERE p.client_id = %s AND f.embedding IS NOT NULL AND p.preview_path IS NOT NULL")


def _load(client_id):
    """(photo_ids, vectors, face_ids, persons) of the client's faces, straight from the database.
    persons: the face's person number, -1 when it has none."""
    ids, parts, face_ids, persons = [], [], [], []
    with db.get_conn() as conn, conn.cursor(name="guest_faces") as cur:  # named: rows come in parts
        cur.itersize = READ_AT_ONCE
        cur.execute(f"SELECT f.photo_id, f.embedding, f.id, f.person_cluster {_FACES}", (client_id,))
        while rows := cur.fetchmany(READ_AT_ONCE):
            ids += [r[0] for r in rows]
            face_ids += [r[2] for r in rows]
            persons += [-1 if r[3] is None else r[3] for r in rows]
            parts.append(np.array([r[1] for r in rows], dtype=np.float32))
    vectors = np.concatenate(parts) if parts else np.zeros((0, 512), np.float32)
    return (np.array(ids, dtype=np.int64), vectors, np.array(face_ids, dtype=np.int64),
            np.array(persons, dtype=np.int64))


def _library(client_id):
    """(photo_ids, vectors, face_ids, persons) of the client's faces, cached until they change
    (new faces, or faces grouped into people again)."""
    row = db.fetch_one(f"SELECT count(*) AS n, coalesce(max(f.id), 0) AS last, "
                       f"coalesce(sum(f.person_cluster::bigint * (f.id %% 997)), 0) AS people {_FACES}", (client_id,))
    key = (row["n"], row["last"], row["people"])
    with _lock:
        if client_id not in _cache or _cache[client_id][0] != key:
            _cache[client_id] = (key, *_load(client_id))
        _cache.move_to_end(client_id)
        while len(_cache) > KEEP_CLIENTS:
            _cache.popitem(last=False)
        return _cache[client_id][1:]


def find_photos(client_id, embedding, threshold=THRESHOLD):
    """[(photo_id, similarity), ...] best first: every photo of this client with a face at least
    `threshold` alike. An event that is not linked to a client (None) finds nothing."""
    if client_id is None:
        return []
    photo_ids, vectors, _, persons = _library(client_id)
    scores = vectors @ np.asarray(embedding, dtype=np.float32)
    keep = scores >= threshold
    person = _matched_person(scores, persons)
    if person is not None:
        keep |= (persons == person) & (scores >= PERSON_FLOOR)
    best = {}
    for i in np.flatnonzero(keep):
        pid, score = int(photo_ids[i]), float(scores[i])
        if score > best.get(pid, -1.0):
            best[pid] = score
    return sorted(best.items(), key=lambda x: (-x[1], x[0]))


def _matched_person(scores, persons):
    """The person the selfie clearly is (see 5. above), or None."""
    grouped = persons >= 0
    if not grouped.any():
        return None
    best = {}
    for p, s in zip(persons[grouped].tolist(), scores[grouped].tolist()):
        if s > best.get(p, -1.0):
            best[p] = s
    ranked = sorted(best.items(), key=lambda x: -x[1])
    first = ranked[0]
    second = ranked[1][1] if len(ranked) > 1 else -1.0
    if first[1] >= PERSON and first[1] - second >= PERSON_GAP:
        return first[0]
    return None


def find_people(cur, client_id, embedding):
    """[(cluster, similarity), ...] best first: how alike each person of this client is, by the
    person's most similar face. Person numbers are read now: grouping may have changed them."""
    _, vectors, face_ids, _ = _library(client_id)
    if not len(face_ids):
        return []
    scores = dict(zip(face_ids.tolist(), (vectors @ np.asarray(embedding, dtype=np.float32)).tolist()))
    cur.execute("SELECT f.id, f.person_cluster FROM faces f JOIN photos p ON p.id = f.photo_id "
                "WHERE p.client_id = %s AND f.person_cluster IS NOT NULL", (client_id,))
    best = {}
    for face_id, cluster in cur.fetchall():
        if face_id in scores:
            best[cluster] = max(best.get(cluster, -1.0), scores[face_id])
    return sorted(best.items(), key=lambda x: (-x[1], x[0]))
