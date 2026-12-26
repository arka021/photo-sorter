"""
Infinite Zoom Reel: one continuous nested zoom through a list of photos.

The video is 1080x1920, 30 fps, black, with a 1080x810 (4:3) photo window in the middle.
Inside the photo on screen sits a small card (the next photo, s = 9 % of the window width,
also 4:3). The camera zooms into that card until it fills the window exactly; by then the
card of the photo after it is already visible inside it, and so on. No cuts, fades or
zoom-outs: the last frame of one zoom is the same picture as the first frame of the next.

Maths (all in window pixels, W = window size, C = window centre):
    card of photo i+1 inside photo i: centre c_i, width s * W
    photo i+1 -> photo i:   q  ->  c_i + s * (q - C)
    fixed point:            P  =  (c_i - s * C) / (1 - s)
    camera scale:           S(t) = (1 / s) ** ease(t),   ease = (1 - cos(pi t)) / 2
    every point:            point' = P + S * (point - P)
At S = 1/s the card covers the window exactly, so the next photo takes over seamlessly.

Every frame draws the photo on screen plus every card nested inside it that is at least
one pixel big (4 levels with s = 9 %), each one straight from a high resolution copy
(a mipmap pyramid of the 4:3 crop), so nothing is ever enlarged from a small picture and
cards never pop in.

Timing: HOLD seconds still, then ZOOM seconds of zoom, per photo; the last photo holds LAST_HOLD.
--speed 2 makes it twice as fast.

Originals are only read (RAW: the full-size JPEG inside it). Nothing is written next to them.

Test with 3 photos (from the ai folder, venv active):
    python infinite_zoom.py --photos 3901,3905,3910 --out test.mp4
    python infinite_zoom.py --files a.jpg b.jpg c.jpg --out test.mp4 [--preview] [--music song.mp3]
    python infinite_zoom.py --client 17 --label biday --count 3 --out test.mp4

Layout (ai/zoom_layout.py): every photo is cropped to 4:3 without cutting faces, and each
card goes on the plainest spot that touches no face. --layout gives a layout made (and
adjusted by hand) in the web app: [{id, crop: [fx, fy, fw], card: [x, y]}, ...].
Pictures given with --files have no stored faces: middle crop, plainest spot.
"""

import argparse
import json
import math
import subprocess
import sys
import time
from pathlib import Path

import cv2
import imageio_ffmpeg
import numpy as np

FPS = 30
OUT_W, OUT_H = 1080, 1920            # video
WIN_W, WIN_H = 1080, 810             # photo window (4:3), centred
CARD = 0.09                          # card width / window width
HOLD, ZOOM, LAST_HOLD = 0.3, 1.0, 2.0
MAX_SIDE = 4320                      # largest copy kept of each photo (4x the window width)
MARGIN = 0.06                        # card keeps this much of the window width from the edges
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()


# ---------- the photos ----------

def load_picture(path, preview=None):
    """The photo as an RGB numpy array, upright, as big as the file has it (RAW: its JPEG)."""
    from PIL import Image  # noqa: PLC0415
    from make_reel import open_photo  # noqa: PLC0415  JPG / PNG / RAW, with the right rotation

    img = open_photo(path, preview)
    if img is None:
        raise ValueError(f"could not open {path}")
    if isinstance(img, Image.Image):
        img = np.asarray(img.convert("RGB"))
    return img


