"""
Group similar photos (burst shots) and score which one of each group is the best.
Only the database is written: photos are never moved, changed or deleted.

Which photos belong together:
- taken at most BURST_SECONDS apart AND looking alike (phash from analyze_photos.py)
- second check, the picture itself (small CLIP model, sim_clip.py, vectors cached in
  photos.sim_embedding): taken at most SIMILAR_CLIP_SECONDS apart AND at least SIMILAR_CLIP alike.
  phash misses the same shot taken again a bit later, zoomed, or with people moving: on 1299 dolon
  photos, of the pairs 0.95+ alike within a minute only 2 in 3 were grouped, 0.93-0.95 only 1 in 3.
  Looked at: 0.94+ within a minute is the same moment; 0.91-0.93 is the same place, another moment.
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
    python group_similar.py --client 3 --compare   # old (phash only) vs new groups, nothing saved:
                                                   # numbers + Data/reports/similar-compare-<client>.html
    python group_similar.py --no-clip     # phash only, as before
"""

import math
import os
import sys
from collections import defaultdict
from pathlib import Path

import imagehash
import numpy as np
import psycopg2
from PIL import Image

import low_memory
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
SIM_BATCH = int(os.getenv("SIMILAR_BATCH", "8" if low_memory.on() else "32"))  # photos per batch for the picture vectors
SIM_CLIP = float(os.getenv("SIMILAR_CLIP", "0.94"))  # small-CLIP likeness that makes two photos similar
SIM_SECONDS = float(os.getenv("SIMILAR_CLIP_SECONDS", "60"))  # ... if taken at most this far apart


def fill_sim_vectors(conn, client_id, batch=None):
    """The small CLIP vector (sim_clip.py) of every photo that has none from this model yet, from the
    512 px preview, BATCH photos at a time; each batch is saved, so a stopped run goes on from there.
    The model is loaded once, and only when there is something to do."""
    import sim_clip  # noqa: PLC0415

    batch = batch or SIM_BATCH
    with conn.cursor() as cur:
        cur.execute("SELECT id, preview_path FROM photos WHERE preview_path IS NOT NULL "
                    "AND sim_model IS DISTINCT FROM %s AND (%s::int IS NULL OR client_id = %s) ORDER BY id",
                    (sim_clip.KEY, client_id, client_id))
        todo = cur.fetchall()
    if not todo:
        return
    print(f"Picture vectors (small CLIP) for {len(todo)} photos")
    model = sim_clip.load([path for _, path in todo[:4]])
    for start in range(0, len(todo), batch):
        part = todo[start:start + batch]
        vectors = model.vectors([path for _, path in part])
        with conn, conn.cursor() as cur:
            for (photo_id, _), v in zip(part, vectors):
                if v.any():
                    cur.execute("UPDATE photos SET sim_embedding = %s, sim_model = %s WHERE id = %s",
                                ([round(float(x), 6) for x in v], sim_clip.KEY, photo_id))
        del vectors
        done = min(start + batch, len(todo))
        if done % (batch * 5) == 0 or done == len(todo):
            print(f"  vectors {done}/{len(todo)}")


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


def find_groups(photos, duplicate_groups, use_clip=True):
    """photos: dicts of one client, ordered by taken_at. Returns lists of 2 or more photos.
    use_clip False: phash only (the old way, for --compare and --no-clip)."""
    uf = UnionFind(len(photos))
    hashes = [imagehash.hex_to_hash(p["phash"]) for p in photos]

    dated = [i for i, p in enumerate(photos) if p["taken_at"]]
    longest = max(BURST_SECONDS, SIM_SECONDS if use_clip else 0)
    for n, i in enumerate(dated):
        vi = photos[i].get("sim") if use_clip else None
        for j in dated[n + 1:]:
            apart = (photos[j]["taken_at"] - photos[i]["taken_at"]).total_seconds()
            if apart > longest:
                break  # sorted by time: the rest is even later
            if apart <= BURST_SECONDS and hashes[i] - hashes[j] <= SIMILAR:
                uf.union(i, j)
            elif vi is not None and apart <= SIM_SECONDS and photos[j].get("sim") is not None \
                    and float(vi @ photos[j]["sim"]) >= SIM_CLIP:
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


