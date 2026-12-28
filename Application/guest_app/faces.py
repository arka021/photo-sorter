"""
The selfie's face fingerprint, measured with the SAME model and settings as the photo library
(ai/face_engine.py: FaceEngine), so a selfie and a library face can be compared.

    from faces import selfie_embedding, NoFaceError, ManyFacesError, warm_up

- no face found                  -> NoFaceError
- a second face about as big     -> ManyFacesError: we cannot know which one is the guest
- small faces in the background  -> ignored, the largest face is the person holding the phone

The selfie is a picture in memory: this file never writes it to disk.
The models load once (a few seconds); warm_up() does that when the app starts.
"""

import threading

import torch

import db  # noqa: F401  adds ai/ to sys.path
from face_engine import FaceEngine

SECOND_FACE = 0.5  # a second face at least this part of the largest one's size counts as "two people"

_engine = None
_lock = threading.Lock()  # one face measurement at a time: the model is not shared between threads


class NoFaceError(Exception):
    pass


class ManyFacesError(Exception):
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


def selfie_embedding(img):
    """The fingerprint (numpy array, 512 numbers, length 1) of the guest's face.
    img: the selfie as an upright PIL image."""
    # no_grad here: FaceEngine turns PyTorch's training mode off only in the thread that
    # created it, and the web server measures each selfie in a different thread
    with _lock, torch.no_grad():
        _size, found = _get_engine().find(img)
    if not found:
        raise NoFaceError("We could not see a face clearly. Please retake the selfie: "
                          "face the camera, good light, no sunglasses.")
    size = lambda f: min(f["box"][2:])  # noqa: E731
    found.sort(key=size, reverse=True)
    if len(found) > 1 and size(found[1]) >= SECOND_FACE * size(found[0]):
        raise ManyFacesError("We see more than one face. Please take the selfie alone, "
                             "so we only show you your own photos.")
    return found[0]["embedding"]
