"""
Make a short vertical video (a "reel", 1080x1920) from one folder of a client's photos,
with a song or silent (to add a song later in Instagram / Facebook).

  - Photos: the client's photos with one label (a sorted folder such as "haldi") or of one person.
    Up to MAX_PHOTOS are picked, spread evenly over the time they were taken.
  - Each photo is fitted on a blurred copy of itself (so landscape photos fill the screen)
    and crossfades into the next one. No zoom or movement unless an effect is chosen:
    --effect zoom-in | zoom-out | zoom-in-out | pan-left | pan-right | pan-up | pan-down,
    with --effect-strength (0.05-0.40), --effect-start and --effect-duration (seconds of the
    reel). Outside that time the reel looks as it is. The editor's preview uses the same
    formula (web/client/src/components/ReelEditor.jsx, effectView), so both look the same.
  - The song (an audio file the web app downloaded, e.g. from Jamendo) starts at --start
    seconds and fades out at the end. With --no-music the video gets a silent sound track.

ffmpeg comes from the imageio-ffmpeg package (pip install imageio-ffmpeg), so nothing else
needs to be installed.

Usage (from the ai folder, venv active):
    python make_reel.py --client 3 --label haldi --song-file C:/temp/song.mp3 [--start 42] [--seconds 30]
    python make_reel.py --client 3 --person 7 --no-music
    python make_reel.py --client 3 --label haldi --no-music --template ../templates/<id>
    python make_reel.py --items list.json --name "My reels" --no-music --template ../templates/<id>
        (no client: every picture comes from --items, e.g. pictures of demo reels or uploads)

With --template (a folder made by analyze_template.py from a demo reel) the reel copies the
demo's rhythm: as many photos as the demo has shots, each shown exactly as long as that shot,
with hard cuts at the same moments, and the demo's length.

Prints progress as "step i/n" and at the end:  REEL<tab><path of the mp4>
"""

import argparse
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import imageio_ffmpeg
import psycopg2
from PIL import Image, ImageFilter, ImageOps

from analyze_photos import ORIENTATION, RAW_EXTENSIONS
from exif_tool import exiftool
from scan_exif import load_config

ROOT = Path(__file__).resolve().parent.parent
REELS_DIR = ROOT / "reels"

W, H = 1080, 1920
FPS = 30
MAX_PHOTOS = 12
MIN_SHOW = 2.2          # seconds each photo is on screen, at least
FADE = 0.5              # crossfade between photos, seconds
EFFECTS = ("zoom-in", "zoom-out", "zoom-in-out", "pan-left", "pan-right", "pan-up", "pan-down")
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()


def safe_name(text):
    out = "".join("_" if c in '<>:"/\\|?*' else c for c in str(text)).strip()
    return out or "reel"


def pick_photos(cur, client_id, label, person, count):
    if person is not None:
        cur.execute(
            """SELECT DISTINCT p.id, p.path, p.preview_path, p.taken_at FROM photos p
               JOIN faces f ON f.photo_id = p.id
               WHERE p.client_id = %s AND f.person_cluster = %s""",
            (client_id, person),
        )
    else:
        cur.execute(
            """SELECT p.id, p.path, p.preview_path, p.taken_at FROM photos p
               JOIN events e ON e.id = p.event_id
               WHERE p.client_id = %s AND e.label = %s""",
            (client_id, label),
        )
    rows = sorted(cur.fetchall(), key=lambda r: (r[3] is None, r[3] or 0, r[0]))
    if len(rows) <= count:
        return rows
    step = len(rows) / count
    return [rows[int(i * step)] for i in range(count)]


def raw_jpeg(path):
    """The JPEG inside a RAW file, upright: the full-size one if the camera stored it."""
    for tag in ("-JpgFromRaw", "-PreviewImage"):
        data = exiftool.run("-b", tag, path)
        if data:
            break
    else:
        return None
    img = Image.open(io.BytesIO(data))
    img.draft("RGB", (W * 2, H * 2))
    img.load()
    if img.getexif().get(0x0112, 1) == 1:  # rotation is stored in the RAW file, not the JPEG
        value = exiftool.text("-n", "-s3", "-Orientation", path)
        if value.isdigit() and int(value) in ORIENTATION:
            return img.transpose(ORIENTATION[int(value)])
    return img


