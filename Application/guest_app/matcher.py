"""
Find the photos a selfie's face appears in, among ALL photos of the photo sorter
(every client, every folder), using the face fingerprints scan_faces.py already stored
in faces.embedding. No face is detected again.

How it works:
  1. every stored face fingerprint is loaded once into memory (numpy), and reloaded
     when the faces table changes (a new import or a new face scan);
  2. similarity = dot product of two fingerprints (both have length 1, so this is the
     cosine similarity): 1.0 = identical, near 0 = unrelated;
  3. each photo gets the score of its best-matching face; photos at or above
     MATCH_THRESHOLD are returned, best first, at most MATCH_MAX_PHOTOS.

MATCH_THRESHOLD (in .env, default 0.72): the same person seen from the side or small in a group
photo often scores only 0.72-0.80. Strangers scored up to 0.73 (one of 66 matches on 138 test
photos), so going lower brings in more of them.
Higher = fewer wrong photos but more missed ones; lower = the opposite.
"""

import os
import threading

import numpy as np

import db

THRESHOLD = float(os.getenv("MATCH_THRESHOLD", "0.72"))
MAX_PHOTOS = int(os.getenv("MATCH_MAX_PHOTOS", "300"))

_cache = {"key": None, "photo_ids": None, "vectors": None}
_lock = threading.Lock()


def _library():
    """(photo_ids, vectors) of every stored face, cached until the faces table changes."""
    key = db.fetch_one("SELECT count(*) AS n, coalesce(max(id), 0) AS last FROM faces WHERE embedding IS NOT NULL")
    key = (key["n"], key["last"])
    with _lock:
        if _cache["key"] != key:
            rows = db.fetch_all(
                "SELECT f.photo_id, f.embedding FROM faces f JOIN photos p ON p.id = f.photo_id "
                "WHERE f.embedding IS NOT NULL AND p.preview_path IS NOT NULL"
            )
            _cache["photo_ids"] = np.array([r["photo_id"] for r in rows], dtype=np.int64)
            _cache["vectors"] = (np.array([r["embedding"] for r in rows], dtype=np.float32)
                                 if rows else np.zeros((0, 512), np.float32))
            _cache["key"] = key
        return _cache["photo_ids"], _cache["vectors"]


def find_photos(embedding, threshold=THRESHOLD, limit=MAX_PHOTOS):
    """[(photo_id, similarity), ...] best first: photos with a face at least `threshold` alike."""
    photo_ids, vectors = _library()
    if not len(photo_ids):
        return []
    scores = vectors @ np.asarray(embedding, dtype=np.float32)
    best = {}
    for pid, score in zip(photo_ids[scores >= threshold], scores[scores >= threshold]):
        pid, score = int(pid), float(score)
        if score > best.get(pid, -1.0):
            best[pid] = score
    return sorted(best.items(), key=lambda x: x[1], reverse=True)[:limit]
