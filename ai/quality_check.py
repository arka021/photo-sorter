"""
Quality check: measure how sharp each photo is and whether eyes are closed.
Only scores are stored (see db/schema.sql). What counts as "blurry" or "closed" is
decided by the thresholds in the web app, so changing them needs no new scan.
Photos are only read here: nothing is moved, changed or deleted.

- Photos are measured in the same upright 1600 px copy of the original that
  scan_faces.py uses. In the 512 px preview, faces in group photos are too small.
- Main faces: at least MAIN_FACE of the biggest face in the photo. Smaller ones are
  people in the background and are ignored.
- Blur: variance of the Laplacian (OpenCV), LOWER = blurrier. With faces, the sharpest
  main face counts, so a blurred background is fine. Without faces, the whole photo.
- Eyes: MediaPipe Face Landmarker, eyeBlinkLeft / eyeBlinkRight, 0 = open, 1 = closed.

Run it after scan_faces.py, which deletes and re-creates the faces rows.

Usage (from the ai folder, venv active):
    python quality_check.py               # every client
    python quality_check.py --client 3    # one client
"""

import hashlib
import urllib.request
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
import psycopg2
from mediapipe.tasks.python import BaseOptions, vision
from PIL import Image

from face_engine import WORK_SIZE
from scan_exif import client_filter, load_config
from scan_faces import open_upright

SCHEMA = Path(__file__).resolve().parent.parent / "db" / "schema.sql"
MODEL = Path(__file__).resolve().parent / "models" / "face_landmarker.task"
MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)
MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"

MAIN_FACE = 0.4          # a main face is at least this part of the biggest face's size
FACE_SIZE = 128          # faces are shrunk to this before measuring blur, so sizes compare
PHOTO_SIZE = 1024        # same for whole photos
MARGINS = (0.35, 0.8)    # space around the face for the eye check; the second is a retry
EYE_INPUT = 256          # small face crops are enlarged to this for the eye check


def load_eye_model():
    """The Face Landmarker, downloaded once (4 MB). None if that fails: blur still works."""
    try:
        if not MODEL.exists():
            print("Downloading the eye model (first time only)")
            with urllib.request.urlopen(MODEL_URL, timeout=60) as r:
                data = r.read()
            if hashlib.sha256(data).hexdigest() != MODEL_SHA256:
                raise RuntimeError("the downloaded file is not the expected one")
            MODEL.parent.mkdir(exist_ok=True)
            MODEL.write_bytes(data)
        return vision.FaceLandmarker.create_from_options(
            vision.FaceLandmarkerOptions(
                # a buffer, not a path: also works if the folder name is not plain English
                base_options=BaseOptions(model_asset_buffer=MODEL.read_bytes()),
                output_face_blendshapes=True,
                num_faces=3,
            )
        )
    except Exception as e:
        print(f"Eye check skipped, only blur is measured: {e}")
        return None


def sharpness(img: Image.Image, size: int) -> float:
    """Variance of the Laplacian. Big images are shrunk to `size`; small ones are never
    enlarged, because enlarging makes a sharp image look blurry."""
    gray = np.array(img.convert("L"))
    scale = size / max(gray.shape)
    if scale < 1:
        gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def crop(img: Image.Image, box, margin=0.0) -> tuple[Image.Image, int, int]:
    """The face with some space around it, and where that crop starts in the photo."""
    x, y, w, h = box
    left, top = max(0, int(x - w * margin)), max(0, int(y - h * margin))
    right = min(img.width, max(left + 1, int(x + w * (1 + margin))))
    bottom = min(img.height, max(top + 1, int(y + h * (1 + margin))))
    return img.crop((left, top, right, bottom)), left, top


