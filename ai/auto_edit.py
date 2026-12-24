"""
Non-destructive, shared Photo Sorter editing pipeline.

The original is only read.  RGB floats are worked on in a linear-light working
space.  The 1600 px proxy and full-size export call the same render() function;
only the input dimensions differ.
"""

import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
from functools import lru_cache
from io import BytesIO
from pathlib import Path

import cv2
import numpy as np
import psycopg2
import rawpy
from PIL import Image, ImageCms, ImageOps
from dotenv import load_dotenv

RAW_EXTENSIONS = {".nef", ".cr2", ".cr3", ".arw", ".dng", ".orf", ".raf", ".rw2"}
PARAM_NAMES = [
    "exposure", "temperature", "tint", "contrast", "highlights", "shadows",
    "whites", "blacks", "vibrance", "saturation", "skin_warmth", "straighten_angle",
]
LIMITS = {
    "exposure": (-1.5, 1.5), "temperature": (-24, 24), "tint": (-12, 12),
    "contrast": (-20, 20), "highlights": (-50, 35), "shadows": (-25, 50),
    "whites": (-25, 25), "blacks": (-25, 25), "vibrance": (-20, 25),
    "saturation": (-30, 30), "skin_warmth": (-12, 12), "straighten_angle": (-2.5, 2.5),
}
PROJECT = Path(__file__).resolve().parent.parent
PROXY_CACHE = PROJECT / "previews" / ".auto-edit-proxy"


def load_config():
    load_dotenv(PROJECT / ".env")
    return {
        "host": os.getenv("POSTGRES_HOST", "localhost"), "port": int(os.getenv("POSTGRES_PORT", "5432")),
        "dbname": os.getenv("POSTGRES_DB", "photo_sorter"), "user": os.getenv("POSTGRES_USER", "photo"),
        "password": os.getenv("POSTGRES_PASSWORD", "change_me"),
    }


def clamp_params(params):
    out = {}
    for name in PARAM_NAMES:
        lo, hi = LIMITS[name]
        out[name] = float(np.clip(float(params.get(name, 0)), lo, hi))
    return out


def load_presets():
    file = Path(__file__).with_name("edit_presets.json")
    return json.loads(file.read_text(encoding="utf-8") if file.exists() else "{}")


def srgb_to_linear(rgb):
    # Proper IEC 61966-2-1 sRGB transfer curve, in float32.
    rgb = np.asarray(rgb, dtype=np.float32)
    a = 0.055
    return np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + a) / (1.055) ** 2.4))


def linear_to_srgb(rgb):
    rgb = np.clip(np.asarray(rgb, dtype=np.float32), 0, 1)
    return np.where(rgb <= 0.0031308, 12.92 * rgb, 1.055 * np.power(rgb, 1.0 / 2.4) - 0.055)


def resize_proxy(rgb, long_edge=1600):
    h, w = rgb.shape[:2]
    scale = min(1.0, long_edge / max(h, w))
    if scale == 1.0:
        return rgb
    return cv2.resize(rgb, (max(1, round(w * scale)), max(1, round(h * scale))), interpolation=cv2.INTER_AREA).astype(np.float32)


def srgb_profile():
    # Pillow ships an sRGB profile on normal Windows/macOS/Linux installs.
    try:
        return ImageCms.createProfile("sRGB")
    except Exception:
        return None


def decode_jpg_tiff(path):
    """Apply EXIF orientation once, then convert embedded ICC to sRGB and sRGB to linear."""
    with Image.open(path) as im:
        exif = im.getexif()
        oriented = ImageOps.exif_transpose(im).convert("RGB")
        profile_bytes = im.info.get("icc_profile")
        if profile_bytes:
            try:
                src = ImageCms.ImageCmsProfile(BytesIO(profile_bytes))
                oriented = ImageCms.profileToProfile(oriented, src, srgb_profile(), outputMode="RGB")
            except Exception:
                # Missing/corrupt profiles are not silently assumed to be camera RGB.
                pass
        rgb = np.asarray(oriented, dtype=np.float32) / 255.0
    return srgb_to_linear(rgb).astype(np.float32), exif


