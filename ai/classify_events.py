"""
Phase 3 (part 2): look at the photos and give each event a label, for any kind of
photo collection: a wedding, a trip, a birthday, old family memories, pets, ...

CLIP compares the previews with a text description of every category below.
  - Dated photos: grouped into events by time (group_events.py). Each photo of the
    event (up to SAMPLES_PER_EVENT, spread over the event) votes, and the category
    with the highest average score becomes the event's label.
  - Photos without a date (scans of old prints, photos from chats, screenshots):
    each one is labelled on its own, and photos with the same label are put
    together in one undated event, so they still get a folder of their own.

A label that only one photo got has no folder of its own: that photo goes into "other"
(MIN_PHOTOS_PER_FOLDER). Photos can be moved to another folder by hand in the web app.

To add or change categories, edit CATEGORIES: the key becomes the folder name,
the value is what the photo should look like.

Usage (from the ai folder, venv active):
    python classify_events.py               # every client
    python classify_events.py --client 3    # one client
"""

import open_clip
import psycopg2
import torch
from PIL import Image

from scan_exif import client_filter, load_config

MODEL_NAME = "ViT-B-32"
PRETRAINED = "laion2b_s34b_b79k"
SAMPLES_PER_EVENT = 24
BATCH = 32
# a label with fewer photos than this (in the whole client) gets no folder of its own:
# its photos go into "other"
MIN_PHOTOS_PER_FOLDER = 2
OTHER = "other"

CATEGORIES = {
    # weddings and ceremonies
    "wedding": "a photo of a wedding ceremony with the bride and groom",
    "mehendi": "a photo of a mehendi ceremony with henna on hands",
    "haldi": "a photo of a haldi ceremony with turmeric paste and yellow clothes",
    "biday": "a photo of a bride leaving her parents home, farewell ceremony",
    "festival": "a photo of a religious festival, puja or temple celebration",
    "birthday": "a photo of a birthday party with a cake and candles",
    "party": "a photo of a party or celebration with people dancing",
    "concert": "a photo of a concert or a stage performance",
    "school": "a photo at a school, college or graduation ceremony",
    # travel and outdoors
    "beach": "a travel photo at a beach with the sea and sand",
    "mountains": "a travel photo in the mountains, hills or snow",
    "nature": "a landscape photo of nature, a forest, river, lake or fields",
    "city": "a photo of city streets, buildings and traffic",
    "monument": "a tourist photo at a famous monument, fort, palace or historic place",
    # people and everyday life
    "portrait": "a portrait photo of one person",
    "group": "a photo of a group of people posing together",
    "family": "a casual family photo at home",
    "kids": "a photo of a baby or young children",
    "pets": "a photo of a pet dog or cat",
    "sports": "a photo of people playing a sport or game",
    "food": "a photo of food or a meal on a table",
    # memories and the rest
    "old photos": "an old faded vintage photograph, a scanned print or a black and white photo",
    "documents": "a photo of a document, receipt, screenshot or text",
    "other": "a random everyday photo of an object or scene",
}


def load_model():
    model, _, preprocess = open_clip.create_model_and_transforms(MODEL_NAME, pretrained=PRETRAINED)
    model.eval()
    tokenizer = open_clip.get_tokenizer(MODEL_NAME)
    return model, preprocess, tokenizer


def encode_text(model, tokenizer, texts):
    with torch.no_grad():
        feats = model.encode_text(tokenizer(texts))
        return feats / feats.norm(dim=-1, keepdim=True)


def open_for_clip(path):
    """A photo for CLIP: its 1600 px work copy (or the preview if there is none yet), decoded
    straight at a small size with draft (CLIP looks at 224 px anyway), as RGB."""
    img = Image.open(path)
    img.draft("RGB", (448, 448))
    return img.convert("RGB")


# CLIP looks at the work copy (photos.work_path); photos made before work copies: the preview
PICTURE = "coalesce(work_path, preview_path)"


