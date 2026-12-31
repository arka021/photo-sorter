"""
Phase 3 (part 2): put every photo into a folder named after what is in it.

Each photo is looked at on its own (CLIP, offline on the CPU) and gets a folder in two steps:
  1. the main type: marriage, travel, birthday, stage show, family, food, ...
  2. for main types with sub-folders, the sub-folder: marriage/gaye holud, marriage/wedding,
     travel/river, travel/road side, ...
If the model is not sure of the main type, the photo goes to "unsorted" (never a guess).
If it is sure of the main type but not of the sub-folder, it goes to "<main>/others".

Photos taken close together help each other (a photo between twenty wedding photos that looks
a bit like a wedding photo joins them), but a photo that clearly shows something else keeps its
own folder: see "neighbours" in folder_rules.json.

All folder names, the prompts that describe them, the model and every confidence limit are in
folder_rules.json, in one place, so they can be edited without touching this code.

Folders in the database: events.label holds the folder path, "marriage/wedding" (two levels)
or "birthday" (one level); the same main/sub folder on different days becomes two folders,
"marriage/wedding 14 dec" and "marriage/wedding 15 dec".

Kept as they are:
  - photos moved to another folder by hand in the web app (photos.folder_manual)
  - folder names typed by hand (events.label_manual): the folder keeps its name when it is rebuilt

The CLIP picture vector of every photo is stored (photos.clip_embedding), so running this again
after changing folder_rules.json takes seconds; a new model in folder_rules.json looks again.

Usage (from the ai folder, venv active):
    python classify_events.py               # every client
    python classify_events.py --client 3    # one client
"""

import bisect
import gc
import hashlib
import importlib.metadata
import json
import os
import zipfile
from datetime import timedelta
from pathlib import Path

import numpy as np
import psycopg2
from PIL import Image

import fast_clip
import low_memory
from paths import MODELS_DIR
from scan_exif import client_filter, load_config

RULES_FILE = Path(__file__).resolve().parent / "folder_rules.json"
GAP_HOURS = 3      # photos further apart than this are never neighbours (same as group_events.py)
BATCH = int(os.getenv("CLASSIFY_BATCH", "4" if low_memory.on() else "16"))  # photos at a time


# ---------- rules ----------

def load_rules(path=RULES_FILE):
    """folder_rules.json, plus
    rules["mains"] = [(main, prompts), ...]           step 1: which main folder
    rules["subs"]  = {main: [(sub, prompts), ...]}    step 2: which sub-folder (mains that have them)"""
    rules = json.loads(Path(path).read_text(encoding="utf-8"))
    mains, subs = [], {}
    for main, spec in rules["categories"].items():
        if main.startswith("_"):
            continue
        if "/" in main:
            raise SystemExit(f'folder_rules.json: "{main}": a folder name cannot contain /')
        if not spec.get("prompts"):
            raise SystemExit(f'folder_rules.json: "{main}" needs "prompts"')
        mains.append((main, spec["prompts"]))
        own = [(k, v) for k, v in spec.get("subs", {}).items() if not k.startswith("_")]
        for sub, prompts in own:
            if "/" in sub or not prompts:
                raise SystemExit(f'folder_rules.json: "{main}/{sub}": needs prompts and no / in the name')
        if own:
            subs[main] = own
    rules["mains"], rules["subs"] = mains, subs
    return rules


def folder_names(rules):
    """Every folder path the rules can give, e.g. for the web app's folder list."""
    out = []
    for main, _ in rules["mains"]:
        if main in rules["subs"]:
            out += [f"{main}/{s}" for s, _ in rules["subs"][main]] + [f"{main}/{rules['others']}"]
        else:
            out.append(main)
    return out + [rules["unsorted"], review_name(rules)]


def review_name(rules):
    """Folder for photos whose sub-folder is unclear (score under its limit): checked by hand."""
    return rules.get("review", "review")


# ---------- model ----------

def picture_of(work_path, preview_path):
    """The 1600 px work copy, or the preview when the work copy is missing."""
    for p in (work_path, preview_path):
        if p and os.path.exists(p):
            return p
    return None


def open_for_clip(path):
    """Decoded straight at a small size with draft (CLIP looks at 224 px anyway), as RGB."""
    img = Image.open(path)
    img.draft("RGB", (448, 448))
    return img.convert("RGB")