def blink(model, img: Image.Image, box):
    """(left, right) blink scores of the face in `box`, or None if they can't be measured."""
    x, y, w, h = box
    for margin in MARGINS:
        part, left, top = crop(img, box, margin)
        cw, ch = part.size
        if max(cw, ch) < EYE_INPUT:
            k = EYE_INPUT / max(cw, ch)
            part = part.resize((max(1, round(cw * k)), max(1, round(ch * k))), Image.Resampling.LANCZOS)
        found = model.detect(
            mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(np.array(part)))
        )
        for marks, shapes in zip(found.face_landmarks, found.face_blendshapes):
            # the crop can also show a neighbour: only accept the face centred in our box
            cx = left + cw * sum(p.x for p in marks) / len(marks)
            cy = top + ch * sum(p.y for p in marks) / len(marks)
            if abs(cx - (x + w / 2)) < w / 3 and abs(cy - (y + h / 2)) < h / 3:
                score = {s.category_name: float(s.score) for s in shapes}
                return score["eyeBlinkLeft"], score["eyeBlinkRight"]
    return None


def check_photo(model, path, preview_path, faces):
    """faces = [(face_id, bbox in preview pixels)].
    Returns (blur_score, blur_source, [(sharpness, left, right, eye_status, face_id)])."""
    img = open_upright(path, preview_path).convert("RGB")
    img.thumbnail((WORK_SIZE, WORK_SIZE))
    with Image.open(preview_path) as preview:
        sx, sy = img.width / preview.width, img.height / preview.height

    biggest = max((max(b[2], b[3]) for _, b in faces), default=0)
    results, main_sharpness = [], []
    for face_id, b in faces:
        if max(b[2], b[3]) < biggest * MAIN_FACE:
            results.append((None, None, None, "small", face_id))
            continue
        box = (b[0] * sx, b[1] * sy, b[2] * sx, b[3] * sy)
        sharp = sharpness(crop(img, box)[0], FACE_SIZE)
        main_sharpness.append(sharp)
        if model is None:
            results.append((sharp, None, None, None, face_id))
            continue
        eyes = blink(model, img, box)
        left, right = eyes or (None, None)
        results.append((sharp, left, right, "ok" if eyes else "unreadable", face_id))

    if main_sharpness:
        return max(main_sharpness), "face", results
    return sharpness(img, PHOTO_SIZE), "photo", results


def main():
    client_id = client_filter()
    model = load_eye_model()

    conn = psycopg2.connect(**load_config())
    try:
        # add the new columns to an older database (does nothing if they are there)
        with conn, conn.cursor() as cur:
            cur.execute(SCHEMA.read_text(encoding="utf-8"))

        with conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT p.id, p.path, p.preview_path FROM photos p
                WHERE p.preview_path IS NOT NULL AND (%(client)s::int IS NULL OR p.client_id = %(client)s)
                ORDER BY p.id
                """,
                {"client": client_id},
            )
            photos = cur.fetchall()
            cur.execute("SELECT photo_id, id, bbox FROM faces WHERE photo_id = ANY(%s) ORDER BY id",
                        ([p[0] for p in photos],))
            faces = {}
            for photo_id, face_id, bbox in cur.fetchall():
                faces.setdefault(photo_id, []).append((face_id, bbox))
        print(f"Checking sharpness and eyes in {len(photos)} photos")

        measured = unreadable = 0
        for i, (photo_id, path, preview_path) in enumerate(photos, 1):
            try:
                blur, source, results = check_photo(model, path, preview_path, faces.get(photo_id, []))
            except Exception as e:
                print(f"  skipped {path}: {e}")
            else:
                # saved photo by photo: the web app is never blocked, and stopping loses nothing
                with conn, conn.cursor() as cur:
                    cur.execute(
                        "UPDATE photos SET blur_score = %s, blur_source = %s, quality_checked_at = now() "
                        "WHERE id = %s",
                        (blur, source, photo_id),
                    )
                    cur.executemany(
                        "UPDATE faces SET sharpness = %s, blink_left = %s, blink_right = %s, "
                        "eye_status = %s WHERE id = %s",
                        results,
                    )
                measured += sum(r[3] == "ok" for r in results)
                unreadable += sum(r[3] == "unreadable" for r in results)
            if i % 5 == 0 or i == len(photos):
                print(f"  done {i}/{len(photos)} photos")

        print(f"Finished. Eyes measured on {measured} faces, not readable on {unreadable}.")
    finally:
        conn.close()
        if model:
            model.close()


if __name__ == "__main__":
    main()