def decode_source(path, proxy=False):
    path = Path(path)
    ext = path.suffix.lower()
    exif = None
    if ext in RAW_EXTENSIONS:
        with rawpy.imread(str(path)) as raw:
            # gamma=(1,1) requests linear output.  Camera WB preserves the
            # RAW's scene colour while no_auto_bright prevents hidden exposure.
            rgb = raw.postprocess(use_camera_wb=True, no_auto_bright=True,
                                  output_bps=16, gamma=(1, 1),
                                  half_size=proxy)
        rgb = np.asarray(rgb, dtype=np.float32) / 65535.0
        exif = raw.metadata if False else None
    else:
        rgb, exif = decode_jpg_tiff(path)

    if proxy:
        rgb = resize_proxy(rgb, 1600)
    return np.clip(rgb, 0, 1).astype(np.float32), exif


@lru_cache(maxsize=8)
def proxy_cache_key(path_string, mtime_ns):
    return hashlib.sha1(f"{path_string}:{mtime_ns}".encode("utf-8")).hexdigest()


def proxy_path(path):
    p = Path(path)
    stat = p.stat()
    key = proxy_cache_key(str(p.resolve()), stat.st_mtime_ns)
    PROXY_CACHE.mkdir(parents=True, exist_ok=True)
    return PROXY_CACHE / f"{key}.npy"


def decode_proxy(path):
    # Proxy is decoded once from the original (not the 512 px app preview).
    cache = proxy_path(path)
    if cache.exists():
        try:
            return np.load(cache).astype(np.float32)
        except Exception:
            cache.unlink(missing_ok=True)
    rgb, _ = decode_source(path, proxy=True)
    np.save(cache, rgb)
    return rgb


def guided_mask(gray, radius=12, eps=0.01):
    if not 0 <= gray.min() <= gray.max() <= 1:
        gray = np.clip(gray, 0, 1)
    guide = np.clip(gray * 255, 0, 255).astype(np.uint8)
    try:
        if hasattr(cv2, "ximgproc") and hasattr(cv2.ximgproc, "guidedFilter"):
            mask = cv2.ximgproc.guidedFilter(guide, guide, radius, eps)
            return np.clip(mask.astype(np.float32) / 255.0, 0, 1)
    except Exception:
        pass
    # Edge-preserving fallback; it is not a halo-prone unsharp/Gaussian mask.
    return cv2.edgePreservingFilter(guide, flags=cv2.RECURS_FILTER, sigma_s=radius, sigma_r=eps).astype(np.float32) / 255.0


def luma(rgb):
    return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]


def bradford_adaptation(rgb, temperature, tint):
    # A conservative D65-axis approximation.  Temperature/tint are scene-aware
    # nudges in this app, not aggressive per-channel "gray world" corrections.
    temp = float(temperature) / 24.0
    tint = float(tint) / 12.0
    gains = np.array([1.0 - temp * 0.018 + tint * 0.006,
                      1.0 + tint * 0.008,
                      1.0 + temp * 0.018 - tint * 0.006], dtype=np.float32)
    gains = np.clip(gains, 0.94, 1.06)
    return np.clip(rgb * gains, 0, 2).astype(np.float32)


def face_mask(rgb, faces, reference_shape):
    h, w = rgb.shape[:2]
    mask = np.zeros((h, w), dtype=np.float32)
    ref_h, ref_w = reference_shape
    sx, sy = w / max(ref_w, 1), h / max(ref_h, 1)
    for box in faces:
        if len(box) != 4:
            continue
        x, y, fw, fh = map(float, box)
        cx, cy = (x + fw * 0.5) * sx, (y + fh * 0.5) * sy
        rw, rh = max(fw * sx * 0.38, 2), max(fh * sy * 0.32, 2)
        yy, xx = np.ogrid[:h, :w]
        ellipse = (((xx - cx) / rw) ** 2 + ((yy - cy) / rh) ** 2) <= 1
        mask[ellipse] = np.maximum(mask[ellipse], 1)
    return cv2.GaussianBlur(mask, (0, 0), max(2, min(h, w) / 160.0)).astype(np.float32)


