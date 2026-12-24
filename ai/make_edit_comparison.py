"""Create a review sheet (original | Auto Edit) for images in a folder."""
import argparse
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import auto_edit


def sheet(folder):
    files = [p for p in sorted(Path(folder).iterdir()) if p.suffix.lower() in auto_edit.RAW_EXTENSIONS or p.suffix.lower() in {".jpg", ".jpeg", ".tif", ".tiff", ".png"}]
    cards = []
    for path in files:
        rgb, _ = auto_edit.decode_source(path, proxy=True)
        params, _ = auto_edit.analyse_auto(rgb, [], auto_edit.read_iso(path), "other", "other")
        edited = auto_edit.render(rgb, params)
        original = np.clip(auto_edit.linear_to_srgb(rgb) * 255, 0, 255).astype(np.uint8)
        result = np.clip(auto_edit.linear_to_srgb(edited) * 255, 0, 255).astype(np.uint8)
        original = cv2.resize(original, (600, 400))
        result = cv2.resize(result, (600, 400))
        cards.append(np.hstack([cv2.cvtColor(original, cv2.COLOR_RGB2BGR), cv2.cvtColor(result, cv2.COLOR_RGB2BGR)]))
    if not cards:
        raise SystemExit("No supported images found")
    sheet = cv2.vconcat(cards)
    out = Path(folder) / "auto_edit_comparison.jpg"
    cv2.imwrite(str(out), sheet)
    print(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folder")
    sheet(parser.parse_args().folder)