class FolderModel:
    """CLIP: photos and folder descriptions as vectors. Photos go through Intel graphics when there
    is one (fast_clip.py, same model), else PyTorch. The PyTorch model takes long to load, so it is
    only loaded when needed: for new prompts in folder_rules.json, or to look at photos without
    Intel graphics."""

    def __init__(self, rules):
        m = rules["model"]
        self.name, self.pretrained = m["name"], m["pretrained"]
        self.key = f"{self.name}/{self.pretrained}"
        self.scale, self._torch, self._fast, self._onnx, self._looked = None, None, None, None, False
        self._preprocess = None
        texts = [("main", [p for _, p in rules["mains"]])]
        texts += [(main, [p for _, p in subs]) for main, subs in rules["subs"].items()]
        vecs = self._descriptions(texts)
        self.main_text = vecs[0]
        self.sub_text = {main: v for (main, _), v in zip(texts[1:], vecs[1:])}

    # PyTorch and open_clip (about 0.3 GB just to import) are only imported when they are used:
    # with ONNX Runtime or Intel graphics and known prompts, a run never needs them (4 GB PCs).
    def torch_model(self):
        if self._torch is None:
            import open_clip  # noqa: PLC0415
            import torch  # noqa: PLC0415

            torch.set_num_threads(max(1, (os.cpu_count() or 2) - 1))
            print(f"Loading {self.name} ...", flush=True)
            self._torch = open_clip.create_model(self.name, pretrained=self.pretrained).eval()
        return self._torch

    @property
    def preprocess(self):
        """The same preparation of a photo as open_clip's create_model_and_transforms() makes."""
        if self._preprocess is None:
            import open_clip  # noqa: PLC0415

            cfg = open_clip.get_pretrained_cfg(self.name, self.pretrained) or {}
            size = open_clip.get_model_config(self.name)["vision_cfg"]["image_size"]
            self._preprocess = open_clip.image_transform(
                size, is_train=False, mean=cfg.get("mean"), std=cfg.get("std"),
                interpolation=cfg.get("interpolation"), resize_mode=cfg.get("resize_mode"),
            )
        return self._preprocess

    def _descriptions(self, texts):
        """One array per (name, [prompts of a folder, ...]); kept in Data/models/clip/ until the
        prompts or the model change."""
        ident = json.dumps([self.key, importlib.metadata.version("open_clip_torch"), texts], ensure_ascii=False)
        file = MODELS_DIR / "clip" / f"prompts-{hashlib.sha256(ident.encode()).hexdigest()[:16]}.npz"
        try:
            with np.load(file) as z:
                self.scale = float(z["scale"])
                return [z[f"t{i}"] for i in range(len(texts))]
        except (OSError, KeyError, ValueError, zipfile.BadZipFile):
            pass  # not there yet, or damaged: made again
        import open_clip  # noqa: PLC0415
        import torch  # noqa: PLC0415

        model = self.torch_model()
        tokenizer = open_clip.get_tokenizer(self.name)
        self.scale = float(model.logit_scale.detach().exp())

        def describe(prompts):
            with torch.no_grad():
                f = model.encode_text(tokenizer(prompts))
                f = f / f.norm(dim=-1, keepdim=True)
                f = f.mean(dim=0)          # several prompts: their average describes the folder
                return (f / f.norm()).numpy()

        out = [np.stack([describe(p) for p in folders]) for _, folders in texts]
        file.parent.mkdir(parents=True, exist_ok=True)
        for old in file.parent.glob("prompts-*.npz"):
            old.unlink(missing_ok=True)
        np.savez(file, scale=self.scale, **{f"t{i}": v for i, v in enumerate(out)})
        return out

    def _encode(self, images):
        """CLIP vectors (length 1) of prepared photos."""
        import torch  # noqa: PLC0415  (already loaded: this is the PyTorch or Intel graphics way)

        batch = torch.stack(images)
        f = None
        if self._fast:
            try:
                f = self._fast(batch.numpy())
            except Exception as e:  # noqa: BLE001 - go on with PyTorch
                print(f"  Intel graphics stopped working ({e}), using the processor", flush=True)
                self._fast = None
        if f is None:
            with torch.no_grad():
                f = self.torch_model().encode_image(batch).numpy()
        return f / np.linalg.norm(f, axis=-1, keepdims=True)

    def _pick(self, pictures):
        """Where photos are looked at, decided once per run: Intel graphics (fast_clip.py), else the
        processor with ONNX Runtime (sim_clip.py: the same model, about 1.3-1.5 GB instead of
        PyTorch's 3.6 GB), else PyTorch. CLIP_DEVICE in .env: auto (default), onnx, torch."""
        self._looked = True
        device = os.getenv("CLIP_DEVICE", "auto").lower()
        if device == "auto":
            self._fast = fast_clip.load(self.key) or fast_clip.build(self.key, lambda: self.torch_model().visual)
            if self._fast:
                print("  using Intel graphics", flush=True)
                return
        if device in ("auto", "onnx"):
            try:
                import sim_clip  # noqa: PLC0415

                self._onnx = sim_clip.load(pictures[:4], name=self.name, pretrained=self.pretrained)
                self._torch = None  # loaded for a first conversion: not needed any more
                gc.collect()
                print("  using the processor (ONNX Runtime)", flush=True)
                return
            except Exception as e:  # noqa: BLE001 - go on with PyTorch
                print(f"  ONNX Runtime not used: {e}", flush=True)
        print("  using the processor (PyTorch)", flush=True)

    def embed(self, paths, on_batch=None):
        """CLIP vector per photo (None if it cannot be opened)."""
        out = [None] * len(paths)
        if not self._looked and paths:
            self._pick(paths)
        if self._onnx is not None:
            for i in range(0, len(paths), BATCH):
                for j, v in enumerate(self._onnx.vectors(paths[i:i + BATCH]), i):
                    out[j] = v if v.any() else None
                if on_batch:
                    on_batch(min(i + BATCH, len(paths)), len(paths))
            return out
        for i in range(0, len(paths), BATCH):
            images, idx = [], []
            for j, p in enumerate(paths[i:i + BATCH], i):
                try:
                    images.append(self.preprocess(open_for_clip(p)))
                    idx.append(j)
                except Exception as e:  # noqa: BLE001 - a broken picture must not stop the run
                    print(f"  could not open {p}: {e}")
            if images:
                for j, v in zip(idx, self._encode(images)):
                    out[j] = v
            if on_batch:
                on_batch(min(i + BATCH, len(paths)), len(paths))
        return out

    def _softmax(self, vecs, text):
        logits = self.scale * np.asarray(vecs, dtype=np.float32) @ text.T
        logits -= logits.max(axis=1, keepdims=True)
        e = np.exp(logits)
        return e / e.sum(axis=1, keepdims=True)

    def probs(self, vecs):
        """Per photo, one row: the probability of every main folder (step 1), then for each main
        folder with sub-folders the probability of each of its sub-folders (step 2)."""
        parts = [self._softmax(vecs, self.main_text)]
        parts += [self._softmax(vecs, t) for t in self.sub_text.values()]
        return np.hstack(parts)