def category_scores(model, preprocess, paths, text_feats):
    """Probability of every category for every photo: tensor [len(paths), categories].
    Photos that cannot be opened are left out."""
    out = []
    for i in range(0, len(paths), BATCH):
        images = []
        for p in paths[i:i + BATCH]:
            try:
                images.append(preprocess(open_for_clip(p)))
            except Exception as e:  # noqa: BLE001 - a broken preview must not stop the run
                print(f"  could not open {p}: {e}")
        if not images:
            continue
        with torch.no_grad():
            feats = model.encode_image(torch.stack(images))
            feats = feats / feats.norm(dim=-1, keepdim=True)
            out.append((100.0 * feats @ text_feats.T).softmax(dim=-1))
    return torch.cat(out) if out else None


def label_dated_events(cur, client_id, model, preprocess, text_feats, names):
    cur.execute(
        "SELECT id FROM events WHERE client_id = %s AND started_at IS NOT NULL ORDER BY id",
        (client_id,),
    )
    event_ids = [r[0] for r in cur.fetchall()]
    for n, event_id in enumerate(event_ids, 1):
        print(f"  event {n}/{len(event_ids)}")
        cur.execute(
            f"SELECT {PICTURE} FROM photos WHERE event_id = %s AND {PICTURE} IS NOT NULL ORDER BY taken_at",
            (event_id,),
        )
        previews = [r[0] for r in cur.fetchall()]
        if not previews:
            print(f"  event {event_id}: no previews, skipped")
            continue
        # photos spread across the event
        step = max(1, len(previews) // SAMPLES_PER_EVENT)
        sample = previews[::step][:SAMPLES_PER_EVENT]
        scores = category_scores(model, preprocess, sample, text_feats)
        if scores is None:
            continue
        avg = scores.mean(dim=0)
        best = int(avg.argmax())
        cur.execute("UPDATE events SET label = %s WHERE id = %s", (names[best], event_id))
        print(f"  event {event_id}: {names[best]} ({float(avg[best]):.0%}, {len(sample)} photos looked at)")


def label_undated_photos(cur, client_id, model, preprocess, text_feats, names):
    # start again: earlier undated groups are rebuilt from scratch
    cur.execute(
        "UPDATE photos SET event_id = NULL WHERE client_id = %s AND event_id IN "
        "(SELECT id FROM events WHERE client_id = %s AND started_at IS NULL)",
        (client_id, client_id),
    )
    cur.execute("DELETE FROM events WHERE client_id = %s AND started_at IS NULL", (client_id,))

    cur.execute(
        f"SELECT id, {PICTURE} FROM photos "
        f"WHERE client_id = %s AND event_id IS NULL AND {PICTURE} IS NOT NULL ORDER BY id",
        (client_id,),
    )
    rows = cur.fetchall()
    if not rows:
        return
    print(f"  {len(rows)} photos without a date: labelling each one")

    groups = {}
    for i in range(0, len(rows), BATCH):
        chunk = rows[i:i + BATCH]
        ok = []
        images = []
        for photo_id, preview in chunk:
            try:
                images.append(open_for_clip(preview))
                ok.append(photo_id)
            except Exception as e:  # noqa: BLE001
                print(f"  could not open {preview}: {e}")
        if not images:
            continue
        with torch.no_grad():
            feats = model.encode_image(torch.stack([preprocess(im) for im in images]))
            feats = feats / feats.norm(dim=-1, keepdim=True)
            best = (feats @ text_feats.T).argmax(dim=-1).tolist()
        for photo_id, b in zip(ok, best):
            groups.setdefault(names[b], []).append(photo_id)
        print(f"  undated {min(i + BATCH, len(rows))}/{len(rows)}")

    for label, ids in sorted(groups.items()):
        cur.execute(
            "INSERT INTO events (client_id, label) VALUES (%s, %s) RETURNING id",
            (client_id, label),
        )
        event_id = cur.fetchone()[0]
        cur.execute("UPDATE photos SET event_id = %s WHERE id = ANY(%s)", (event_id, ids))
        print(f"  undated -> {label}: {len(ids)} photos")


def merge_small_folders(cur, client_id):
    cur.execute(
        "SELECT e.label, count(p.id) FROM events e JOIN photos p ON p.event_id = e.id "
        "WHERE e.client_id = %s AND e.label IS NOT NULL GROUP BY e.label",
        (client_id,),
    )
    small = [label for label, n in cur.fetchall() if n < MIN_PHOTOS_PER_FOLDER and label != OTHER]
    if not small:
        return
    cur.execute(
        "UPDATE events SET label = %s WHERE client_id = %s AND label = ANY(%s)",
        (OTHER, client_id, small),
    )
    # undated "other" groups become one
    cur.execute(
        "SELECT id FROM events WHERE client_id = %s AND label = %s AND started_at IS NULL ORDER BY id",
        (client_id, OTHER),
    )
    ids = [r[0] for r in cur.fetchall()]
    if len(ids) > 1:
        cur.execute("UPDATE photos SET event_id = %s WHERE event_id = ANY(%s)", (ids[0], ids[1:]))
        cur.execute("DELETE FROM events WHERE id = ANY(%s)", (ids[1:],))
    print(f"  only {MIN_PHOTOS_PER_FOLDER - 1} photo, moved to '{OTHER}': {', '.join(sorted(small))}")


def day_name(label, when):
    return f"{label} {when.day} {when.strftime('%b').lower()}"  # e.g. "biday 14 dec"


def unique_labels(cur, client_id):
    """No two folders with the same name: events of a client that got the same label on
    different days keep their own folder, named with the day ("biday 14 dec", "biday 15 dec";
    a second one on the same day gets " 2"). Undated groups with the same label become one."""
    cur.execute(
        "SELECT label FROM events WHERE client_id = %s AND label IS NOT NULL "
        "GROUP BY label HAVING count(*) > 1",
        (client_id,),
    )
    for (label,) in cur.fetchall():
        cur.execute(
            "SELECT id FROM events WHERE client_id = %s AND label = %s AND started_at IS NULL ORDER BY id",
            (client_id, label),
        )
        undated = [r[0] for r in cur.fetchall()]
        if len(undated) > 1:
            cur.execute("UPDATE photos SET event_id = %s WHERE event_id = ANY(%s)", (undated[0], undated[1:]))
            cur.execute("DELETE FROM events WHERE id = ANY(%s)", (undated[1:],))
        cur.execute(
            "SELECT id, started_at FROM events WHERE client_id = %s AND label = %s "
            "AND started_at IS NOT NULL ORDER BY started_at, id",
            (client_id, label),
        )
        dated = cur.fetchall()
        if len(dated) + min(len(undated), 1) < 2:
            continue
        cur.execute("SELECT label FROM events WHERE client_id = %s AND label IS NOT NULL", (client_id,))
        taken = {r[0] for r in cur.fetchall()}
        names = []
        for event_id, started in dated:
            name, n = day_name(label, started), 2
            while name in taken:
                name, n = f"{day_name(label, started)} {n}", n + 1
            taken.add(name)
            cur.execute("UPDATE events SET label = %s WHERE id = %s", (name, event_id))
            names.append(name)
        print(f"  '{label}' was on {len(dated)} days: {', '.join(names)}")


def main():
    only = client_filter()
    model, preprocess, tokenizer = load_model()
    names = list(CATEGORIES.keys())
    text_feats = encode_text(model, tokenizer, list(CATEGORIES.values()))

    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            if only is None:
                cur.execute("SELECT id FROM clients ORDER BY id")
                client_ids = [r[0] for r in cur.fetchall()]
            else:
                client_ids = [only]
            for client_id in client_ids:
                print(f"Client {client_id}")
                label_dated_events(cur, client_id, model, preprocess, text_feats, names)
                label_undated_photos(cur, client_id, model, preprocess, text_feats, names)
                merge_small_folders(cur, client_id)
                unique_labels(cur, client_id)
    finally:
        conn.close()


if __name__ == "__main__":
    main()
