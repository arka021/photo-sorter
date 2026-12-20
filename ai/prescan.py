"""
Before an import: count what is in a folder, without opening any photo (file names and
sizes only, so it takes seconds even for thousands of files).

- files_total:      every photo file found (JPG, PNG, RAW), subfolders included
- photos_total:     files that will become photos and be processed
- companions_total: RAW files of RAW+JPG pairs: only linked to their JPG, not processed
- bytes_total:      size of the files that will be processed (what the import has to read)
Pairs are found exactly as scan_exif.py finds them (split_pairs), so the counts match.

Usage (from the ai folder, venv active):
    python prescan.py "D:\\Photos\\Riya and Arjun"

Prints a short report, and for the web app one line:
    PRESCAN<TAB>{"files_total": 2652, "photos_total": 1359, ...}
"""

import json
import sys
from collections import Counter
from pathlib import Path

from scan_exif import JPG_EXTENSIONS, RAW_EXTENSIONS, find_photos, split_pairs


def prescan(root: Path) -> dict:
    files = list(find_photos(root))
    photos, companions = split_pairs(files)
    raws_linked = [raw for raws in companions.values() for raw in raws]
    size = {f: f.stat().st_size for f in files}  # one stat per file, nothing is opened

    kinds = Counter(f.suffix.lower() for f in files)
    return {
        "folder": str(root),
        "files_total": len(files),
        "photos_total": len(photos),
        "companions_total": len(raws_linked),
        "pairs": len(companions),
        "raw_alone": sum(p.suffix.lower() in RAW_EXTENSIONS for p in photos),
        "jpg_alone": sum(p.suffix.lower() in JPG_EXTENSIONS for p in photos) - len(companions),
        "bytes_total": sum(size[p] for p in photos),            # what gets read
        "companion_bytes": sum(size[r] for r in raws_linked),   # what is only linked
        "extensions": dict(sorted(kinds.items())),
    }


def gb(n):
    return f"{n / 1e9:.2f} GB"


def main():
    if len(sys.argv) < 2:
        print('Usage: python prescan.py "<photo folder>"')
        sys.exit(1)
    root = Path(sys.argv[1])
    if not root.is_dir():
        print(f"Folder not found: {root}")
        sys.exit(1)

    r = prescan(root)
    print(f"Folder: {root}")
    print(f"  photo files found:      {r['files_total']}  ({', '.join(f'{n} {e}' for e, n in r['extensions'].items())})")
    print(f"  RAW+JPG pairs:          {r['pairs']}")
    print(f"  to process as photos:   {r['photos_total']}  ({gb(r['bytes_total'])} to read)")
    print(f"    of which JPG alone:   {r['jpg_alone']}, RAW alone: {r['raw_alone']}")
    print(f"  RAW companions (linked, not processed): {r['companions_total']}  ({gb(r['companion_bytes'])})")
    print("PRESCAN\t" + json.dumps(r, ensure_ascii=False))


if __name__ == "__main__":
    main()
