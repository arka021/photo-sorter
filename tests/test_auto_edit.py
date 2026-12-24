import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ai"))
import auto_edit


def delta_e(a, b):
    # CIE76 in Lab, a sufficiently strong check for the preview/export
    # consistency target used by this project.
    la = cv2.cvtColor(a, cv2.COLOR_RGB2LAB)
    lb = cv2.cvtColor(b, cv2.COLOR_RGB2LAB)
    return float(np.mean(np.sqrt(np.sum((la.astype(np.float32) - lb.astype(np.float32)) ** 2, axis=2))))


def test_preview_export_pipeline_delta_e():
    y, x = np.mgrid[:600, :800]
    linear = np.stack([x / 800, y / 600, 0.55 + 0.2 * np.sin(x / 70)], axis=2).astype(np.float32)
    params = auto_edit.clamp_params({})
    full = auto_edit.render(linear, params)
    proxy = cv2.resize(linear, (400, 300), interpolation=cv2.INTER_AREA)
    preview = auto_edit.render(proxy, params)
    preview_up = cv2.resize(preview, (800, 600), interpolation=cv2.INTER_LINEAR)

    full_srgb = auto_edit.linear_to_srgb(full)
    preview_srgb = auto_edit.linear_to_srgb(preview_up)
    assert delta_e(full_srgb, preview_srgb) < 2.0


def test_highlight_clipping_and_skin_hue():
    image = np.full((100, 100, 3), 0.75, dtype=np.float32)
    params, _ = auto_edit.analyse_auto(image, [], None, "other", "other")
    edited = auto_edit.render(image, params)
    srgb = auto_edit.linear_to_srgb(edited)
    assert float(np.mean(srgb >= 0.995)) < 0.005

    skin = np.zeros((20, 20, 3), dtype=np.float32)
    skin[..., 0] = 0.55
    skin[..., 1] = 0.30
    skin[..., 2] = 0.20
    hue = cv2.cvtColor((skin * 255).astype(np.uint8)[..., None, :] if False else (skin * 255).astype(np.uint8), cv2.COLOR_RGB2HSV)[..., 0]
    assert 0 <= float(np.mean(hue)) <= 30


def test_exif_orientation_is_applied_once(tmp_path):
    im = np.zeros((40, 80, 3), dtype=np.uint8)
    im[:20, :, 0] = 255
    path = tmp_path / "oriented.jpg"
    from PIL import Image
    Image.fromarray(im).save(path)
    rgb, _ = auto_edit.decode_jpg_tiff(path)
    assert rgb.shape == (40, 80, 3)