# ---------- deciding ----------

class Decider:
    def __init__(self, rules):
        self.rules = rules
        self.limits = rules["limits"]
        self.review = review_name(rules)
        self.mains = [m for m, _ in rules["mains"]]
        # where each main folder's sub-folder probabilities are in a row of FolderModel.probs()
        self.sub_cols, at = {}, len(self.mains)
        for m, subs in rules["subs"].items():
            self.sub_cols[m] = (at, [s for s, _ in subs])
            at += len(subs)

    def main_probs(self, p):
        return p[:len(self.mains)]

    def sub_need(self, main, sub):
        """The score a sub-folder needs: its own limit in folder_rules.json
        (categories.<main>.sub_min_confidence.<sub>), else limits.sub_min_confidence."""
        own = self.rules["categories"][main].get("sub_min_confidence", {})
        return float(own.get(sub, self.limits["sub_min_confidence"]))

    def scores(self, p):
        """(best main, its score, second main, its score, best sub, its score, second sub, its score)
        of one photo's own scores, for the log; sub parts None for a main folder without sub-folders."""
        mp = self.main_probs(p)
        o = np.argsort(-mp)
        main = self.mains[o[0]]
        out = [main, float(mp[o[0]]), self.mains[o[1]], float(mp[o[1]])]
        if main in self.sub_cols:
            at, names = self.sub_cols[main]
            sp = p[at:at + len(names)]
            so = np.argsort(-sp)
            out += [names[so[0]], float(sp[so[0]])]
            out += [names[so[1]], float(sp[so[1]])] if len(names) > 1 else [None, None]
        else:
            out += [None, None, None, None]
        return out

    def decide(self, p):
        """(main or None, sub or None, main confidence). main None = unsorted."""
        mp = self.main_probs(p)
        order = np.argsort(-mp)
        best, second = order[0], order[1]
        main = self.mains[best]
        need = self.rules["categories"][main].get("min_confidence", self.limits["min_confidence"])
        conf = float(mp[best])
        if conf < need or conf - float(mp[second]) < self.limits["min_margin"]:
            return None, None, conf
        if main not in self.sub_cols:
            return main, None, conf
        at, names = self.sub_cols[main]
        sp = p[at:at + len(names)]
        k = int(np.argmax(sp))
        # unsure of the sub-folder: to "review" (checked by hand), not into the closest sub-folder
        sub = names[k] if sp[k] >= self.sub_need(main, names[k]) else self.review
        return main, sub, conf

    def decide_all(self, probs, times):
        """One decision per photo; photos close in time help each other (folder_rules.json
        "neighbours"):
        - a photo that is unsure (unsorted, or below keep_own_from) joins the folder its neighbours
          point to, but only if its own scores give that main folder at least own_min and it is
          one of its own two best: a photo that looks different is never pulled in
        - a main folder with "needs_clear_evidence" (marriage) is not given to a photo when most
          of its neighbours are clearly something else: it goes to unsorted instead
        - an event folder with "absorbs" (birthday absorbs party, family, food, ...) takes in a
          photo of one of those general kinds when most of its neighbours are that event; it only
          gets a sub-folder that both its own scores and most of them point to, else <main>/others"""
        nb = self.rules.get("neighbours", {})
        weight = float(nb.get("weight", 0))
        own = [self.decide(p) for p in probs]
        dated = sorted((t.timestamp(), i) for i, t in enumerate(times) if t is not None)
        if weight <= 0 or len(dated) < 2:
            return own
        secs = [s for s, _ in dated]
        order = [i for _, i in dated]
        window = min(float(nb.get("minutes", 20)) * 60, GAP_HOURS * 3600)
        keep_from = float(nb.get("keep_own_from", 0.75))
        own_min = float(nb.get("own_min", 0.25))
        majority = float(nb.get("majority", 0.6))
        least = int(nb.get("least_neighbours", 4))
        votes = np.zeros((len(probs), len(self.mains)))  # each photo's own main folder, one-hot
        for i, (m, _, _) in enumerate(own):
            if m is not None:
                votes[i, self.mains.index(m)] = 1
        cum = np.vstack([np.zeros(probs.shape[1]), np.cumsum(probs[order], axis=0)])
        cum_votes = np.vstack([np.zeros(len(self.mains)), np.cumsum(votes[order], axis=0)])
        out = list(own)
        for k, i in enumerate(order):
            lo = bisect.bisect_left(secs, secs[k] - window)
            hi = bisect.bisect_right(secs, secs[k] + window)
            n = hi - lo - 1
            if n < 1:
                continue
            mine, _, my_conf = own[i]
            # clear evidence: most neighbours are confidently another main folder
            if mine is not None and self.rules["categories"][mine].get("needs_clear_evidence") and n >= least:
                v = (cum_votes[hi] - cum_votes[lo] - votes[i]) / n
                top = int(np.argmax(v))
                if self.mains[top] != mine and v[top] >= majority:
                    out[i] = (None, None, my_conf)
                    continue
            if mine is not None and my_conf >= keep_from:
                continue  # sure of itself: keeps its own folder
            neigh = (cum[hi] - cum[lo] - probs[i]) / n
            main, sub, conf = self.decide((1 - weight) * probs[i] + weight * neigh)
            if main is None:
                continue
            if main == mine:
                out[i] = (main, sub, conf)  # same main folder: the neighbours may settle the sub-folder
                continue
            mp = self.main_probs(probs[i])
            m = self.mains.index(main)
            if mp[m] >= own_min and m in np.argsort(-mp)[:2]:
                out[i] = (main, sub, conf)
        return self._absorb(out, probs, order, secs, window, majority, least)

    def _absorb(self, decided, probs, order, secs, window, majority, least):
        absorbers = {m: set(self.rules["categories"][m].get("absorbs", [])) for m in self.mains}
        if not any(absorbers.values()):
            return decided
        votes = np.zeros((len(decided), len(self.mains)))
        for i, (m, _, _) in enumerate(decided):
            if m is not None:
                votes[i, self.mains.index(m)] = 1
        cum_votes = np.vstack([np.zeros(len(self.mains)), np.cumsum(votes[order], axis=0)])
        out = list(decided)
        for k, i in enumerate(order):
            mine = decided[i][0]
            if mine is None:
                continue
            lo = bisect.bisect_left(secs, secs[k] - window)
            hi = bisect.bisect_right(secs, secs[k] + window)
            n = hi - lo - 1
            if n < least:
                continue
            v = (cum_votes[hi] - cum_votes[lo] - votes[i]) / n
            top = int(np.argmax(v))
            event = self.mains[top]
            if event != mine and mine in absorbers[event] and v[top] >= majority:
                sub = None
                if event in self.sub_cols:
                    # This photo does not look like the event itself, so its own sub-folder scores
                    # alone say little (a photo of a car would get "biday"): most neighbours must
                    # be in that same sub-folder too.
                    at, names = self.sub_cols[event]
                    sp = probs[i][at:at + len(names)]
                    j = int(np.argmax(sp))
                    near = [decided[o][1] for o in order[lo:hi] if o != i and decided[o][0] == event]
                    sure = (sp[j] >= self.sub_need(event, names[j])
                            and near.count(names[j]) >= majority * len(near))
                    sub = names[j] if sure else self.rules["others"]
                out[i] = (event, sub, decided[i][2])
        return out

    def path(self, main, sub):
        if main is None:
            return self.rules["unsorted"]
        if sub == self.review:
            return self.review
        return f"{main}/{sub}" if sub else main

    def fold_small(self, paths):
        """Sub-folders with too few photos -> <main>/others; main folders with too few -> unsorted."""
        least = int(self.limits.get("min_photos_per_folder", 1))
        for _ in range(2):  # twice: "others" made from small sub-folders may itself be small
            counts = {}
            for p in paths:
                counts[p] = counts.get(p, 0) + 1
            small = {p for p, n in counts.items() if n < least and p not in (self.rules["unsorted"], self.review)}
            if not small:
                break
            new = []
            for p in paths:
                if p not in small:
                    new.append(p)
                elif "/" in p and not p.endswith("/" + self.rules["others"]):
                    new.append(p.split("/")[0] + "/" + self.rules["others"])
                else:
                    new.append(self.rules["unsorted"])
            paths = new
        return paths


