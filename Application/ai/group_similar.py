"""
Group similar photos (burst shots) and score which one of each group is the best.
Only the database is written: photos are never moved, changed or deleted.

Which photos belong together:
- taken at most BURST_SECONDS apart AND looking alike (phash from analyze_photos.py)
- photos without a capture time (WhatsApp removes it) can't be checked like that. For them:
  the groups of find_duplicates.py (exact copies and near-identical photos), and photos whose
  picture fingerprint (clip_embedding from classify_events.py) is nearly the same

The best photo has the highest best_score (0 to 100), made of three parts:
- sharpness 60: blur_score from quality_check.py, compared with the sharpest of the group
- eyes      25: the most closed eye in the photo, also from quality_check.py
- exposure  15: measured here on the preview: too dark, too bright, or washed out
"Make best" in the web app (photos.picked_best) wins over the score and is kept.

Run it after find_duplicates.py and quality_check.py.

Usage (from the ai folder, venv active):
    python group_similar.py               # every client
    python group_similar.py --client 3    # one client
"""

import math
from collections import defaultdict
from pathlib import Path

import imagehash
import numpy as np
import psycopg2
from PIL import Image

from find_duplicates import UnionFind
from scan_exif import client_filter, load_config

from paths import SCHEMA  # Application/database/schema.sql

BURST_SECONDS = 5     # longest pause between two shots of one burst
SIMILAR = 16          # phash distance (0 = identical, unrelated photos are usually 20+).
                      # Looser than find_duplicates.py, because people move during a burst.
# Without a capture time only the pictures can tell, so these are strict. Measured on 138 WhatsApp
# photos: the same scene shot again has 0.96+, the same room from another side 0.92 to 0.956.
CLIP_SAME = 0.96      # picture fingerprints this alike are enough on their own
CLIP_AND_PHASH = 0.90 # this alike is enough if the phash distance is at most SIMILAR too
WEIGHTS = {"sharp": 60, "eyes": 25, "exposure": 15}
EYES_OPEN = 0.3       # blink score up to here = open (full points)
EYES_CLOSED = 0.6     # from here = closed (no points)


def exposure(preview_path) -> float:
    """1 = well exposed, 0 = far too dark or too bright."""
    with Image.open(preview_path) as img:
        gray = np.asarray(img.convert("L"))
    tone = float(np.interp(gray.mean(), [20, 80, 175, 240], [0, 1, 1, 0]))
    lost = float((gray >= 252).mean() + (gray <= 3).mean())  # pure white or black: no detail left
    return max(0.0, tone - min(0.5, lost))


def undated_pairs(photos, hashes, at_once=500):
    """Pairs (i, j) that look like the same scene, where at least one has no capture time."""
    has = [i for i, p in enumerate(photos) if p["clip"]]
    if not any(photos[i]["taken_at"] is None for i in has):
        return
    models = {photos[i]["clip_model"] for i in has}  # fingerprints of two models can't be compared
    for model in models:
        idx = [i for i in has if photos[i]["clip_model"] == model]
        vectors = np.array([photos[i]["clip"] for i in idx], dtype=np.float32)
        vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
        undated = [k for k, i in enumerate(idx) if photos[i]["taken_at"] is None]
        for start in range(0, len(undated), at_once):  # in parts: little memory, also for 10,000 photos
            part = undated[start:start + at_once]
            alike = vectors[part] @ vectors.T
            for row, other in zip(*np.nonzero(alike >= CLIP_AND_PHASH)):
                i, j = idx[part[row]], idx[other]
                if i != j and (alike[row, other] >= CLIP_SAME or hashes[i] - hashes[j] <= SIMILAR):
                    yield i, j


def find_groups(photos, duplicate_groups):
    """photos: dicts of one client, ordered by taken_at. Returns lists of 2 or more photos."""
    uf = UnionFind(len(photos))
    hashes = [imagehash.hex_to_hash(p["phash"]) for p in photos]

    dated = [i for i, p in enumerate(photos) if p["taken_at"]]
    for n, i in enumerate(dated):
        for j in dated[n + 1:]:
            if (photos[j]["taken_at"] - photos[i]["taken_at"]).total_seconds() > BURST_SECONDS:
                break  # sorted by time: the rest is even later
            if hashes[i] - hashes[j] <= SIMILAR:
                uf.union(i, j)

    index = {p["id"]: i for i, p in enumerate(photos)}
    for ids in duplicate_groups:
        members = [index[x] for x in ids if x in index]
        undated = [i for i in members if not photos[i]["taken_at"]]
        for i in undated:
            uf.union(members[0], i)
    for i, j in undated_pairs(photos, hashes):
        uf.union(i, j)

    groups = defaultdict(list)
    for i, p in enumerate(photos):
        groups[uf.find(i)].append(p)
    return [g for g in groups.values() if len(g) > 1]


