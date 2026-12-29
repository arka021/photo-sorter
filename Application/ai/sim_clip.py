"""
A small CLIP picture model for "which photos look alike" (group_similar.py), on the CPU with
ONNX Runtime: ViT-B-32 (laion2b_s34b_b79k), about 4x lighter than the ViT-L-14 that
classify_events.py uses for folders.

The first run converts the open_clip model ONCE into Data/models/sim_clip/<model>.onnx (about a
minute, needs PyTorch then) and checks that the ONNX copy gives the same vector as PyTorch for
test pictures (SAME). Later runs only load the ONNX file: no PyTorch, little memory.
SIM_CLIP_INT8=1 in .env (before the first run) makes a smaller 8-bit copy (about 90 MB instead of 350 MB), used only if
it still gives nearly the same vectors (SAME_INT8). Measured: 0.89 alike, so it is not used.

Photos are read from their 512 px preview (never the original): CLIP looks at 224 px anyway.

    import sim_clip
    model = sim_clip.load()              # once
    vectors = model.vectors([path, ...]) # numpy (n, 512), length 1; a row of zeros if unreadable
"""

import os

import numpy as np
from PIL import Image

from paths import MODELS_DIR

NAME, PRETRAINED = "ViT-B-32", "laion2b_s34b_b79k"
KEY = f"{NAME}/{PRETRAINED}"
SIDE = 224
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)  # open_clip's OPENAI_DATASET_MEAN
STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)
SAME = 0.999       # ONNX vs PyTorch, same picture
SAME_INT8 = 0.98   # 8-bit copy vs PyTorch
FOLDER = MODELS_DIR / "sim_clip"


def prepare(path):
    """The picture as CLIP wants it: shortest side 224 (bicubic), centre 224 x 224, normalised.
    Same steps as open_clip's image_transform, without PyTorch."""
    with Image.open(path) as img:
        img.draft("RGB", (SIDE * 2, SIDE * 2))  # JPEG: decode at a smaller size straight away
        img = img.convert("RGB")
        w, h = img.size
        scale = SIDE / min(w, h)
        img = img.resize((max(SIDE, round(w * scale)), max(SIDE, round(h * scale))), Image.BICUBIC)
        w, h = img.size
        left, top = round((w - SIDE) / 2), round((h - SIDE) / 2)
        img = img.crop((left, top, left + SIDE, top + SIDE))
        a = np.asarray(img, dtype=np.float32) / 255.0
    return ((a - MEAN) / STD).transpose(2, 0, 1)


def _files():
    base = FOLDER / NAME.replace("/", "_")
    return base.with_suffix(".onnx"), base.with_name(base.name + "-int8.onnx")


def _unit(v):
    n = np.linalg.norm(v, axis=1, keepdims=True)
    return v / np.where(n == 0, 1, n)


def build(test_pictures):
    """Convert once (needs PyTorch and open_clip) and check against PyTorch. Returns the file used."""
    import open_clip  # noqa: PLC0415  (only for the one-time conversion)
    import torch  # noqa: PLC0415

    fp32, int8 = _files()
    FOLDER.mkdir(parents=True, exist_ok=True)
    visual = open_clip.create_model(NAME, pretrained=PRETRAINED).visual.eval()
    batch = np.stack([prepare(p) for p in test_pictures]).astype(np.float32)
    with torch.no_grad():
        want = _unit(visual(torch.from_numpy(batch)).numpy())
        torch.onnx.export(visual, torch.from_numpy(batch[:1]), str(fp32), input_names=["image"],
                          output_names=["vector"], dynamic_axes={"image": {0: "n"}, "vector": {0: "n"}},
                          opset_version=17, dynamo=False)
    del visual
    got = _unit(_session(fp32).run(None, {"image": batch})[0])
    worst = float((got * want).sum(1).min())
    if worst < SAME:
        fp32.unlink(missing_ok=True)
        raise RuntimeError(f"the ONNX copy differs from PyTorch ({worst:.4f} < {SAME})")
    print(f"  small CLIP model converted: {fp32} (same as PyTorch: {worst:.4f})")
    if os.getenv("SIM_CLIP_INT8", "0") == "1":
        from onnxruntime.quantization import QuantType, quantize_dynamic  # noqa: PLC0415

        quantize_dynamic(str(fp32), str(int8), weight_type=QuantType.QInt8)
        got8 = _unit(_session(int8).run(None, {"image": batch})[0])
        worst8 = float((got8 * want).sum(1).min())
        print(f"  8-bit copy: {worst8:.4f} alike")
        if worst8 < SAME_INT8:
            int8.unlink(missing_ok=True)
            print("  8-bit copy not used: it differs too much")
    return fp32


def _session(file):
    import onnxruntime as ort  # noqa: PLC0415

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
    opts.enable_cpu_mem_arena = False  # memory goes back after each batch (4 GB PCs)
    return ort.InferenceSession(str(file), opts, providers=["CPUExecutionProvider"])


class SimClip:
    def __init__(self, file):
        self.file = file
        self.session = _session(file)

    def vectors(self, paths):
        """(n, 512) float32 of length 1; a row of zeros for a picture that cannot be read."""
        out = np.zeros((len(paths), 512), np.float32)
        ok, batch = [], []
        for i, p in enumerate(paths):
            try:
                batch.append(prepare(p))
                ok.append(i)
            except Exception as e:  # noqa: BLE001
                print(f"  not readable: {p} ({e})")
        if batch:
            out[ok] = _unit(self.session.run(None, {"image": np.stack(batch)})[0])
        return out


def load(test_pictures=()):
    """The model, converted first if needed (test_pictures: a few previews to check it with)."""
    fp32, int8 = _files()
    if os.getenv("SIM_CLIP_INT8", "0") == "1" and int8.is_file():
        return SimClip(int8)
    if not fp32.is_file():  # (an 8-bit copy that differed too much is not made again)
        if not test_pictures:
            raise RuntimeError("the small CLIP model is not converted yet: give test pictures")
        build(test_pictures)
        if os.getenv("SIM_CLIP_INT8", "0") == "1" and int8.is_file():
            return SimClip(int8)
    return SimClip(fp32)