def classify(model, decider, vecs, times, log=None):
    """[(folder path, confidence)] for photos with CLIP vectors (None = could not be opened).
    log: a list that gets one dict per photo: its scores, folder and why (see write_log)."""
    ok = [i for i, v in enumerate(vecs) if v is not None]
    result = [(decider.rules["unsorted"], 0.0)] * len(vecs)
    if log is not None:
        log[:] = [{"index": i, "folder": decider.rules["unsorted"], "why": "could not be opened"} for i in range(len(vecs))]
    if not ok:
        return result
    probs = model.probs([vecs[i] for i in ok])
    decisions = decider.decide_all(probs, [times[i] for i in ok])
    paths = decider.fold_small([decider.path(m, s) for m, s, _ in decisions])
    for k, (i, path, (_, _, conf)) in enumerate(zip(ok, paths, decisions)):
        result[i] = (path, conf)
        if log is not None:
            own = decider.decide(probs[k])
            own_path = decider.path(own[0], own[1])
            names = ("main", "main_score", "main_2nd", "main_2nd_score", "sub", "sub_score", "sub_2nd", "sub_2nd_score")
            entry = dict(zip(names, decider.scores(probs[k])))
            decided = decider.path(*decisions[k][:2])  # after the neighbours, before small folders
            if path != decided:
                why = "folder too small"
            elif decided != own_path:
                why = "photos taken around it"
            else:
                why = {decider.rules["unsorted"]: "main folder unclear",
                       decider.review: "sub-folder unclear"}.get(path, "own scores")
            entry.update(index=i, folder=path, why=why)
            log[i] = entry
    return result