def fill_unknown(values):
    """A part that could not be measured gets the group's average, so it neither wins nor loses."""
    known = [v for v in values if v is not None]
    average = sum(known) / len(known) if known else 0.5
    return [average if v is None else v for v in values]


def score_group(group):
    """best_score for each photo of the group, in the same order."""
    # Face and whole-photo sharpness are different scales. If faces were found in some of the
    # photos, compare those; a photo where the face was not found gets the lowest of them.
    on_face = [p["blur"] for p in group if p["blur_source"] == "face" and p["blur"] is not None]
    if on_face:
        blur = [p["blur"] if p["blur_source"] == "face" else min(on_face) for p in group]
    else:
        blur = [p["blur"] for p in group]
    top = max((b for b in blur if b is not None), default=0) or 1
    parts = {
        # square root: variance grows with the square of the contrast, this makes it even
        "sharp": [None if b is None else math.sqrt(b / top) for b in blur],
        "eyes": [None if p["blink"] is None
                 else float(np.interp(p["blink"], [EYES_OPEN, EYES_CLOSED], [1, 0])) for p in group],
        "exposure": [p["exposure"] for p in group],
    }
    parts = {name: fill_unknown(values) for name, values in parts.items()}
    return [sum(WEIGHTS[name] * parts[name][i] for name in WEIGHTS) for i in range(len(group))]


def main():
    client_id = client_filter()

    conn = psycopg2.connect(**load_config())
    try:
        # add the new columns to an older database (does nothing if they are there)
        with conn, conn.cursor() as cur:
            cur.execute(SCHEMA.read_text(encoding="utf-8"))

        with conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT p.id, p.client_id, p.taken_at, p.phash, p.preview_path, p.blur_score, p.blur_source,
                       p.exposure_score, max(greatest(f.blink_left, f.blink_right)),
                       p.clip_embedding, p.clip_model
                FROM photos p LEFT JOIN faces f ON f.photo_id = p.id
                WHERE p.phash IS NOT NULL AND (%(client)s::int IS NULL OR p.client_id = %(client)s)
                GROUP BY p.id ORDER BY p.taken_at NULLS LAST, p.id
                """,
                {"client": client_id},
            )
            names = ("id", "client", "taken_at", "phash", "preview", "blur", "blur_source", "exposure", "blink",
                     "clip", "clip_model")
            photos = [dict(zip(names, row)) for row in cur.fetchall()]
            print(f"Looking for similar photos in {len(photos)} photos")
            if photos and all(p["blur"] is None for p in photos):
                print("  no blur scores yet: run quality_check.py first for a better choice")

            for i, p in enumerate(photos, 1):
                if p["exposure"] is None and p["preview"]:  # measured once, then kept
                    try:
                        p["exposure"] = exposure(p["preview"])
                        cur.execute("UPDATE photos SET exposure_score = %s WHERE id = %s", (p["exposure"], p["id"]))
                    except OSError as e:
                        print(f"  exposure not measured, photo {p['id']}: {e}")
                if i % 50 == 0 or i == len(photos):
                    print(f"  done {i}/{len(photos)} photos")

            cur.execute("SELECT array_agg(photo_id) FROM duplicates GROUP BY group_id")
            duplicate_groups = [row[0] for row in cur.fetchall()]

            # start fresh; picked_best (the user's own choice) is not touched
            cur.execute(
                "UPDATE photos SET similar_group = NULL, best_score = NULL "
                "WHERE similar_group IS NOT NULL AND (%(client)s::int IS NULL OR client_id = %(client)s)",
                {"client": client_id},
            )
            cur.execute("SELECT coalesce(max(similar_group), 0) FROM photos")
            number = cur.fetchone()[0]  # group numbers stay unique across clients

            by_client = defaultdict(list)
            for p in photos:
                by_client[p["client"]].append(p)
            found = involved = 0
            for own in by_client.values():
                for group in find_groups(own, duplicate_groups):
                    number += 1
                    found += 1
                    involved += len(group)
                    for p, score in zip(group, score_group(group)):
                        cur.execute(
                            "UPDATE photos SET similar_group = %s, best_score = %s WHERE id = %s",
                            (number, score, p["id"]),
                        )
        print(f"Finished. {found} groups of similar photos, {involved} photos in them.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
