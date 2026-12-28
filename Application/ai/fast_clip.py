"""
The CLIP picture model of classify_events.py on Intel graphics (OpenVINO): the SAME model and
weights as with PyTorch, about 3x faster on a laptop without a separate graphics card.

The first run converts the model once (about a minute) into Data/models/clip/<model>/. That copy is
only used if it gives the same vector as PyTorch for a test picture (SAME), every time. Later runs load the
copy, which is also quicker than loading the PyTorch model.

Without Intel graphics or without the openvino package, load() / build() return None and
classify_events.py uses PyTorch as before. CLIP_DEVICE=torch in .env always uses PyTorch.
"""

import os
import re
import shutil

import numpy as np

from paths import MODELS_DIR

SAME = 0.998   # cosine similarity with PyTorch's vector needed to trust the converted model
SIDE = 224     # test picture and input size


def _core():
    if os.getenv("CLIP_DEVICE", "auto").lower() == "torch":
        return None
    try:
        import openvino as ov  # noqa: PLC0415
        core = ov.Core()
        return core if any(d.startswith("GPU") for d in core.available_devices) else None
    except Exception as e:  # noqa: BLE001 - not installed, or no working driver
        print(f"  Intel graphics not used: {e}")
        return None


def _folder(key):
    return MODELS_DIR / "clip" / re.sub(r"[^A-Za-z0-9_-]+", "_", key)


class FastClip:
    def __init__(self, core, folder, cache=True):
        # SDPA off: with an old driver (2021, UHD Graphics) it gave slightly different numbers each time
        settings = {"INFERENCE_PRECISION_HINT": "f16", "GPU_ENABLE_SDPA_OPTIMIZATION": False}
        if cache:  # the compiled model (0.6 GB): later runs start in seconds
            settings["CACHE_DIR"] = str(folder / "cache")
        self.model = core.compile_model(str(folder / "visual.xml"), "GPU", settings)

    def __call__(self, images):
        """images: array (n, 3, 224, 224), prepared for CLIP. Returns (n, size), not normalised."""
        out = np.concatenate([self.model(x[None])[0] for x in np.asarray(images, dtype=np.float32)])
        if not np.isfinite(out).all():
            raise RuntimeError("the graphics chip returned invalid numbers")
        return out


def load(key):
    """The converted model, or None when there is none (yet) or it cannot be used."""
    folder = _folder(key)
    if not (folder / "visual.xml").is_file():
        return None
    core = _core()
    if core is None:
        return None
    try:
        return FastClip(core, folder)
    except Exception as e:  # noqa: BLE001
        print(f"  Intel graphics not used: {e}")
        return None


def build(key, get_visual):
    """Convert the PyTorch picture model once, check it, and return it (None: keep PyTorch).
    get_visual() gives the PyTorch model; only called when it is needed."""
    core = _core()
    if core is None:
        return None
    folder = _folder(key)
    if (folder / "visual.xml").is_file():
        return None  # it is there, but load() could not use it: do not convert on every run
    part = folder.with_name(folder.name + ".part")
    try:
        import openvino as ov  # noqa: PLC0415
        import torch  # noqa: PLC0415

        print("  preparing the model for Intel graphics (only the first time) ...", flush=True)
        shutil.rmtree(part, ignore_errors=True)
        part.mkdir(parents=True)
        test = torch.from_numpy(np.random.default_rng(0).uniform(-1, 1, (1, 3, SIDE, SIDE)).astype(np.float32))
        visual = get_visual()
        with torch.no_grad():
            want = visual(test).numpy()[0]
            model = ov.convert_model(torch.export.export(visual, (test,)))
        model.reshape([1, 3, SIDE, SIDE])
        ov.save_model(model, str(part / "visual.xml"), compress_to_fp16=True)
        del model
        fast = FastClip(core, part, cache=False)
        got, *again = (fast(test.numpy())[0] for _ in range(5))
        same = float(want @ got / np.linalg.norm(want) / np.linalg.norm(got))
        steady = all(np.array_equal(got, a) for a in again)
        del fast  # lets go of the files, so the folder can be renamed
        if same < SAME:
            raise RuntimeError(f"its result differs from PyTorch's ({same:.4f})")
        if not steady:
            raise RuntimeError("it gives a different result each time (try a newer graphics driver)")
        shutil.rmtree(folder, ignore_errors=True)
        part.rename(folder)
        return FastClip(core, folder)
    except Exception as e:  # noqa: BLE001
        print(f"  Intel graphics not used: {e}")
        shutil.rmtree(part, ignore_errors=True)
        return None
