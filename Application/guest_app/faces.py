"""
The selfie's face fingerprint, measured with the SAME model and settings as the photo library
(ai/face_engine.py: FaceEngine and upright), so a selfie and a library face can be compared.

    from faces import selfie_embedding, NoFaceError, warm_up

- no face found      -> NoFaceError ("please retake")
- several faces      -> the largest one (the person holding the phone)

The models load once (a few seconds); warm_up() does that when the app starts.
"""

import threading

import torch
from PIL import Image

import db  # noqa: F401  adds ai/ to sys.path
from face_engine import FaceEngine, upright

_engine = None
_lock = threading.Lock()  # one face measurement at a time: the model is not shared between threads


class NoFaceError(Exception):
    pass


def _get_engine():
    global _engine
    if _engine is None:
        _engine = FaceEngine()
    return _engine


def warm_up():
    """Load the face models now, so the first guest does not wait for it."""
    with _lock:
        _get_engine()


def selfie_embedding(path):
    """The fingerprint (numpy array, 512 numbers, length 1) of the largest face in the selfie."""
    with Image.open(path) as img:
        img = upright(img)
        # no_grad here: FaceEngine turns PyTorch's training mode off only in the thread that
        # created it, and the web server measures each selfie in a different thread
        with _lock, torch.no_grad():
            _size, found = _get_engine().find(img)
    if not found:
        raise NoFaceError("We could not see a face clearly. Please retake the selfie: "
                          "face the camera, good light, no sunglasses.")
    largest = max(found, key=lambda f: f["box"][2] * f["box"][3])
    return largest["embedding"]
