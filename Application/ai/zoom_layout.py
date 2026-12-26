"""
Layout of an Infinite Zoom Reel (ai/infinite_zoom.py): for every photo, its 4:3 crop and
where the card of the next photo sits on it.

  crop  [fx, fy, fw]: left and top as fractions of the photo's width and height, and the
        crop's width as a fraction of the photo's width (its height follows from 4:3).
        Fractions, so the same crop fits the 512 px preview and the full-size original.
        Automatic: the largest 4:3 part that holds every face whole (faces stored by
        scan_faces.py); if they don't all fit, the part holding the most face area.
  card  [x, y]: centre of the next photo's card, in window pixels (1080 x 810).
        Automatic: the plainest spot (fewest edges, OpenCV Sobel) whose card, and a ring
        around it, touches no face. The last photo has no card (None).

Everything is worked out on the previews (fast); originals are not opened here.

    python zoom_layout.py --photos 4024,4026,4028            -> JSON on stdout
    python zoom_layout.py --input layout.json                -> same, keeping what is given
        input: [{"id": 4024, "crop": [..] | null, "card": [..] | null}, ...] (in reel order);
        a crop or card given is kept (moved by hand in the web app), the rest is automatic.
"""

import argparse
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image, ImageOps

from infinite_zoom import CARD, MARGIN, WIN_H, WIN_W

FACE_PAD = 0.25     # a face box is grown by this much on each side (hair, chin) before checks
RING = 0.5          # the card keeps half its own size of space around it free of faces


# ---------- crop ----------

def max_crop(aspect):
    """(fw, fh): the largest 4:3 crop of a photo with this width/height, as fractions."""
    if aspect >= 4 / 3:
        return (4 / 3) / aspect, 1.0
    return 1.0, aspect * 3 / 4


def crop_height(fw, aspect):
    return fw * aspect * 3 / 4


def auto_crop(aspect, faces, fw=None):
    """[fx, fy, fw] holding every face whole if possible. faces: [fx, fy, fw, fh] fractions."""
    mw, mh = max_crop(aspect)
    fw = min(mw, fw or mw)
    fh = crop_height(fw, aspect)
    faces = [grow(f, FACE_PAD / 2) for f in faces]

    def place(span, size, centre_at):
        """start of a window `size` long on [0, 1] covering the most face length of `span` boxes."""
        if size >= 1 or not span:
            return max(0.0, min(1 - size, centre_at - size / 2)) if span else (1 - size) / 2
        lo, hi = min(a for a, _ in span), max(b for _, b in span)
        if hi - lo <= size:                       # all faces fit: centre on them
            return max(0.0, min(1 - size, centre_at - size / 2))
        best, best_cover = 0.0, -1.0              # they don't: the most face area kept whole
        for start in sorted({a for a, _ in span} | {b - size for _, b in span}):
            start = max(0.0, min(1 - size, start))
            cover = sum(b - a for a, b in span if a >= start - 1e-9 and b <= start + size + 1e-9)
            if cover > best_cover:
                best, best_cover = start, cover
        return best

    xs = [(f[0], f[0] + f[2]) for f in faces]
    ys = [(f[1], f[1] + f[3]) for f in faces]
    cx = (min(a for a, _ in xs) + max(b for _, b in xs)) / 2 if xs else 0.5
    # faces a little above the middle (room for bodies below), as a photographer would frame them
    cy = (min(a for a, _ in ys) + max(b for _, b in ys)) / 2 + fh * 0.08 if ys else 0.5
    return [round(place(xs, fw, cx), 5), round(place(ys, fh, cy), 5), round(fw, 5)]


def grow(box, by):
    x, y, w, h = box
    return [x - w * by, y - h * by, w * (1 + 2 * by), h * (1 + 2 * by)]


def faces_in_crop(faces, crop, aspect):
    """Face boxes in window pixels (WIN_W x WIN_H) of this crop; parts outside are cut off."""
    fx, fy, fw = crop
    fh = crop_height(fw, aspect)
    out = []
    for x, y, w, h in faces:
        x0, y0 = (x - fx) / fw * WIN_W, (y - fy) / fh * WIN_H
        x1, y1 = x0 + w / fw * WIN_W, y0 + h / fh * WIN_H
        if x1 > 0 and y1 > 0 and x0 < WIN_W and y0 < WIN_H:
            out.append([x0, y0, x1, y1])
    return out


def cut_faces(faces, crop, aspect):
    """How many faces the crop cuts (partly outside it)."""
    fx, fy, fw = crop
    fh = crop_height(fw, aspect)
    return sum(1 for x, y, w, h in faces
               if (x < fx - 1e-6 or y < fy - 1e-6 or x + w > fx + fw + 1e-6 or y + h > fy + fh + 1e-6)
               and (x + w > fx and y + h > fy and x < fx + fw and y < fy + fh))


# ---------- card ----------