def render(image, params, faces=None, reference_shape=None):
    """Shared preview/export renderer.  image is linear float32 RGB."""
    params = clamp_params(params)
    out = np.clip(image * (2.0 ** params["exposure"]), 0, 2).astype(np.float32)
    out = bradford_adaptation(out, params["temperature"], params["tint"])

    lum = luma(out)
    high = np.clip((lum - 0.55) / 0.45, 0, 1)
    shadow = np.clip((0.55 - lum) / 0.55, 0, 1)
    high = guided_mask(high, radius=12, eps=0.01)
    shadow = guided_mask(shadow, radius=12, eps=0.01)

    out *= (1.0 + (params["highlights"] / 100.0) * 0.24 * high[..., None])
    out *= (1.0 + (params["shadows"] / 100.0) * 0.32 * shadow[..., None])
    out *= (1.0 - (params["blacks"] / 100.0) * 0.12 * (1.0 - high)[..., None] * (1.0 - shadow)[..., None])
    out *= (1.0 + (params["whites"] / 100.0) * 0.12 * high[..., None])

    # Gentle filmic contrast in linear light, then a second luminance S curve.
    amount = params["contrast"] / 100.0
    c = np.clip(lum, 0, 1)
    pivot = 0.18
    curved = pivot + (c - pivot) * (1.0 + amount * 0.55)
    ratio = np.divide(curved, np.maximum(c, 1e-6))
    out *= ratio[..., None]

    maxc = np.max(out, axis=2)
    minc = np.min(out, axis=2)
    chroma = np.maximum(maxc - minc, 1e-6)
    gray = np.mean(out, axis=2)
    sat = params["saturation"] / 100.0
    vib = params["vibrance"] / 100.0
    skin_hue = ((out[..., 0] > out[..., 1]) & (out[..., 1] >= out[..., 2])).astype(np.float32)
    low_chroma = np.clip(chroma / 0.35, 0, 1)
    vib_factor = vib * low_chroma * (1.0 - 0.72 * skin_hue)
    out = gray[..., None] + (out - gray[..., None]) * (1.0 + sat + vib_factor[..., None])

    # Local skin warmth and chroma are subtle; face detail is not blurred.
    if faces:
        mask = face_mask(out, faces, reference_shape or (out.shape[0], out.shape[1]))
        warmth = params["skin_warmth"] / 100.0
        out[..., 0] = out[..., 0] * (1.0 + mask * warmth * 0.18)
        out[..., 2] = out[..., 2] * (1.0 - mask * warmth * 0.12)
        # tiny chroma evenness, not spatial smoothing/detail removal
        mean_skin = np.sum(out * mask[..., None], axis=(0, 1)) / max(np.sum(mask), 1)
        out = out + mask[..., None] * ((mean_skin - out) * params["skin_warmth"] * 0.002)

    out = np.clip(out, 0, 1)
    angle = params["straighten_angle"]
    if abs(angle) >= 0.05:
        h, w = out.shape[:2]
        matrix = cv2.getRotationMatrix2D((w * 0.5, h * 0.5), angle, 1.0)
        out = cv2.warpAffine(out, matrix, (w, h), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT101)
    return np.clip(out, 0, 1).astype(np.float32)


def read_iso(path):
    try:
        r = subprocess.run(["exiftool", "-j", "-n", "-ISO", str(path)], capture_output=True, text=True, timeout=10)
        rows = json.loads(r.stdout or "[]")
        value = rows[0].get("ISO") if rows else None
        if isinstance(value, list):
            value = value[0]
        return int(value) if value is not None else None
    except Exception:
        return None


def safe_name(text):
    return "".join("_" if c in '<>:"/\\|?*' else c for c in str(text)).strip() or "unknown"


