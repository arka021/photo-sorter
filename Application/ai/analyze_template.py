"""
Read the "style" of a demo reel, so a new reel can be made the same way with other photos.

    python analyze_template.py <demo video> <template folder>
    python analyze_template.py --frames <demo video> <template folder>   (only the pictures)

Writes into the template folder:
    template.json  - length, the time of every cut, and so the length of every shot
    audio.m4a      - the demo's sound (only played in the app's preview, never put in a reel)
    thumb.jpg      - a picture from the demo
    frames/NN.jpg  - one picture from the middle of every shot, so the pictures of one demo
                     can be used in a reel made in the style of another

Cuts are found with ffmpeg's scene detection: a frame that looks very different from the
one before starts a new shot. Cuts closer than MIN_SHOT are merged. A demo with no clear
cuts (one long shot, or soft fades only) is split into even shots of EVEN_SHOT seconds.
"""

import json
import re
import subprocess
import sys
from pathlib import Path

import imageio_ffmpeg

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
SCENE = 0.30        # how different a frame must be to count as a cut (0..1)
MIN_SHOT = 0.35     # seconds: shorter shots are merged into the next one
EVEN_SHOT = 2.5     # seconds per shot when the demo has no clear cuts
MAX_SHOTS = 60
MAX_LENGTH = 90.0   # seconds of the demo that are used


def run(args):
    return subprocess.run([FFMPEG, "-hide_banner", *args], capture_output=True, text=True,
                          encoding="utf-8", errors="replace")


def extract_frames(video, out, shots):
    """One full-size picture from the middle of every shot: frames/01.jpg, 02.jpg, ..."""
    frames = out / "frames"
    frames.mkdir(exist_ok=True)
    t = 0.0
    for i, d in enumerate(shots, 1):
        mid = t + d / 2
        t += d
        dest = frames / f"{i:02d}.jpg"
        if dest.exists():
            continue
        run(["-y", "-ss", f"{mid:.3f}", "-i", str(video), "-frames:v", "1", "-q:v", "2",
             "-vf", "scale='min(1080,iw)':-2", str(dest)])
    print(f"FRAMES\t{len(list(frames.glob('*.jpg')))}")


def main():
    if len(sys.argv) == 4 and sys.argv[1] == "--frames":
        video, out = Path(sys.argv[2]), Path(sys.argv[3])
        data = json.loads((out / "template.json").read_text(encoding="utf-8"))
        extract_frames(video, out, data["shots"])
        return
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    video, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)

    info = run(["-i", str(video)]).stderr
    m = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", info)
    if not m:
        sys.exit("This file is not a video ffmpeg can read")
    length = min(MAX_LENGTH, int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]))
    if length < 3:
        sys.exit("The demo is too short (less than 3 seconds)")
    has_audio = bool(re.search(r"Stream #\S+.*Audio:", info))
    size = re.search(r"Stream #\S+.*Video:.*?(\d{2,5})x(\d{2,5})", info)
    width, height = (int(size[1]), int(size[2])) if size else (None, None)
    print(f"Demo: {length:.1f} s, {width}x{height}, sound: {'yes' if has_audio else 'no'}")

    # cuts: scene detection on a small copy (fast)
    print("Finding the cuts")
    det = run(["-t", f"{length:.2f}", "-i", str(video), "-an",
               "-vf", f"scale=320:-2,select='gt(scene,{SCENE})',showinfo", "-f", "null", "-"]).stderr
    raw = sorted(float(t) for t in re.findall(r"pts_time:(\d+(?:\.\d+)?)", det))
    cuts = []
    for t in raw:
        if t < MIN_SHOT or t > length - MIN_SHOT:
            continue
        if cuts and t - cuts[-1] < MIN_SHOT:
            continue
        cuts.append(round(t, 3))
    if not cuts:
        n = max(1, round(length / EVEN_SHOT))
        cuts = [round(length * i / n, 3) for i in range(1, n)]
        print(f"No clear cuts: {n} even shots")
    cuts = cuts[:MAX_SHOTS - 1]
    bounds = [0.0, *cuts, round(length, 3)]
    shots = [round(b - a, 3) for a, b in zip(bounds, bounds[1:])]
    print(f"{len(shots)} shots: " + ", ".join(f"{s:.2f}" for s in shots))

    # the demo's sound, for the preview only
    if has_audio:
        a = run(["-y", "-t", f"{length:.2f}", "-i", str(video), "-vn", "-c:a", "aac", "-b:a", "160k",
                 str(out / "audio.m4a")])
        if a.returncode != 0:
            has_audio = False
    run(["-y", "-ss", f"{min(1.0, length / 2):.2f}", "-i", str(video), "-frames:v", "1",
         "-vf", "scale=360:-2", str(out / "thumb.jpg")])

    data = {
        "length": round(length, 3),
        "cuts": cuts,
        "shots": shots,
        "audio": has_audio,
        "width": width,
        "height": height,
    }
    (out / "template.json").write_text(json.dumps(data, indent=2), encoding="utf-8")
    extract_frames(video, out, shots)
    print("TEMPLATE\t" + json.dumps(data))


if __name__ == "__main__":
    main()