def card_spot(window_rgb, faces_px=(), card=CARD, margin=MARGIN):
    """Centre (x, y), window pixels, of the plainest spot whose card and ring touch no face.
    window_rgb: the crop as it is shown (any size, 4:3). faces_px: [x0, y0, x1, y1] window px."""
    q = 4                                                  # work at a quarter of the window
    w, h = WIN_W // q, WIN_H // q
    gray = cv2.resize(cv2.cvtColor(window_rgb, cv2.COLOR_RGB2GRAY), (w, h), interpolation=cv2.INTER_AREA)
    gx, gy = cv2.Sobel(gray, cv2.CV_32F, 1, 0), cv2.Sobel(gray, cv2.CV_32F, 0, 1)
    edges = np.sqrt(gx * gx + gy * gy)
    cw, ch = WIN_W * card / q, WIN_H * card / q
    rw, rh = int(cw * (1 + 2 * RING)) | 1, int(ch * (1 + 2 * RING)) | 1   # card + ring
    busy = cv2.boxFilter(edges, -1, (rw, rh))
    # faces: forbid every centre whose card + ring would touch one
    blocked = np.zeros((h, w), np.uint8)
    for x0, y0, x1, y1 in faces_px:
        bx0, by0 = int((x0 / q) - rw / 2), int((y0 / q) - rh / 2)
        bx1, by1 = int(np.ceil(x1 / q + rw / 2)), int(np.ceil(y1 / q + rh / 2))
        blocked[max(0, by0):max(0, by1), max(0, bx0):max(0, bx1)] = 1
    m = WIN_W * margin / q
    lo_x, hi_x = int(np.ceil(m + cw / 2)), int(w - m - cw / 2)
    lo_y, hi_y = int(np.ceil(m + ch / 2)), int(h - m - ch / 2)
    area = busy[lo_y:hi_y, lo_x:hi_x].copy()
    free = blocked[lo_y:hi_y, lo_x:hi_x] == 0
    if free.any():
        area[~free] = np.inf
    else:  # faces everywhere: the plainest spot anyway (rare: a crowd filling the photo)
        pass
    y, x = np.unravel_index(np.argmin(area), area.shape)
    return [float((x + lo_x) * q), float((y + lo_y) * q)]


# ---------- photos from the database ----------

def photo_rows(ids):
    import psycopg2  # noqa: PLC0415
    from scan_exif import load_config  # noqa: PLC0415

    with psycopg2.connect(**load_config()) as conn, conn.cursor() as cur:
        cur.execute("SELECT id, path, preview_path FROM photos WHERE id = ANY(%s)", (ids,))
        rows = {r[0]: r for r in cur.fetchall()}
        cur.execute("SELECT photo_id, bbox FROM faces WHERE photo_id = ANY(%s) AND bbox IS NOT NULL", (ids,))
        faces = {}
        for pid, bbox in cur.fetchall():
            faces.setdefault(pid, []).append(bbox)
    missing = [i for i in ids if i not in rows]
    if missing:
        sys.exit(f"Photos not found: {missing}")
    return [(rows[i], faces.get(i, [])) for i in ids]


def layout(entries):
    """entries: [{"id", "crop"?, "card"?}] in reel order -> full layout (see top of file)."""
    rows = photo_rows([int(e["id"]) for e in entries])
    out = []
    for e, ((pid, path, preview), boxes) in zip(entries, rows):
        img = ImageOps.exif_transpose(Image.open(preview)).convert("RGB")  # previews are upright already
        pw, ph = img.size
        aspect = pw / ph
        faces = [[x / pw, y / ph, w / pw, h / ph] for x, y, w, h in boxes]
        crop = e.get("crop") or auto_crop(aspect, faces)
        out.append({
            "id": pid, "name": os.path.basename(path), "original": os.path.isfile(path),
            "aspect": round(aspect, 5), "max_fw": round(max_crop(aspect)[0], 5),
            "faces": [[round(v, 5) for v in f] for f in faces],
            "crop": [round(float(v), 5) for v in crop], "crop_auto": not e.get("crop"),
            "cut_faces": cut_faces(faces, crop, aspect),
            "card": e.get("card"), "card_auto": not e.get("card"),
            "_img": img,
        })
    for n, item in enumerate(out):
        if n == len(out) - 1:
            item["card"], item["card_auto"] = None, False      # nothing comes after the last photo
        elif not item["card"]:
            fx, fy, fw = item["crop"]
            pw, ph = item["_img"].size
            box = (fx * pw, fy * ph, (fx + fw) * pw, fy * ph + crop_height(fw, item["aspect"]) * ph)
            shown = np.asarray(item["_img"].crop(tuple(round(v) for v in box)))
            faces = faces_in_crop([grow(f, FACE_PAD) for f in item["faces"]], item["crop"], item["aspect"])
            item["card"] = card_spot(shown, faces)
        if item["card"]:
            item["card"] = [round(float(v), 1) for v in item["card"]]
    for item in out:
        del item["_img"]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--photos", help="photo ids in reel order, e.g. 4024,4026,4028")
    ap.add_argument("--input", help="JSON: [{id, crop?, card?}] in reel order")
    args = ap.parse_args()
    if args.input:
        with open(args.input, encoding="utf-8") as f:
            entries = json.load(f)
    elif args.photos:
        entries = [{"id": int(x)} for x in args.photos.split(",")]
    else:
        sys.exit("Give --photos or --input")
    print(json.dumps(layout(entries)))


if __name__ == "__main__":
    main()