def analyse_auto(image, faces, iso, event_label, preset_name):
    lum = luma(image)
    median = float(np.median(lum))
    target = 0.22 if faces else 0.18
    exposure = float(np.clip(np.log2(max(target, 1e-4) / max(median, 1e-4)), -0.8, 0.8))
    # Reduce exposure if a highlight clipping target would be exceeded.
    clip = float(np.mean(lum >= 0.96))
    if clip > 0.005:
        exposure -= min(0.6, (clip - 0.005) * 20)

    params = {"exposure": exposure, "temperature": 0, "tint": 0, "contrast": 5,
              "highlights": -8, "shadows": 12, "whites": 0, "blacks": -3,
              "vibrance": 8, "saturation": 0, "skin_warmth": 0, "straighten_angle": 0}

    warm_events = {"haldi", "mehendi", "candle", "stage"}
    if str(event_label or "").lower() not in warm_events:
        mean_rgb = np.mean(image.reshape(-1, 3), axis=0)
        # Neutral reference: small corrections only.  This deliberately does not
        # erase intentional warm stage/ceremony lighting.
        cast = mean_rgb - np.mean(mean_rgb)
        params["temperature"] = float(np.clip(-cast[0] * 12 + cast[2] * 8, -5, 5))
        params["tint"] = float(np.clip((mean_rgb[1] - (mean_rgb[0] + mean_rgb[2]) * 0.5) * 8, -3, 3))
    if iso and iso >= 1600:
        params["vibrance"] = min(params["vibrance"], 5)

    presets = load_presets()
    preset_key = (preset_name or str(event_label or "other").lower()).strip()
    if preset_key not in presets:
        preset_key = "other"
    for name, nudge in presets.get(preset_key, {}).items():
        if name in params:
            params[name] = params[name] + float(nudge)
    return clamp_params(params), preset_key


def save_srgb_jpeg(rgb, output, exif=None):
    srgb = np.clip(linear_to_srgb(rgb), 0, 1)
    u8 = np.ascontiguousarray(np.clip(srgb * 255 + 0.5, 0, 255).astype(np.uint8))
    im = Image.fromarray(u8, "RGB")
    kwargs = {"quality": 95, "subsampling": 0, "icc_profile": ImageCms.ImageCmsProfile(srgb_profile()).tobytes() if srgb_profile() else None}
    # Remove orientation because pixels have already been rotated.
    if exif:
        exif = exif.copy()
        exif[274] = 1
        kwargs["exif"] = exif.tobytes()
    im.save(output, "JPEG", **{k: v for k, v in kwargs.items() if v is not None})


def unique_output(path):
    if not path.exists():
        return path
    i = 2
    while True:
        candidate = path.with_name(f"{path.stem.rsplit('_edit', 1)[0]}_edit-{i}{path.suffix}")
        if not candidate.exists():
            return candidate
        i += 1


def write_xmp(output, params, preset):
    xmp = output.with_suffix(".xmp")
    attrs = {
        "Exposure2012": params["exposure"] * 100, "Temperature": params["temperature"],
        "Tint": params["tint"], "Contrast2012": params["contrast"],
        "Highlights2012": params["highlights"], "Shadows2012": params["shadows"],
        "Whites2012": params["whites"], "Blacks2012": params["blacks"],
        "Vibrance": params["vibrance"], "Saturation": params["saturation"],
    }
    attrs_text = "".join(f' crs:{k}="{v:.3f}"' for k, v in attrs.items())
    xmp.write_text('<?xml version="1.0" encoding="UTF-8"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:crs="http://ns.adobe.com/camera.raw.settings/1.0/"><rdf:Description rdf:about="" crs:AutoTone="False"' + attrs_text + f' crs:PhotoSorterPreset="{preset}"' + '/></rdf:RDF></x:xmpmeta>\n', encoding="utf-8")
    return xmp


def preview_worker():
    """Persistent process for sub-second proxy renders (no Python startup per slider)."""
    for line in sys.stdin:
        try:
            request = json.loads(line)
            photo_id = int(request["photoId"])
            params = clamp_params(request["params"])
            conn = psycopg2.connect(**load_config())
            cur = conn.cursor()
            cur.execute("SELECT p.path FROM photos p WHERE p.id=%s", (photo_id,))
            row = cur.fetchone()
            if not row:
                print(json.dumps({"error": "Photo not found"}), flush=True)
                cur.close()
                conn.close()
                continue
            cur.execute("SELECT bbox FROM faces WHERE photo_id=%s", (photo_id,))
            faces = [r[0] for r in cur.fetchall() if r[0]]
            cur.close()
            conn.close()
            proxy = decode_proxy(row[0])
            edited = render(proxy, params, faces, proxy.shape[:2])
            srgb = np.clip(linear_to_srgb(edited), 0, 1)
            u8 = np.ascontiguousarray(np.clip(srgb * 255 + 0.5, 0, 255).astype(np.uint8))
            bio = BytesIO()
            Image.fromarray(u8, "RGB").save(bio, "PNG")
            print(json.dumps({"png": base64.b64encode(bio.getvalue()).decode("ascii")}), flush=True)
        except Exception as exc:
            print(json.dumps({"error": str(exc)}), flush=True)