SCORE_KEYS = ("main", "main_score", "main_2nd", "main_2nd_score", "sub", "sub_score", "sub_2nd", "sub_2nd_score")


def score_json(entry):
    """folder_scores of a photo: its own best and 2nd best main and sub folder with their scores
    (None for a photo that could not be opened). The Review tab offers them as guesses, and
    tune_folders.py compares them with the folders you picked by hand."""
    import json  # noqa: PLC0415

    found = {k: (round(entry[k], 3) if isinstance(entry.get(k), float) else entry.get(k)) for k in SCORE_KEYS if entry.get(k) is not None}
    return json.dumps(found) if found.get("main") else None


def write_log(client_id, rows, log):
    """Data/reports/folders-<client>.csv: every photo's folder, its own scores and why, to tune
    folder_rules.json with. Opens in Excel."""
    import csv  # noqa: PLC0415

    from paths import DATA_DIR  # noqa: PLC0415

    out = DATA_DIR / "reports" / f"folders-{client_id}.csv"
    out.parent.mkdir(parents=True, exist_ok=True)
    cols = ["photo_id", "file", "folder", "why", "main", "main_score", "main_2nd", "main_2nd_score",
            "sub", "sub_score", "sub_2nd", "sub_2nd_score"]
    with out.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for r, e in zip(rows, log):
            w.writerow([r[0], Path(r[6] or "").name] + [
                round(e[c], 3) if isinstance(e.get(c), float) else e.get(c, "") for c in cols[2:]])
    return out


