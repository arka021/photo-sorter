"""
The selfie's face fingerprint, measured with the SAME model and settings as the photo library
(ai/face_engine.py: FaceEngine), so a selfie and a library face can be compared.

    from faces import selfie_face, NoFaceError, ManyFacesError, warm_up

- no face found                  -> NoFaceError
- a second face about as big     -> ManyFacesError: we cannot know which one is the guest
- small faces in the background  -> ignored, the largest face is the person holding the phone

The selfie is a picture in memory: this file never writes it to disk. face_picture() cuts out the small
picture of the face for the review page.
The models load once (a few seconds); warm_up() does that when the app starts. With the memory saver
(ai/low_memory.py, PCs with 6 GB or less) they load at the first selfie instead, and are let go
after GUEST_FACE_IDLE_MINUTES (default 15) without a selfie: about 0.5 GB back.
"""

import gc
import io
import os
import threading
import time

import db  # noqa: F401  adds ai/ to sys.path
import low_memory

# PyTorch and the face models (face_engine.py) are imported at the first use, not at start:
# with the memory saver an idle guest app then stays small.

FACE_SIDE = 240
SECOND_FACE = 0.5  # a second face at least this part of the largest one's size counts as "two people"

_engine = None
_lock = threading.Lock()  # one face measurement at a time: the model is not shared between threads
_last_used = 0.0
SAVER = low_memory.on()
IDLE_SECONDS = float(os.getenv("GUEST_FACE_IDLE_MINUTES", "15")) * 60


class NoFaceError(Exception):
    pass


class ManyFacesError(Exception):
    pass


def _get_engine():
    global _engine, _last_used
    if _engine is None:
        from face_engine import FaceEngine  # noqa: PLC0415

        _engine = FaceEngine()
    _last_used = time.monotonic()
    return _engine


def _give_back_memory():
    """Freed memory stays with the process for re-use; this hands the unused pages back to Windows."""
    if os.name == "nt":
        import ctypes  # noqa: PLC0415
        from ctypes import wintypes  # noqa: PLC0415

        kernel32, psapi = ctypes.WinDLL("kernel32"), ctypes.WinDLL("psapi")
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE  # 64-bit handle, not a 32-bit int
        psapi.EmptyWorkingSet.argtypes = [wintypes.HANDLE]
        psapi.EmptyWorkingSet.restype = wintypes.BOOL
        psapi.EmptyWorkingSet(kernel32.GetCurrentProcess())


def _let_go_when_idle():
    """Memory saver: drop the face models after IDLE_SECONDS without a selfie."""
    global _engine
    while True:
        time.sleep(60)
        with _lock:
            if _engine is not None and time.monotonic() - _last_used > IDLE_SECONDS:
                _engine = None
                gc.collect()
                _give_back_memory()
                print("Face models let go (no selfie for a while): they load again at the next one", flush=True)


def warm_up():
    """Load the face models now, so the first guest does not wait for it. With the memory saver
    they load at the first selfie instead, and are let go again when no guest comes for a while."""
    if SAVER:
        threading.Thread(target=_let_go_when_idle, daemon=True).start()
        print("Memory saver: face models load at the first selfie", flush=True)
        return
    with _lock:
        _get_engine()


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
    # no_grad here: FaceEngine turns PyTorch's training mode off only in the thread that
    # created it, and the web server measures each selfie in a different thread
    import torch  # noqa: PLC0415  (loaded once; later imports are instant)

    with _lock, torch.no_grad():
        (work_w, _), found = _get_engine().find(img)
    if not found:
        raise NoFaceError("We could not see a face clearly. Please retake the selfie: "
                          "face the camera, good light, no sunglasses.")
    size = lambda f: min(f["box"][2:])  # noqa: E731
    found.sort(key=size, reverse=True)
    if len(found) > 1 and size(found[1]) >= SECOND_FACE * size(found[0]):
        raise ManyFacesError("We see more than one face. Please take the selfie alone, "
                             "so we only show you your own photos.")
    scale = img.width / work_w  # the box is in the size the face finder worked at
    return found[0]["embedding"], face_picture(img, [v * scale for v in found[0]["box"]])
