"""
The selfie's face fingerprint, measured with the SAME model and settings as the photo library
(ai/face_engine.py: FaceEngine), so a selfie and a library face can be compared.

    from faces import selfie_face, NoFaceError, ManyFacesError, warm_up

- no face found                  -> NoFaceError
- a second face about as big     -> ManyFacesError: we cannot know which one is the guest
- small faces in the background  -> ignored, the largest face is the person holding the phone

The face models run in a separate process, ai/face_worker.py (the same one the web app's "Search by
face" uses), not in the guest app: the guest app stays small (about 60 MB), and when the models are
let go all their memory goes back to Windows at once. The selfie goes to the worker through its
input as PNG bytes: it is never written to disk. face_picture() cuts out the small picture of the
face for the review page.

The worker starts when the app starts (warm_up), so the first guest does not wait. With the memory
saver (ai/low_memory.py, PCs with 6 GB or less) it starts at the first selfie instead. Either way it
stops after GUEST_FACE_IDLE_MINUTES (default 15) without a selfie and starts again at the next one
(a few seconds).
"""

import base64
import io
import json
import os
import subprocess
import sys
import threading
import time

import numpy as np

import db  # noqa: F401  adds ai/ to sys.path
import low_memory

FACE_SIDE = 240
SECOND_FACE = 0.5  # a second face at least this part of the largest one's size counts as "two people"
SAVER = low_memory.on()
IDLE_SECONDS = float(os.getenv("GUEST_FACE_IDLE_MINUTES", "15")) * 60
START_SECONDS = 300  # loading the models the first time after a restart of the PC can be slow


class NoFaceError(Exception):
    pass


class ManyFacesError(Exception):
    pass


def _ai_dir():
    import face_engine  # noqa: PLC0415  only to find its folder: ai/ is on sys.path (db.py)

    return os.path.dirname(os.path.abspath(face_engine.__file__))


class _Worker:
    """One ai/face_worker.py: a line of JSON in, a line of JSON out, one request at a time."""

    def __init__(self):
        self.proc = None
        self.lock = threading.Lock()
        self.last_used = 0.0
        self.next_id = 0

    def _start(self):
        env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        self.proc = subprocess.Popen(
            [sys.executable, "face_worker.py"], cwd=_ai_dir(), env=env, creationflags=flags,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
        )
        ready = self._read(START_SECONDS)
        if not ready or not ready.get("ready"):
            self._stop()
            raise RuntimeError("The face models could not start")
        print("Face models ready (separate process)", flush=True)

    def _read(self, timeout):
        """The next line of the worker as JSON; None when it ended or took too long."""
        box = {}

        def read():
            box["line"] = self.proc.stdout.readline()

        t = threading.Thread(target=read, daemon=True)
        t.start()
        t.join(timeout)
        line = box.get("line")
        return json.loads(line) if line else None

    def _stop(self):
        if self.proc:
            try:
                self.proc.stdin.close()  # face_worker.py ends when its input closes
                self.proc.wait(10)
            except Exception:
                self.proc.kill()
            self.proc = None

    def warm(self):
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self._start()
            self.last_used = time.monotonic()

    def find(self, png):
        """(work width, faces) for PNG bytes. Starts the worker when needed; once again if it died."""
        with self.lock:
            for attempt in (1, 2):
                if self.proc is None or self.proc.poll() is not None:
                    self._start()
                self.next_id += 1
                try:
                    self.proc.stdin.write(json.dumps({"id": self.next_id, "image": base64.b64encode(png).decode()}) + "\n")
                    self.proc.stdin.flush()
                    answer = self._read(120)
                except OSError:
                    answer = None
                if answer is None:  # it died or hung: a new one, once
                    self._stop()
                    if attempt == 2:
                        raise RuntimeError("The face models stopped")
                    continue
                self.last_used = time.monotonic()
                if "error" in answer:
                    raise RuntimeError(answer["error"])
                return answer["width"], answer["faces"]

    def stop_when_idle(self):
        while True:
            time.sleep(60)
            with self.lock:
                if self.proc is not None and time.monotonic() - self.last_used > IDLE_SECONDS:
                    self._stop()
                    print("Face models stopped (no selfie for a while): they start again at the next one", flush=True)


_worker = _Worker()


def warm_up():
    """Start the face worker now, so the first guest does not wait for it (not with the memory
    saver: then at the first selfie). It stops again when no guest comes for a while."""
    threading.Thread(target=_worker.stop_when_idle, daemon=True).start()
    if SAVER:
        print("Memory saver: face models start at the first selfie", flush=True)
        return
    try:
        _worker.warm()
    except Exception as e:  # the app still runs; the first selfie tries again
        print(f"Face models did not start yet: {e}", flush=True)


def face_picture(img, box):
    """The face with a little around it, as a JPEG of FACE_SIDE px."""
    x, y, w, h = box
    half = max(w, h) * 0.75
    cx, cy = x + w / 2, y + h / 2
    face = img.crop((round(cx - half), round(cy - half), round(cx + half), round(cy + half))).resize((FACE_SIDE, FACE_SIDE))
    out = io.BytesIO()
    face.save(out, "JPEG", quality=85)
    return out.getvalue()


def selfie_face(img):
    """(fingerprint: numpy array, 512 numbers, length 1; small JPEG picture) of the guest's face.
    img: the selfie as an upright PIL image."""
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "PNG", compress_level=1)  # PNG: the worker sees the very same pixels
    work_w, found = _worker.find(buf.getvalue())
    buf.close()
    if not found:
        raise NoFaceError("We could not see a face clearly. Please retake the selfie: "
                          "face the camera, good light, no sunglasses.")
    size = lambda f: min(f["box"][2:])  # noqa: E731
    found.sort(key=size, reverse=True)
    if len(found) > 1 and size(found[1]) >= SECOND_FACE * size(found[0]):
        raise ManyFacesError("We see more than one face. Please take the selfie alone, "
                             "so we only show you your own photos.")
    embedding = np.asarray(found[0]["embedding"], dtype=np.float32)
    embedding /= np.linalg.norm(embedding) or 1.0
    scale = img.width / work_w  # the box is in the size the face finder worked at
    return embedding, face_picture(img, [v * scale for v in found[0]["box"]])