# ---------- database ----------

def day_name(label, when):
    return f"{label} {when.day} {when.strftime('%b').lower()}"  # e.g. "marriage/wedding 14 dec"


def folder_days(assigned, rules):
    """{(path, day or None): [(photo_id, taken_at)]}: one folder per path, or one per day where
    two or more days have at least limits.day_folder_from of its photos (see folder_rules.json)."""
    least = int(rules["limits"].get("day_folder_from", 10))
    by_path = {}
    for photo_id, path, taken in assigned:
        by_path.setdefault(path, []).append((photo_id, taken))
    groups = {}
    for path, photos in by_path.items():
        counts = {}
        for _, t in photos:
            if t:
                counts[t.date()] = counts.get(t.date(), 0) + 1
        big = sorted(d for d, n in counts.items() if n >= least)
        for photo_id, t in photos:
            if path in (rules["unsorted"], review_name(rules)) or len(big) < 2 or not t:
                day = None
            else:
                day = min(big, key=lambda d: (abs((d - t.date()).days), d))  # its own day, or the nearest big one
            groups.setdefault((path, day), []).append((photo_id, t))
    return groups


def rebuild_folders(cur, client_id, assigned, rules):
    """assigned: [(photo_id, path, taken_at)]. Puts each photo into the client's event (folder)
    for its path (and day, see folder_days). Folders renamed by hand keep their name, photos
    moved by hand stay."""
    groups = folder_days(assigned, rules)
    days = {}
    for path, day in groups:
        days.setdefault(path, set()).add(day)

    cur.execute("SELECT id, label, auto_key, label_manual FROM events WHERE client_id = %s", (client_id,))
    events = cur.fetchall()
    by_key = {k: (i, lab, man) for i, lab, k, man in events if k}
    by_label = {lab: (i, lab, man) for i, lab, _, man in events if lab}
    cur.execute(
        "UPDATE photos SET event_id = NULL WHERE client_id = %s AND NOT folder_manual", (client_id,)
    )
    # names of folders that keep photos moved by hand
    cur.execute(
        "SELECT DISTINCT e.id, e.label FROM events e JOIN photos p ON p.event_id = e.id WHERE e.client_id = %s",
        (client_id,),
    )
    taken_names = {lab: i for i, lab in cur.fetchall() if lab}
    used = set()

    for (path, day), photos in sorted(groups.items(), key=lambda g: (g[0][0], g[0][1] is None, g[0][1] or 0)):
        dated = [t for _, t in photos if t]
        if day is not None and len(days[path]) > 1:
            name = day_name(path, min(dated))
        else:
            name = path
        key = f"{path}|{day.isoformat() if day else 'all'}"
        found = by_key.get(key)
        if found is None or found[0] in used:
            found = by_label.get(name) if name in by_label and by_label[name][0] not in used else None
        if found is not None:
            event_id, old_label, manual = found
            label = old_label if manual else name
        else:
            event_id, label = None, name
        n = 2
        while label in taken_names and taken_names[label] != event_id:
            label = f"{name} {n}"
            n += 1
        start = min(dated) if dated else None
        end = max(dated) if dated else None
        if event_id is None:
            cur.execute(
                "INSERT INTO events (client_id, label, auto_key, started_at, ended_at) "
                "VALUES (%s, %s, %s, %s, %s) RETURNING id",
                (client_id, label, key, start, end),
            )
            event_id = cur.fetchone()[0]
        else:
            cur.execute(
                "UPDATE events SET label = %s, auto_key = %s, started_at = %s, ended_at = %s WHERE id = %s",
                (label, key, start, end, event_id),
            )
        used.add(event_id)
        taken_names[label] = event_id
        cur.execute("UPDATE photos SET event_id = %s WHERE id = ANY(%s)", (event_id, [p for p, _ in photos]))
        print(f"  {label}: {len(photos)} photos")

    cur.execute(
        "DELETE FROM events e WHERE e.client_id = %s AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.event_id = e.id)",
        (client_id,),
    )


