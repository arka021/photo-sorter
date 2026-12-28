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
     MATCH_THRESHOLD are returned, best first.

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
KEEP_CLIENTS = 3  # about 2 KB per face
READ_AT_ONCE = 500

_cache = OrderedDict()  # client id -> (key, photo ids, vectors, face ids), the last used one at the end
_lock = threading.Lock()

_FACES = ("FROM faces f JOIN photos p ON p.id = f.photo_id "
          "WHERE p.client_id = %s AND f.embedding IS NOT NULL AND p.preview_path IS NOT NULL")


def _load(client_id):
    """(photo_ids, vectors, face_ids) of the client's faces, straight from the database."""
    ids, parts, face_ids = [], [], []
    with db.get_conn() as conn, conn.cursor(name="guest_faces") as cur:  # named: rows come in parts
        cur.itersize = READ_AT_ONCE
        cur.execute(f"SELECT f.photo_id, f.embedding, f.id {_FACES}", (client_id,))
        while rows := cur.fetchmany(READ_AT_ONCE):
            ids += [r[0] for r in rows]
            face_ids += [r[2] for r in rows]
            parts.append(np.array([r[1] for r in rows], dtype=np.float32))
    vectors = np.concatenate(parts) if parts else np.zeros((0, 512), np.float32)
    return np.array(ids, dtype=np.int64), vectors, np.array(face_ids, dtype=np.int64)


def _library(client_id):
    """(photo_ids, vectors, face_ids) of the client's faces, cached until they change."""
    row = db.fetch_one(f"SELECT count(*) AS n, coalesce(max(f.id), 0) AS last {_FACES}", (client_id,))
    key = (row["n"], row["last"])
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
    photo_ids, vectors, _ = _library(client_id)
    scores = vectors @ np.asarray(embedding, dtype=np.float32)
    best = {}
    for i in np.flatnonzero(scores >= threshold):
        pid, score = int(photo_ids[i]), float(scores[i])
        if score > best.get(pid, -1.0):
            best[pid] = score
    return sorted(best.items(), key=lambda x: (-x[1], x[0]))


def find_people(cur, client_id, embedding):
    """[(cluster, similarity), ...] best first: how alike each person of this client is, by the
    person's most similar face. Person numbers are read now: grouping may have changed them."""
    _, vectors, face_ids = _library(client_id)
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