def crop_43(img, crop=None):
    """4:3 part of the picture. crop = [fx, fy, fw]: left, top (fractions of the picture's width
    and height) and width (fraction of its width); None = the largest one in the middle."""
    h, w = img.shape[:2]
    if crop is None:
        cw = min(w, h * 4 // 3)
        x, y = (w - cw) // 2, (h - cw * 3 // 4) // 2
    else:
        cw = min(w, h * 4 // 3, max(16, int(round(crop[2] * w))))
        x, y = int(round(crop[0] * w)), int(round(crop[1] * h))
    ch = cw * 3 // 4
    x, y = max(0, min(w - cw, x)), max(0, min(h - ch, y))
    return img[y:y + ch, x:x + cw]


class Pyramid:
    """One photo at several sizes: the full 4:3 crop (at most MAX_SIDE wide), half, quarter, ...
    A card is drawn from the smallest size that is still at least as wide as it is on screen,
    so it is sharp when big and does not flicker when small."""

    def __init__(self, rgb):
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        if bgr.shape[1] > MAX_SIDE:
            bgr = cv2.resize(bgr, (MAX_SIDE, MAX_SIDE * 3 // 4), interpolation=cv2.INTER_AREA)
        self.levels = [bgr]
        while self.levels[-1].shape[1] > 64:
            self.levels.append(cv2.pyrDown(self.levels[-1]))

    def pick(self, width_on_screen):
        for img in reversed(self.levels):          # smallest first
            if img.shape[1] >= width_on_screen:
                return img
        return self.levels[0]


# ---------- the maths ----------

def ease(t):
    return (1 - math.cos(math.pi * t)) / 2


def card_matrix(c, s=CARD):
    """photo i+1 -> photo i (3x3): q -> c + s (q - C)."""
    cx, cy = WIN_W / 2, WIN_H / 2
    return np.array([[s, 0, c[0] - s * cx], [0, s, c[1] - s * cy], [0, 0, 1]], dtype=np.float64)


def camera_matrix(c, scale, s=CARD):
    """point' = P + S (point - P), P = (c - s C) / (1 - s)."""
    px = (c[0] - s * WIN_W / 2) / (1 - s)
    py = (c[1] - s * WIN_H / 2) / (1 - s)
    return np.array([[scale, 0, px * (1 - scale)], [0, scale, py * (1 - scale)], [0, 0, 1]], dtype=np.float64)


def draw_frame(photos, cards, i, scale, k=1.0, s=CARD):
    """The window (WIN_W*k x WIN_H*k, BGR) with photo i under the camera (scale), and every
    card nested in it. cards[j] = centre of photo j+1's card inside photo j (window pixels)."""
    w, h = int(round(WIN_W * k)), int(round(WIN_H * k))
    canvas = np.zeros((h, w, 3), np.uint8)
    view = np.diag([k, k, 1.0]) @ (camera_matrix(cards[i], scale, s) if i < len(cards) else np.eye(3))
    j = i
    while j < len(photos):
        width = WIN_W * view[0, 0]                  # this photo's width on screen, pixels
        if width < 1:
            break
        src = photos[j].pick(width)
        sh, sw = src.shape[:2]
        m = view @ np.diag([WIN_W / sw, WIN_H / sh, 1.0])   # source pixels -> screen
        # only the screen area this photo covers
        x0, y0 = m[0, 2], m[1, 2]
        x1, y1 = x0 + m[0, 0] * sw, y0 + m[1, 1] * sh
        rx0, ry0 = max(0, int(math.floor(x0))), max(0, int(math.floor(y0)))
        rx1, ry1 = min(w, int(math.ceil(x1))), min(h, int(math.ceil(y1)))
        if rx1 > rx0 and ry1 > ry0:
            shifted = m.copy()
            shifted[0, 2] -= rx0
            shifted[1, 2] -= ry0
            roi = canvas[ry0:ry1, rx0:rx1].copy()
            cv2.warpAffine(src, shifted[:2], (rx1 - rx0, ry1 - ry0), dst=roi,
                           flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_TRANSPARENT)
            canvas[ry0:ry1, rx0:rx1] = roi
        if j >= len(cards):
            break
        view = view @ card_matrix(cards[j], s)       # one level deeper: the next card
        j += 1
    return canvas


# ---------- the timeline ----------

def timeline(n, speed=1.0):
    """[(photo index, camera scale)] for every frame."""
    hold = max(1, round(HOLD / speed * FPS))
    zoom = max(2, round(ZOOM / speed * FPS))
    last = max(1, round(LAST_HOLD * FPS))  # the last photo always holds 2 s
    frames = []
    for i in range(n - 1):
        frames += [(i, 1.0)] * hold
        # f = 0 .. zoom-1: the frame at S = 1/s is the next photo's first hold frame
        frames += [(i, (1 / CARD) ** ease(f / zoom)) for f in range(zoom)]
    frames += [(n - 1, 1.0)] * last
    return frames


def render(pictures, cards, out, preview=False, speed=1.0, music=None, progress=print):
    """pictures: RGB arrays (already 4:3); cards: n-1 card centres. Writes out (mp4)."""
    k = 0.25 if preview else 1.0
    ow, oh = int(OUT_W * k), int(OUT_H * k)
    # centred, on an even row: the video stores colour per 2x2 pixels, so an odd edge would bleed
    wy = (oh - int(round(WIN_H * k))) // 2 // 2 * 2
    photos = [Pyramid(p) for p in pictures]
    frames = timeline(len(photos), speed)
    seconds = len(frames) / FPS
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
           "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{ow}x{oh}", "-r", str(FPS), "-i", "-"]
    if music:
        cmd += ["-stream_loop", "-1", "-i", str(music)]
    cmd += ["-map", "0:v", "-c:v", "libx264", "-preset", "veryfast" if preview else "medium",
            "-crf", "23" if preview else "17", "-pix_fmt", "yuv420p", "-r", str(FPS)]
    if music:  # the song cut to the video, with a short fade so it does not stop mid-note
        cmd += ["-map", "1:a", "-af", f"afade=t=out:st={max(0, seconds - 1):.2f}:d=1", "-c:a", "aac", "-b:a", "192k"]
    cmd += ["-t", f"{seconds:.3f}", "-movflags", "+faststart", str(out)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    frame = np.zeros((oh, ow, 3), np.uint8)  # black, the window is drawn into it
    try:
        for f, (i, scale) in enumerate(frames, 1):
            frame[wy:wy + int(round(WIN_H * k)), :] = draw_frame(photos, cards, i, scale, k)
            proc.stdin.write(frame.tobytes())
            if f % 30 == 0 or f == len(frames):
                progress(f"  frame {f}/{len(frames)}")
    finally:
        proc.stdin.close()
    if proc.wait() != 0:
        sys.exit("ffmpeg could not make the video")
    return seconds


# ---------- command line ----------

def photos_from_db(ids=None, client=None, label=None, count=3):
    import psycopg2  # noqa: PLC0415
    from scan_exif import load_config  # noqa: PLC0415

    with psycopg2.connect(**load_config()) as conn, conn.cursor() as cur:
        if ids:
            cur.execute("SELECT id, path, preview_path FROM photos WHERE id = ANY(%s)", (ids,))
            found = {r[0]: r for r in cur.fetchall()}
            return [found[i] for i in ids if i in found]
        cur.execute("""SELECT p.id, p.path, p.preview_path FROM photos p JOIN events e ON e.id = p.event_id
                       WHERE p.client_id = %s AND e.label = %s ORDER BY p.taken_at NULLS LAST, p.id LIMIT %s""",
                    (client, label, count))
        return cur.fetchall()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--photos", help="photo ids, in order, e.g. 3901,3905,3910")
    ap.add_argument("--files", nargs="+", help="picture files, in order (instead of --photos)")
    ap.add_argument("--client", type=int)
    ap.add_argument("--label")
    ap.add_argument("--count", type=int, default=3)
    ap.add_argument("--layout", help="JSON file from zoom_layout.py / the web app: [{id, crop, card}, ...] in order")
    ap.add_argument("--speed", type=float, default=1.0, help="2 = twice as fast (the last photo always holds 2 s)")
    ap.add_argument("--music", help="optional audio file")
    ap.add_argument("--preview", action="store_true", help="low resolution (270x480), fast")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    from zoom_layout import card_spot, layout as make_layout  # noqa: PLC0415

    given = json.loads(Path(args.layout).read_text(encoding="utf-8")) if args.layout else None
    if args.files:
        items = [(None, f, None) for f in args.files]
    elif given:
        items = photos_from_db(ids=[int(e["id"]) for e in given])
    elif args.photos:
        items = photos_from_db(ids=[int(x) for x in args.photos.split(",")])
    elif args.client and args.label:
        items = photos_from_db(client=args.client, label=args.label, count=args.count)
    else:
        sys.exit("Give --photos, --files, --layout, or --client and --label")
    if len(items) < 2:
        sys.exit("Give at least 2 photos")
    # crops and cards: what the layout gives, the rest worked out (faces kept whole)
    plan = (make_layout(given or [{"id": pid} for pid, _, _ in items]) if not args.files
            else [{"crop": None, "card": None} for _ in items])

    t0 = time.time()
    pictures, cards = [], []
    for n, (pid, path, preview) in enumerate(items):
        if not Path(path).is_file():
            print(f"  warning: the original of {Path(path).name} is missing, its small preview is used")
        print(f"  photo {n + 1}/{len(items)}: {Path(path).name}")
        pictures.append(crop_43(load_picture(path, preview), plan[n]["crop"]))
    for n in range(len(pictures) - 1):
        spot = plan[n]["card"]
        cards.append(tuple(spot) if spot else tuple(card_spot(pictures[n])))
        print(f"  card of photo {n + 2} inside photo {n + 1} at ({cards[-1][0]:.0f}, {cards[-1][1]:.0f})")
    seconds = render(pictures, cards, args.out, preview=args.preview, speed=args.speed, music=args.music)
    print(f"Made {seconds:.1f} s of video in {time.time() - t0:.1f} s")
    print(f"REEL\t{Path(args.out).resolve()}")


if __name__ == "__main__":
    main()
