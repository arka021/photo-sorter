"""
Face finding and face fingerprints, shared by scan_faces.py (the library) and
face_worker.py (search by face), so a searched face and a stored face are measured
in exactly the same way.

- Faces are found in an upright copy of the photo, WORK_SIZE px on its longest side
  (a 512 px preview makes faces in group photos too small to recognise).
- Only confident detections are kept (MIN_PROB) and only faces big enough to
  recognise (MIN_FACE px), so flowers, food and patterns are not stored as faces.
- Each face gets a 512-number fingerprint (FaceNet, VGGFace2), scaled to length 1.
  Two fingerprints are compared with a dot product (cosine similarity):
  1.0 = identical, near 0 = unrelated. On real photos, faces of one person scored 0.81+
  against a searched face; look-alike strangers (beard, sunglasses) up to 0.77.
  The web app's search also checks matches against each other (see web/server.js),
  which moves real matches to 0.88+ and strangers to 0.77 or less.
"""

import numpy as np
import torch
from facenet_pytorch import MTCNN, InceptionResnetV1
from PIL import Image, ImageOps

WORK_SIZE = 1600   # longest side of the image faces are found in
MIN_FACE = 28      # smallest face side to keep, in WORK_SIZE pixels (40 missed people at the back of groups)
MIN_PROB = 0.95    # detector confidence needed to keep a face

# similarity bands used by the web app's search (web/server.js has the same numbers)
STRONG_MATCH = 0.82
POSSIBLE_MATCH = 0.70


class FaceEngine:
    def __init__(self):
        torch.set_grad_enabled(False)
        self.detector = MTCNN(
            keep_all=True, min_face_size=MIN_FACE, select_largest=False,
            post_process=True, device="cpu",
        )
        self.embedder = InceptionResnetV1(pretrained="vggface2").eval()

    def find(self, img: Image.Image):
        """img: an upright image. Returns (work_size, faces), faces = list of dicts with
        box [x, y, w, h] in work_size pixels, prob, and embedding (np.float32, length 1)."""
        work = img.convert("RGB")
        work.thumbnail((WORK_SIZE, WORK_SIZE))
        boxes, probs = self.detector.detect(work)
        if boxes is None:
            return work.size, []

        keep = []
        for i, (box, prob) in enumerate(zip(boxes, probs)):
            w, h = box[2] - box[0], box[3] - box[1]
            if prob is not None and prob >= MIN_PROB and min(w, h) >= MIN_FACE:
                keep.append(i)
        if not keep:
            return work.size, []
        boxes, probs = boxes[keep], probs[keep]

        crops = self.detector.extract(work, boxes, None)  # aligned 160x160 crops
        emb = self.embedder(crops).cpu().numpy().astype(np.float32)
        emb /= np.linalg.norm(emb, axis=1, keepdims=True)

        faces = []
        for box, prob, e in zip(boxes, probs, emb):
            x1, y1, x2, y2 = (float(v) for v in box)
            x1, y1 = max(0.0, x1), max(0.0, y1)
            faces.append({"box": [x1, y1, x2 - x1, y2 - y1], "prob": float(prob), "embedding": e})
        return work.size, faces


def upright(img: Image.Image) -> Image.Image:
    """Apply the photo's own rotation tag."""
    return ImageOps.exif_transpose(img)
