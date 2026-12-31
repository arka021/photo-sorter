"""
Take the converted picture models to another PC, so it does not have to convert them itself
(converting ViT-L-14 needs about 5 GB of RAM once: too much for a 4 GB PC).

    python models_pack.py pack                 # -> Data/models/photo-sorter-models-<date>.zip
    python models_pack.py unpack <file.zip>    # on the other PC, into its Data/models/

What is packed: Data/models/clip_onnx/ (the ONNX models for folders and similar photos, with their
settings) and the folder prompt vectors (Data/models/clip/prompts-*.npz, for the same open_clip
version). Not packed: the Intel graphics copy (made again on the other PC in a minute if it has
Intel graphics) and the face models (downloaded by pip with facenet-pytorch).

The zip has a list of every file with its SHA-256; unpack checks each file, only writes files of
these kinds into those two folders, and never overwrites a file that is already the same.
The zip is too big for Git (about 1.5 GB): copy it with a USB stick or a shared drive.
"""

import hashlib
import json
import shutil
import sys
import zipfile
from datetime import date
from pathlib import Path

from paths import MODELS_DIR

PARTS = {  # folder in the zip -> (folder on disk, files to take)
    "clip_onnx": (MODELS_DIR / "clip_onnx", ("*.onnx", "*.json")),
    "clip": (MODELS_DIR / "clip", ("prompts-*.npz",)),
}
LIST = "photo-sorter-models.json"


def sha256(file):
    h = hashlib.sha256()
    with open(file, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def pack():
    files = []
    for part, (folder, patterns) in PARTS.items():
        for pattern in patterns:
            files += [(part, f) for f in sorted(folder.glob(pattern)) if f.is_file() and not f.name.endswith("-int8.onnx")]
    if not any(f.suffix == ".onnx" for _, f in files):
        raise SystemExit("No converted models yet: run 'Sorting into folders' and 'Picking the best photos' once first")
    out = MODELS_DIR / f"photo-sorter-models-{date.today():%Y%m%d}.zip"
    listing = {}
    # stored, not compressed: model weights hardly get smaller, and it is much quicker
    with zipfile.ZipFile(out.with_suffix(".part"), "w", zipfile.ZIP_STORED, allowZip64=True) as z:
        for part, f in files:
            name = f"{part}/{f.name}"
            print(f"  {name} ({f.stat().st_size / 2**20:.0f} MB)", flush=True)
            listing[name] = sha256(f)
            z.write(f, name)
        z.writestr(LIST, json.dumps(listing, indent=1))
    out.with_suffix(".part").replace(out)
    print(f"Packed {len(files)} files: {out} ({out.stat().st_size / 2**30:.2f} GB)")
    return out


def unpack(zip_file):
    zip_file = Path(zip_file)
    with zipfile.ZipFile(zip_file) as z:
        try:
            listing = json.loads(z.read(LIST))
        except KeyError:
            raise SystemExit(f"{zip_file.name} is not a Photo Sorter models file") from None
        wrote = same = 0
        for name, digest in listing.items():
            part, _, file_name = name.partition("/")
            if part not in PARTS or not file_name or "/" in file_name or "\\" in file_name or file_name.startswith("."):
                raise SystemExit(f"Unexpected file in the zip: {name}")
            folder, patterns = PARTS[part]
            if not any(Path(file_name).match(p) for p in patterns):
                raise SystemExit(f"Unexpected file in the zip: {name}")
            target = folder / file_name
            if target.is_file() and sha256(target) == digest:
                same += 1
                continue
            folder.mkdir(parents=True, exist_ok=True)
            part_file = target.with_name(target.name + ".part")
            with z.open(name) as src, open(part_file, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
            if sha256(part_file) != digest:
                part_file.unlink()
                raise SystemExit(f"{name} is damaged (SHA-256 does not match): copy the zip again")
            part_file.replace(target)
            wrote += 1
            print(f"  {name}", flush=True)
    print(f"Models ready in {MODELS_DIR}: {wrote} written, {same} already there")


def main():
    args = sys.argv[1:]
    if args[:1] == ["pack"]:
        pack()
    elif args[:1] == ["unpack"] and len(args) == 2:
        unpack(args[1])
    else:
        print(__doc__)
        sys.exit(2)


if __name__ == "__main__":
    main()
