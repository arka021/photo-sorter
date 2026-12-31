"""
Search by face: finds the faces in a photo the user gives the web app and returns their
fingerprints, measured exactly like the library's faces (face_engine.py).

The web server (backend/internal/api/facesearch.go) and the guest app (guest_app/faces.py) start this once and keeps it running, so the face models
load only once. Protocol: one JSON request per line on stdin, one JSON answer per line on stdout.
    request:  {"id": 1, "path": "C:/temp/query.jpg"}
          or  {"id": 1, "image": "<base64 of a PNG or JPEG>"}   (the guest app's selfies: never on disk)
    answer:   {"id": 1, "width": 1600, "height": 1067,
               "faces": [{"box": [x, y, w, h], "prob": 0.99, "embedding": [512 numbers]}]}
    or:       {"id": 1, "error": "..."}
"""

import base64
import io
import json
import sys

from PIL import Image

from face_engine import FaceEngine, upright


def main():
    out = sys.stdout
    sys.stdout = sys.stderr  # anything the libraries print must not break the protocol
    engine = FaceEngine()
    out.write(json.dumps({"ready": True}) + "\n")
    out.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            src = io.BytesIO(base64.b64decode(req["image"])) if "image" in req else req["path"]
            img = upright(Image.open(src))
            (w, h), faces = engine.find(img)
            answer = {
                "id": req.get("id"), "width": w, "height": h,
                "faces": [
                    {"box": f["box"], "prob": f["prob"], "embedding": [round(float(v), 6) for v in f["embedding"]]}
                    for f in faces
                ],
            }
        except Exception as e:
            answer = {"id": req.get("id"), "error": f"{type(e).__name__}: {e}"}
        out.write(json.dumps(answer) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