def classify_client(conn, cur, client_id, model, decider):
    cur.execute(
        """SELECT id, taken_at, work_path, preview_path, clip_embedding, clip_model, path
           FROM photos WHERE client_id = %s AND NOT folder_manual ORDER BY taken_at NULLS LAST, id""",
        (client_id,),
    )
    rows = cur.fetchall()
    if not rows:
        print("  no photos to sort")
        return
    vecs = [np.asarray(r[4], dtype=np.float32) if r[4] is not None and r[5] == model.key else None for r in rows]
    todo = [i for i, v in enumerate(vecs) if v is None]
    if todo:
        print(f"  looking at {len(todo)} photos ({model.key})")
        paths = [picture_of(rows[i][2], rows[i][3]) for i in todo]
        has = [k for k, p in enumerate(paths) if p]
        for k, p in enumerate(paths):
            if not p:
                print(f"  photo {rows[todo[k]][0]}: no work copy or preview, left unsorted")
        done = 0
        for start in range(0, len(has), 64):
            part = has[start:start + 64]
            got = model.embed([paths[k] for k in part])
            for k, v in zip(part, got):
                if v is None:
                    continue
                i = todo[k]
                vecs[i] = v
                cur.execute(
                    "UPDATE photos SET clip_embedding = %s, clip_model = %s WHERE id = %s",
                    (v.tolist(), model.key, rows[i][0]),
                )
            conn.commit()  # vectors are kept even if the run stops half way
            done += len(part)
            print(f"  looked at {done}/{len(has)}", flush=True)

    log = []
    result = classify(model, decider, vecs, [r[1] for r in rows], log)
    for r, (path, conf), e in zip(rows, result, log):
        sub_score = e.get("sub_score")
        cur.execute(
            "UPDATE photos SET folder_auto = %s, folder_confidence = %s, folder_sub_confidence = %s, folder_scores = %s WHERE id = %s",
            (path, round(conf, 3), None if sub_score is None else round(sub_score, 3), score_json(e), r[0]),
        )
    from collections import Counter  # noqa: PLC0415

    print(f"  folders: {dict(Counter(path for path, _ in result).most_common())}")
    print(f"  scores of every photo: {write_log(client_id, rows, log)}")
    rebuild_folders(cur, client_id, [(r[0], path, r[1]) for r, (path, _) in zip(rows, result)], decider.rules)
    score_hand_sorted(cur, client_id, model, decider)


def score_hand_sorted(cur, client_id, model, decider):
    """folder_scores also for the photos you moved by hand (they keep their folder): tune_folders.py
    compares the model's scores with your choice. Only photos whose vector is there already."""
    cur.execute(
        "SELECT id, clip_embedding FROM photos WHERE client_id = %s AND folder_manual AND clip_embedding IS NOT NULL AND clip_model = %s",
        (client_id, model.key),
    )
    rows = cur.fetchall()
    if not rows:
        return
    probs = model.probs([np.asarray(r[1], dtype=np.float32) for r in rows])
    for (photo_id, _), p in zip(rows, probs):
        cur.execute("UPDATE photos SET folder_scores = %s WHERE id = %s",
                    (score_json(dict(zip(SCORE_KEYS, decider.scores(p)))), photo_id))
    print(f"  scores kept for {len(rows)} photos you sorted by hand")


def main():
    only = client_filter()
    rules = load_rules()
    decider = Decider(rules)
    model = FolderModel(rules)

    conn = psycopg2.connect(**load_config())
    try:
        with conn.cursor() as cur:
            if only is None:
                cur.execute("SELECT id FROM clients ORDER BY id")
                client_ids = [r[0] for r in cur.fetchall()]
            else:
                client_ids = [only]
            for client_id in client_ids:
                print(f"Client {client_id}")
                classify_client(conn, cur, client_id, model, decider)
                conn.commit()
    finally:
        conn.close()


if __name__ == "__main__":
    main()