def compare(photos, duplicate_groups, client_id):
    """Old (phash only) and new groups side by side, nothing saved: numbers, and an HTML page with
    the previews of every new group that the old way did not have whole."""
    import html  # noqa: PLC0415

    from paths import DATA_DIR  # noqa: PLC0415

    old = find_groups(photos, duplicate_groups, use_clip=False)
    new = find_groups(photos, duplicate_groups, use_clip=True)
    in_old = {p["id"]: n for n, g in enumerate(old) for p in g}
    sizes = lambda gs: sorted((len(g) for g in gs), reverse=True)  # noqa: E731
    print(f"\nold (phash, {BURST_SECONDS} s): {len(old)} groups, {sum(map(len, old))} photos in them, biggest {sizes(old)[:5]}")
    print(f"new (+ small CLIP >= {SIM_CLIP} within {SIM_SECONDS:.0f} s): {len(new)} groups, "
          f"{sum(map(len, new))} photos in them, biggest {sizes(new)[:5]}")
    changed = [g for g in new if len({in_old.get(p["id"]) for p in g}) > 1 or any(p["id"] not in in_old for p in g)]
    print(f"new groups that are not an old group: {len(changed)}, photos added to groups: "
          f"{sum(map(len, new)) - sum(map(len, old))}")
    out = DATA_DIR / "reports" / f"similar-compare-{client_id or 'all'}.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    parts = [f"<h1>Similar photos: old vs new</h1><p>Old: {len(old)} groups, {sum(map(len, old))} photos. "
             f"New: {len(new)} groups, {sum(map(len, new))} photos. Below: the {len(changed)} new groups the old "
             "way did not have whole. A coloured border = the photo's old group (none = not grouped before).</p>"]
    colours = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#46f0f0", "#f032e6", "#bcf60c"]
    for k, g in enumerate(changed, 1):
        cells = []
        for p in g:
            n = in_old.get(p["id"])
            border = "4px solid " + colours[n % len(colours)] if n is not None else "4px dashed #999"
            when = p["taken_at"].strftime("%H:%M:%S") if p["taken_at"] else "-"
            cells.append(f'<figure><img src="{Path(p["preview"]).as_uri()}" style="border:{border}">'
                         f'<figcaption>#{p["id"]} {when}</figcaption></figure>')
        parts.append(f"<h3>Group {k}: {len(g)} photos</h3><div class=row>{''.join(cells)}</div>")
    style = ("<style>body{font-family:sans-serif} .row{display:flex;flex-wrap:wrap;gap:6px} figure{margin:0}"
             " img{height:140px} figcaption{font-size:11px}</style>")
    out.write_text(f"<!DOCTYPE html><meta charset=utf-8><title>{html.escape(out.stem)}</title>{style}"
                   + "".join(parts), encoding="utf-8")
    print(f"Pictures to look at: {out}")


def main():
    client_id = client_filter()
    use_clip = "--no-clip" not in sys.argv
    comparing = "--compare" in sys.argv

    conn = psycopg2.connect(**load_config())
    try:
        # add the new columns to an older database (does nothing if they are there)
        with conn, conn.cursor() as cur:
            cur.execute(SCHEMA.read_text(encoding="utf-8"))
        if use_clip:
            fill_sim_vectors(conn, client_id)

        with conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT p.id, p.client_id, p.taken_at, p.phash, p.preview_path, p.blur_score, p.blur_source,
                       p.exposure_score, max(greatest(f.blink_left, f.blink_right)),
                       p.clip_embedding, p.clip_model, p.sim_embedding, p.sim_model
                FROM photos p LEFT JOIN faces f ON f.photo_id = p.id
                WHERE p.phash IS NOT NULL AND (%(client)s::int IS NULL OR p.client_id = %(client)s)
                GROUP BY p.id ORDER BY p.taken_at NULLS LAST, p.id
                """,
                {"client": client_id},
            )
            names = ("id", "client", "taken_at", "phash", "preview", "blur", "blur_source", "exposure", "blink",
                     "clip", "clip_model", "sim", "sim_model")
            photos = [dict(zip(names, row)) for row in cur.fetchall()]
            import sim_clip  # noqa: PLC0415  (only its model name: the model itself is not loaded here)

            for p in photos:  # vectors of another model can't be compared: left out
                p["sim"] = np.asarray(p["sim"], np.float32) if p["sim"] and p["sim_model"] == sim_clip.KEY else None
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
            if comparing:
                for cid in sorted({p["client"] for p in photos}):
                    print(f"\n== client {cid}")
                    compare([p for p in photos if p["client"] == cid], duplicate_groups, cid)
                conn.rollback()  # exposure scores measured above are kept next time anyway
                return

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
                for group in find_groups(own, duplicate_groups, use_clip):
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