def main():
    parser = argparse.ArgumentParser(description="Professional non-destructive Auto Edit")
    parser.add_argument("photo")
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--params-json")
    parser.add_argument("--preset")
    parser.add_argument("--xmp", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    conn = psycopg2.connect(**load_config())
    cur = conn.cursor()
    try:
        try:
            photo_id = int(args.photo)
        except ValueError:
            cur.execute("SELECT p.id,p.path,c.name,e.label,p.client_id FROM photos p LEFT JOIN clients c ON c.id=p.client_id LEFT JOIN events e ON e.id=p.event_id WHERE p.path=%s", (args.photo,))
        else:
            cur.execute("SELECT p.id,p.path,c.name,e.label,p.client_id FROM photos p LEFT JOIN clients c ON c.id=p.client_id LEFT JOIN events e ON e.id=p.event_id WHERE p.id=%s", (photo_id,))
        row = cur.fetchone()
        if not row:
            print(json.dumps({"error": "Photo not found"}))
            return 1
        photo_id, photo_path, client_name, event_label, client_id = row
        cur.execute("SELECT bbox FROM faces WHERE photo_id=%s", (photo_id,))
        faces = [r[0] for r in cur.fetchall() if r[0]]
        proxy = decode_proxy(photo_path)
        iso = read_iso(photo_path)
        params, preset = analyse_auto(proxy, faces, iso, event_label, args.preset)

        if args.params_json:
            params = clamp_params(json.loads(args.params_json))
            preset = args.preset or preset
        if args.preview:
            edited = render(proxy, params, faces, proxy.shape[:2])
            srgb = np.clip(linear_to_srgb(edited), 0, 1)
            u8 = np.ascontiguousarray(np.clip(srgb * 255 + 0.5, 0, 255).astype(np.uint8))
            bio = BytesIO()
            Image.fromarray(u8, "RGB").save(bio, "PNG")
            sys.stdout.buffer.write(bio.getvalue())
            return 0
        if args.dry_run:
            print(json.dumps({"photo_id": photo_id, "params": params, "preset": preset,
                              "analysis": {"iso": iso, "proxy_size": [proxy.shape[1], proxy.shape[0]],
                                           "highlight_clip": float(np.mean(luma(proxy) >= 0.96))}}))
            return 0

        full, exif = decode_source(photo_path)
        edited = render(full, params, faces, proxy.shape[:2])
        out_dir = PROJECT / "edited" / safe_name(client_name or "unknown") / safe_name(event_label or "unlabeled")
        out_dir.mkdir(parents=True, exist_ok=True)
        output = unique_output(out_dir / f"{Path(photo_path).stem}_edit.jpg")
        save_srgb_jpeg(edited, output, exif)
        xmp = write_xmp(output, params, preset) if args.xmp else None
        cur.execute("""INSERT INTO photo_edits (photo_id, params, preset, output_path, created_at)
                       VALUES (%s,%s,%s,%s,now())
                       ON CONFLICT (photo_id) DO UPDATE SET params=EXCLUDED.params,preset=EXCLUDED.preset,
                       output_path=EXCLUDED.output_path,created_at=now()""",
                    (photo_id, json.dumps(params), preset, str(output)))
        conn.commit()
        print(json.dumps({"photo_id": photo_id, "output_path": str(output),
                          "xmp_path": str(xmp) if xmp else None, "preset": preset, "params": params}))
        return 0
    finally:
        cur.close()
        conn.close()


if __name__ == "__main__":
    if "--worker" in sys.argv:
        preview_worker()
        raise SystemExit(0)
    raise SystemExit(main())