def open_photo(path, preview):
    """The original (JPG, PNG, or the JPEG inside a RAW file); the small preview as a last resort."""
    try:
        if Path(path).suffix.lower() in RAW_EXTENSIONS:
            img = raw_jpeg(path)
        else:
            img = Image.open(path)
            img.draft("RGB", (W * 2, H * 2))  # JPEG: decode at a smaller size, much faster
        if img is not None:
            return ImageOps.exif_transpose(img).convert("RGB")
    except Exception as e:  # noqa: BLE001
        print(f"  could not read {path} ({e}), using its preview")
    try:
        return ImageOps.exif_transpose(Image.open(preview)).convert("RGB") if preview else None
    except Exception:  # noqa: BLE001
        return None


def make_frame(img, room=0.0):
    """1080x1920 picture: the photo fitted in the middle over a blurred, darkened fill.
    room > 0 (an effect is on): made that much bigger, so zooming in stays sharp."""
    bw, bh = int(W * (1 + room)), int(H * (1 + room))
    bg = ImageOps.fit(img, (bw // 4, bh // 4)).filter(ImageFilter.GaussianBlur(12)).resize((bw, bh))
    bg = Image.blend(bg, Image.new("RGB", bg.size, (0, 0, 0)), 0.35)
    scale = min(bw / img.width, bh / img.height)  # fit, scaling small photos up too
    fg = img.resize((max(1, round(img.width * scale)), max(1, round(img.height * scale))), Image.LANCZOS)
    # portrait photos close to 9:16 fill the screen; others sit in the middle
    if abs(fg.width / fg.height - W / H) < 0.12:
        fg = ImageOps.fit(img, (bw, bh), Image.LANCZOS)
    bg.paste(fg, ((bw - fg.width) // 2, (bh - fg.height) // 2))
    return bg


def song_length(path):
    out = subprocess.run([FFMPEG, "-hide_banner", "-i", str(path)], capture_output=True, text=True,
                         encoding="utf-8", errors="replace").stderr
    m = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", out)
    return int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else None


def effect_exprs(effect, start_s):
    """zoompan expressions (z, x, y) for one photo that starts start_s seconds into the reel.
    effect = None: the photo as it is. Else the effect runs from effect["start"] for
    effect["duration"] seconds of the reel (p goes 0 -> 1); outside that time, no effect."""
    if not effect:
        return "1", "0", "0"
    a, length, k = effect["start"], effect["duration"], effect["strength"]
    t = f"({start_s:.4f}+on/{FPS})"                       # this frame's time in the reel
    p = f"clip(({t}-{a:.4f})/{length:.4f},0,1)"
    inside = f"between({t},{a:.4f},{a + length:.4f})"
    kind = effect["kind"]
    zoom = {"zoom-in": f"1+{k}*{p}", "zoom-out": f"1+{k}*(1-{p})",
            "zoom-in-out": f"1+{k}*(1-abs(2*{p}-1))"}.get(kind, f"1+{k}")  # pans: zoomed in, moving
    fx = {"pan-left": f"(1-{p})", "pan-right": p}.get(kind, "0.5")     # where the view is: 0 left, 1 right
    fy = {"pan-up": f"(1-{p})", "pan-down": p}.get(kind, "0.5")
    return (f"if({inside},{zoom},1)",
            f"(iw-iw/zoom)*if({inside},{fx},0.5)",
            f"(ih-ih/zoom)*if({inside},{fy},0.5)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--client", type=int, help="the client whose photos are used (optional with --items)")
    ap.add_argument("--name", default="Without client", help="folder of the reel when there is no client")
    ap.add_argument("--label")
    ap.add_argument("--person", type=int)
    ap.add_argument("--song-file", help="audio file to use")
    ap.add_argument("--song-title", default="", help="for the file name of the reel")
    ap.add_argument("--no-music", action="store_true", help="silent video")
    ap.add_argument("--credit", default="", help="credit the song's license asks for: saved next to the reel as .txt")
    ap.add_argument("--start", type=float, default=0.0, help="where the song starts, seconds")
    ap.add_argument("--seconds", type=float, default=30.0)
    ap.add_argument("--template", help="folder with template.json from analyze_template.py")
    ap.add_argument("--items", help='JSON file: the photos in order, [{"photo": id} or {"file": path}] '
                                     "(chosen in the web app's editor); else they are picked automatically")
    ap.add_argument("--raw-audio", action="store_true",
                    help="use the sound exactly as it is (no fades), e.g. a demo reel's own sound")
    ap.add_argument("--effect", choices=EFFECTS, help="zoom or movement (default: none, photos as they are)")
    ap.add_argument("--effect-strength", type=float, default=0.15, help="how much: 0.05-0.40 (zoom of 5-40 %%)")
    ap.add_argument("--effect-start", type=float, default=0.0, help="when the effect starts, seconds of the reel")
    ap.add_argument("--effect-duration", type=float, help="how long it runs, seconds (default: to the end)")
    args = ap.parse_args()
    if args.client is None and not args.items:
        sys.exit("Give --client, or --items with every picture")
    if args.client is not None and args.label is None and args.person is None and not args.items:
        sys.exit("Give --label or --person")

    song = None
    if not args.no_music:
        if not args.song_file or not Path(args.song_file).is_file():
            sys.exit("Give --song-file (an audio file) or --no-music")
        song = Path(args.song_file)
    song_title = args.song_title or (song.stem if song else "no music")
    seconds = max(5.0, min(90.0, args.seconds))
    shots = None
    if args.template:
        tpl = json.loads((Path(args.template) / "template.json").read_text(encoding="utf-8"))
        shots = [float(x) for x in tpl["shots"]]
        seconds = float(tpl["length"])
        print(f"Style of the demo: {len(shots)} shots in {seconds:.1f} s")

    conn = psycopg2.connect(**load_config())
    try:
        with conn.cursor() as cur:
            if args.client is not None:
                cur.execute("SELECT name FROM clients WHERE id = %s", (args.client,))
                row = cur.fetchone()
                if not row:
                    sys.exit("Client not found")
                client_name = row[0]
            else:
                client_name = args.name
            folder = args.label or "mix"
            if args.person is not None:
                cur.execute("SELECT name FROM people WHERE cluster = %s", (args.person,))
                r = cur.fetchone()
                folder = r[0] if r else f"person_{args.person}"
            # enough photos that each one is on screen at least MIN_SHOW seconds
            count = len(shots) if shots else max(1, min(MAX_PHOTOS, int((seconds - FADE) // (MIN_SHOW - FADE))))
            if args.items:
                photos = []
                for it in json.loads(Path(args.items).read_text(encoding="utf-8")):
                    if "photo" in it:
                        cur.execute("SELECT id, path, preview_path, taken_at FROM photos WHERE id = %s", (int(it["photo"]),))
                        row = cur.fetchone()
                        if row:
                            photos.append(row)
                    elif "file" in it:
                        photos.append((None, it["file"], None, None))
                print(f"{len(photos)} photos chosen in the editor")
            else:
                photos = pick_photos(cur, args.client, args.label, args.person, count)
    finally:
        conn.close()
    if not photos:
        sys.exit("No photos in this folder")
    print(f"{len(photos)} photos from '{folder}' of {client_name}, song: {song_title}")
    effect = None
    if args.effect:
        a = max(0.0, min(seconds - 0.1, args.effect_start))
        length = args.effect_duration if args.effect_duration else seconds - a
        effect = {"kind": args.effect, "strength": round(max(0.05, min(0.40, args.effect_strength)), 3),
                  "start": a, "duration": max(0.1, min(seconds - a, length))}
        print(f"Effect: {effect['kind']} {effect['strength'] * 100:.0f} % from {a:.1f} s for {effect['duration']:.1f} s")
    else:
        print("Effect: none (photos as they are)")

    # where the song starts: keep the whole reel inside the song
    start = max(0.0, args.start)
    if song:
        length = song_length(song)
        if length and start + seconds > length:
            start = max(0.0, length - seconds)

    tmp = Path(tempfile.mkdtemp(prefix="reel-"))
    try:
        frames = []
        for i, (pid, path, preview, _) in enumerate(photos, 1):
            img = open_photo(path, preview)
            if img is None:
                print(f"  could not open {path}, skipped")
                continue
            f = tmp / f"{i:02d}.jpg"
            make_frame(img, effect["strength"] + 0.05 if effect else 0.0).save(f, quality=92)
            frames.append(f)
            print(f"  photo {i}/{len(photos)}")
        if not frames:
            sys.exit("None of the photos could be opened")

        if shots:
            # one input per shot (photos are used again if the folder has fewer than the demo's shots)
            frames = [frames[k % len(frames)] for k in range(len(shots))]
            # frame numbers of the cuts, rounded once, so every cut lands where the demo's does
            bounds = [0.0]
            for d in shots:
                bounds.append(bounds[-1] + d)
            fb = [round(b * FPS) for b in bounds]
            shot_frames = [max(1, b - a) for a, b in zip(fb, fb[1:])]
        n = len(frames)
        show = (seconds + (n - 1) * FADE) / n          # each photo's time on screen, fades included
        frames_each = int(round(show * FPS))
        cmd = [FFMPEG, "-hide_banner", "-y"]
        for f in frames:
            cmd += ["-i", str(f)]
        if song:
            # a song shorter than the reel starts again from the beginning
            cmd += ["-stream_loop", "-1", "-ss", f"{start:.2f}", "-t", f"{seconds:.2f}", "-i", str(song)]
        else:  # silent sound track: some apps expect a video to have one
            cmd += ["-f", "lavfi", "-t", f"{seconds:.2f}", "-i", "anullsrc=r=44100:cl=stereo"]

        parts = []
        for i in range(n):
            d = shot_frames[i] if shots else frames_each
            # when this photo starts in the reel: the same moments as the editor's preview
            start_s = fb[i] / FPS if shots else i * (show - FADE)
            z, x, y = effect_exprs(effect, start_s)
            parts.append(
                f"[{i}:v]zoompan=z='{z}':x='{x}':y='{y}'"
                f":d={d}:s={W}x{H}:fps={FPS},setsar=1,format=yuv420p[v{i}]"
            )
        fade_out = max(0.0, seconds - 1.5)
        if shots:  # the demo's hard cuts
            parts.append("".join(f"[v{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=0,trim=duration={seconds:.3f}[vout]")
        else:
            last = "v0"
            for i in range(1, n):
                offset = i * (show - FADE)
                parts.append(f"[{last}][v{i}]xfade=transition=fade:duration={FADE}:offset={offset:.3f}[x{i}]")
                last = f"x{i}"
            parts.append(f"[{last}]trim=duration={seconds:.2f},fade=t=out:st={seconds - 0.6:.2f}:d=0.6[vout]")
        if song and args.raw_audio:  # e.g. the demo's own sound: same timing, untouched
            parts.append(f"[{n}:a]apad,atrim=duration={seconds:.3f}[aout]")
        elif song:
            parts.append(f"[{n}:a]afade=t=in:d=0.4,afade=t=out:st={fade_out:.2f}:d=1.5[aout]")
        else:
            parts.append(f"[{n}:a]anull[aout]")

        REELS_DIR.mkdir(exist_ok=True)
        out_dir = REELS_DIR / safe_name(client_name)
        out_dir.mkdir(exist_ok=True)
        out = out_dir / f"{safe_name(folder)} - {safe_name(song_title)} - {time.strftime('%Y%m%d-%H%M%S')}.mp4"
        cmd += [
            "-filter_complex", ";".join(parts), "-map", "[vout]", "-map", "[aout]",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", str(FPS),
            "-c:a", "aac", "-b:a", "192k", "-t", f"{seconds:.2f}", "-movflags", "+faststart", str(out),
            "-progress", "pipe:1", "-nostats", "-loglevel", "error",
        ]
        total = int(seconds * FPS)
        print("  making the video")
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                encoding="utf-8", errors="replace")
        for line in proc.stdout:
            if line.startswith("frame="):
                done = int(line.split("=", 1)[1].strip() or 0)
                print(f"  frame {min(done, total)}/{total}")
        err = proc.stderr.read()
        if proc.wait() != 0:
            print(err)
            sys.exit("ffmpeg could not make the video")
        if args.credit:
            out.with_suffix(".txt").write_text(f"Music: {args.credit}\n", encoding="utf-8")
        print(f"REEL\t{out}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        if args.items and Path(args.items).name.startswith("photo-sorter-reel-items-"):
            Path(args.items).unlink(missing_ok=True)  # the temp list the web app wrote


if __name__ == "__main__":
    main()
