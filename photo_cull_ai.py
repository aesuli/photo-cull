"""
AI features for Photo Cull (only shipped in the "AI" edition).

* Multilingual free-text image search (CLIP-style dual encoder, ONNX Runtime, no PyTorch).
* A persistent embedding index (SQLite), built in the background, GPU-accelerated when possible.
* Image-to-image similarity on the same embeddings.
* Tag suggestions: a per-tag classifier trained on the embeddings of the photos already tagged.
* Face recognition lives in photo_cull_faces.py (OpenCV only) and is attached as `AIService.faces`.

The module is optional: photo_cull.py imports it inside try/except, so the lighter edition simply
does not contain it. Heavy dependencies (onnxruntime, numpy, tokenizers) are imported lazily.
"""

import os
import sqlite3
import threading
import time
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cherrypy
from PIL import Image, ImageOps

EDITION = "ai"

HF_BASE = "https://huggingface.co/{repo}/resolve/main/{file}"

# Pre-exported ONNX CLIP models with a multilingual text tower (published by the Immich project).
MODELS = {
    "nllb-siglip": {
        "label": "NLLB-CLIP SigLIP base (200 languages, best quality, ~2 GB, non-commercial license CC BY-NC 4.0)",
        "repo": "immich-app/nllb-clip-base-siglip__v1",
        "files": {
            "visual/model.onnx": 372_841_652,
            "textual/model.onnx": 1_661_525_370,
            "textual/tokenizer.json": 32_240_136,
        },
        "size": 384, "mean": (0.5, 0.5, 0.5), "std": (0.5, 0.5, 0.5), "resize": "squash",
        "dim": 768,
    },
    "xlm-vit-b32": {
        "label": "XLM-Roberta ViT-B/32 (~100 languages, light and fast, ~1.4 GB, MIT license)",
        "repo": "immich-app/XLM-Roberta-Base-ViT-B-32__laion5b_s13b_b90k",
        "files": {
            "visual/model.onnx": 351_613_724,
            "textual/model.onnx": 1_113_269_728,
            "textual/tokenizer.json": 17_082_734,
        },
        "size": 224, "mean": (0.48145466, 0.4578275, 0.40821073),
        "std": (0.26862954, 0.26130258, 0.27577711), "resize": "shortest",
        "dim": 512,
    },
}
TEXT_LENGTH = 77


def _np():
    import numpy
    return numpy


# ── Device selection ─────────────────────────────────────────────────────────────────────────────

_PROVIDER_PREFERENCE = (
    ("CUDAExecutionProvider", "NVIDIA GPU (CUDA)"),
    ("DmlExecutionProvider", "GPU (DirectML)"),
    ("CoreMLExecutionProvider", "Apple GPU/Neural Engine (CoreML)"),
)


def detect_providers(force_cpu: bool = False) -> list:
    """Return [(provider_name, human_label), ...] ordered by preference, CPU always last."""
    import onnxruntime as ort
    available = set(ort.get_available_providers())
    chosen = [] if force_cpu else [(n, l) for n, l in _PROVIDER_PREFERENCE if n in available]
    chosen.append(("CPUExecutionProvider", "CPU"))
    return chosen


def default_model_id(providers: list) -> str:
    """The large model needs a GPU to index 100k photos in reasonable time."""
    return "nllb-siglip" if providers[0][0] != "CPUExecutionProvider" else "xlm-vit-b32"


# ── Model files ──────────────────────────────────────────────────────────────────────────────────

def model_dir(data_dir: Path, model_id: str) -> Path:
    return data_dir / ".models" / model_id


def model_ready(data_dir: Path, model_id: str) -> bool:
    spec = MODELS[model_id]
    base = model_dir(data_dir, model_id)
    for name, size in spec["files"].items():
        try:
            if (base / name).stat().st_size != size:
                return False
        except OSError:
            return False
    return True


def download_model(data_dir: Path, model_id: str, progress=None, cancelled=lambda: False):
    """Download the model files (atomic, skipping files that are already complete)."""
    spec = MODELS[model_id]
    base = model_dir(data_dir, model_id)
    total = sum(spec["files"].values())
    done = 0
    for name, size in spec["files"].items():
        dest = base / name
        if dest.is_file() and dest.stat().st_size == size:
            done += size
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(dest.suffix + ".part")
        url = HF_BASE.format(repo=spec["repo"], file=name)
        req = urllib.request.Request(url, headers={"User-Agent": "photo-cull"})
        with urllib.request.urlopen(req, timeout=60) as resp, open(tmp, "wb") as out:
            while True:
                if cancelled():
                    raise RuntimeError("Download cancelled")
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                out.write(chunk)
                done += len(chunk)
                if progress:
                    progress(done, total)
        if tmp.stat().st_size != size:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(f"Incomplete download of {name}")
        os.replace(tmp, dest)


# ── Embedding engine ─────────────────────────────────────────────────────────────────────────────

class ClipEngine:
    """Image and text encoders running on ONNX Runtime with the best available device."""

    def __init__(self, data_dir: Path, model_id: str, force_cpu: bool = False):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        self.np = _np()
        self.spec = MODELS[model_id]
        self.model_id = model_id
        base = model_dir(data_dir, model_id)

        self.providers = detect_providers(force_cpu)
        self.device = self.providers[0][1]
        self._ort = ort
        self.image_session = self._make_session(base / "visual" / "model.onnx")
        self.text_session = self._make_session(base / "textual" / "model.onnx", text=True)
        self.device = self._active_label(self.image_session)

        self.tokenizer = Tokenizer.from_file(str(base / "textual" / "tokenizer.json"))
        self.pad_id = self.tokenizer.token_to_id("<pad>")
        if self.pad_id is None:
            self.pad_id = 1
        self.tokenizer.enable_truncation(max_length=TEXT_LENGTH)
        self.tokenizer.enable_padding(length=TEXT_LENGTH, pad_id=self.pad_id)
        self.text_dtype = (
            self.np.int64 if "int64" in self.text_session.get_inputs()[0].type else self.np.int32
        )
        self.image_input = self.image_session.get_inputs()[0].name
        self.text_input = self.text_session.get_inputs()[0].name
        self.mean = self.np.array(self.spec["mean"], dtype="float32").reshape(1, 1, 3)
        self.std = self.np.array(self.spec["std"], dtype="float32").reshape(1, 1, 3)
        self._lock = threading.Lock()      # one inference at a time per session
        self._fixed_batch = self._detect_fixed_batch()

    def _make_session(self, path: Path, text: bool = False):
        ort = self._ort
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        errors = []
        for name, _label in self.providers:
            try:
                provider_opts = [name]
                if name == "DmlExecutionProvider":
                    opts.enable_mem_pattern = False
                    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                session = ort.InferenceSession(str(path), opts, providers=provider_opts)
                if name != "CPUExecutionProvider" and name not in session.get_providers():
                    continue
                return session
            except Exception as exc:     # GPU provider unusable (driver, missing CUDA libs, ...)
                errors.append(f"{name}: {exc}")
        raise RuntimeError("Cannot load model: " + "; ".join(errors))

    def _active_label(self, session) -> str:
        active = session.get_providers()[0]
        return dict(_PROVIDER_PREFERENCE).get(active, "CPU")

    def _detect_fixed_batch(self):
        batch = self.image_session.get_inputs()[0].shape[0]
        return batch if isinstance(batch, int) else None

    # -- images --

    def preprocess(self, img: Image.Image):
        """PIL image -> float32 CHW array, following the model's training preprocessing."""
        np = self.np
        size = self.spec["size"]
        img = img.convert("RGB")
        if self.spec["resize"] == "squash":
            img = img.resize((size, size), Image.BICUBIC)
        else:   # shortest side to `size`, then centre crop
            w, h = img.size
            scale = size / min(w, h)
            nw, nh = max(size, round(w * scale)), max(size, round(h * scale))
            img = img.resize((nw, nh), Image.BICUBIC)
            left, top = (nw - size) // 2, (nh - size) // 2
            img = img.crop((left, top, left + size, top + size))
        arr = (np.asarray(img, dtype="float32") / 255.0 - self.mean) / self.std
        return arr.transpose(2, 0, 1)

    def embed_images(self, images: list):
        """Return an (n, dim) L2-normalised float32 array for a list of PIL images."""
        np = self.np
        batch = np.stack([self.preprocess(i) for i in images]).astype("float32")
        chunks = []
        step = self._fixed_batch or len(batch)
        with self._lock:
            for start in range(0, len(batch), step):
                part = batch[start:start + step]
                chunks.append(self.image_session.run(None, {self.image_input: part})[0])
        return self._normalise(np.concatenate(chunks))

    # -- text --

    def embed_text(self, text: str):
        np = self.np
        ids = np.array([self.tokenizer.encode(text).ids], dtype=self.text_dtype)
        with self._lock:
            out = self.text_session.run(None, {self.text_input: ids})[0]
        return self._normalise(out)[0]

    def _normalise(self, vecs):
        np = self.np
        vecs = np.asarray(vecs, dtype="float32")
        norms = np.linalg.norm(vecs, axis=1, keepdims=True)
        return vecs / np.maximum(norms, 1e-12)


def load_image_for_embedding(path: str, target: int) -> Image.Image:
    """Decode a photo cheaply (JPEG draft mode) and honour its EXIF orientation."""
    with Image.open(path) as img:
        try:
            img.draft("RGB", (target * 2, target * 2))
        except Exception:
            pass
        img.load()
        img = ImageOps.exif_transpose(img)
        if img.mode != "RGB":
            img = img.convert("RGB")
        img.thumbnail((target * 2, target * 2), Image.BILINEAR)
        return img.copy()


# ── Tag suggestion classifier ────────────────────────────────────────────────────────────────────

def fit_logreg(pos, unlabeled, rejected, l2: float = 0.05, iters: int = 250):
    """Weighted, L2-regularised logistic regression (Adam). Returns a scoring function.

    `pos` are photos with the tag, `unlabeled` photos without it (most are true negatives, but some
    just were not tagged yet, so they are down-weighted) and `rejected` photos the user explicitly
    refused for this tag (hard negatives, weighted like positives).
    """
    np = _np()
    X = np.vstack([a for a in (pos, unlabeled, rejected) if len(a)]).astype("float32")
    y = np.concatenate([np.ones(len(pos)), np.zeros(len(unlabeled) + len(rejected))]).astype("float32")
    w = np.concatenate([
        np.full(len(pos), 1.0 / len(pos)),
        np.full(len(unlabeled), 0.7 / max(len(unlabeled), 1)),
        np.full(len(rejected), 1.0 / len(pos)),
    ]).astype("float32")
    w /= w.sum()
    mu = X.mean(axis=0)
    sd = X.std(axis=0)
    sd = np.where(sd < 1e-6, 1.0, sd)
    Z = (X - mu) / sd
    wt = np.zeros(Z.shape[1], dtype="float32")
    bias = np.float32(0.0)
    m_w, v_w = np.zeros_like(wt), np.zeros_like(wt)
    m_b = v_b = 0.0
    lr, b1, b2 = 0.05, 0.9, 0.999
    for step in range(1, iters + 1):
        p = 1.0 / (1.0 + np.exp(-np.clip(Z @ wt + bias, -30, 30)))
        err = (p - y) * w
        g_w = Z.T @ err + l2 * wt / len(wt)
        g_b = float(err.sum())
        m_w = b1 * m_w + (1 - b1) * g_w
        v_w = b2 * v_w + (1 - b2) * g_w * g_w
        m_b = b1 * m_b + (1 - b1) * g_b
        v_b = b2 * v_b + (1 - b2) * g_b * g_b
        c1, c2 = 1 - b1 ** step, 1 - b2 ** step
        wt = wt - lr * (m_w / c1) / (np.sqrt(v_w / c2) + 1e-8)
        bias = np.float32(bias - lr * (m_b / c1) / (np.sqrt(v_b / c2) + 1e-8))

    def score(vectors):
        zz = (np.asarray(vectors, dtype="float32") - mu) / sd
        return 1.0 / (1.0 + np.exp(-np.clip(zz @ wt + bias, -30, 30)))
    return score


# ── Service: index, search, status ───────────────────────────────────────────────────────────────

class AIService:
    """Owns the embedding table, the background indexer and the in-memory search matrix."""

    BATCH = 16
    DECODE_WORKERS = 4
    SEARCH_MIN_SCORE_MARGIN = 0.0

    def __init__(self, photo_app):
        self.app = photo_app
        self.lock = threading.RLock()
        self.engine = None
        self.engine_error = ""
        self.state = "idle"          # idle | downloading | loading | indexing | error
        self.progress = {"done": 0, "total": 0}
        self.message = ""
        self.stop_flag = threading.Event()
        self.thread = None
        self._matrix = None          # (model_id, paths list, float16 matrix, path->row)
        self._init_db()
        self.faces = None
        try:
            import photo_cull_faces
            if photo_cull_faces.available():
                self.faces = photo_cull_faces.FaceService(photo_app)
        except ImportError:
            pass
        settings = self.app._get_settings()
        self.model_id = settings.get("ai.model") or ""
        self.force_cpu = settings.get("ai.cpu") == "1"
        self._available = None
        self._providers = None

    # -- storage --

    def _init_db(self):
        with self.app._connect() as con:
            con.execute(
                "CREATE TABLE IF NOT EXISTS embeddings "
                "(path TEXT NOT NULL, model TEXT NOT NULL, mtime REAL, vec BLOB NOT NULL, "
                "PRIMARY KEY (path, model))"
            )

    def available(self) -> bool:
        if self._available is None:
            try:
                import onnxruntime  # noqa: F401
                import numpy  # noqa: F401
                import tokenizers  # noqa: F401
                self._available = True
                self._providers = detect_providers(self.force_cpu)
            except Exception as exc:
                self._available = False
                self.engine_error = f"AI runtime not available: {exc}"
        return self._available

    def current_model(self) -> str:
        if self.model_id in MODELS:
            return self.model_id
        return default_model_id(self._providers or [("CPUExecutionProvider", "CPU")])

    def indexed_count(self, model_id: str = "") -> int:
        with self.app._connect() as con:
            return con.execute(
                "SELECT COUNT(*) FROM embeddings WHERE model = ?", (model_id or self.current_model(),)
            ).fetchone()[0]

    def status(self) -> dict:
        info = {"edition": EDITION, "available": self.available(), "faces": self.faces is not None,
                "state": self.state,
                "message": self.message, "progress": dict(self.progress), "error": self.engine_error}
        if not info["available"]:
            return info
        model = self.current_model()
        info.update({
            "model": model,
            "modelLabel": MODELS[model]["label"],
            "models": [{"id": k, "label": v["label"]} for k, v in MODELS.items()],
            "modelReady": model_ready(self.app.data_dir, model),
            "device": self.engine.device if self.engine else self._providers[0][1],
            "forceCpu": self.force_cpu,
            "indexed": self.indexed_count(model),
        })
        return info

    def configure(self, model_id: str = "", force_cpu=None):
        with self.lock:
            if self.state in ("downloading", "loading", "indexing"):
                raise ValueError("Stop the running job first")
            values = {}
            if model_id:
                if model_id not in MODELS:
                    raise ValueError("Unknown model")
                self.model_id = model_id
                values["ai.model"] = model_id
            if force_cpu is not None:
                self.force_cpu = bool(force_cpu)
                values["ai.cpu"] = "1" if self.force_cpu else "0"
                self._providers = detect_providers(self.force_cpu)
            if values:
                self.app._save_settings(values)
            self.engine = None
            self._matrix = None

    # -- background job --

    def start_indexing(self, root: Path):
        """Index every photo under `root` (relative keys stay relative to base_dir)."""
        if not self.available():
            raise ValueError(self.engine_error)
        with self.lock:
            if self.state in ("downloading", "loading", "indexing"):
                return
            self.stop_flag.clear()
            self.state = "loading"
            self.message = "Starting..."
            self.progress = {"done": 0, "total": 0}
            self.thread = threading.Thread(
                target=self._run_index, args=(root,), name="ai-index", daemon=True
            )
            self.thread.start()

    def stop(self):
        self.stop_flag.set()

    def _fail(self, message: str):
        cherrypy.log(f"AI error: {message}")
        self.state = "error"
        self.engine_error = message
        self.message = message

    def _ensure_engine(self):
        model = self.current_model()
        if self.engine is not None and self.engine.model_id == model:
            return self.engine
        if not model_ready(self.app.data_dir, model):
            self.state = "downloading"
            self.message = "Downloading model..."
            download_model(
                self.app.data_dir, model,
                progress=lambda d, t: self.progress.update(done=d, total=t),
                cancelled=self.stop_flag.is_set,
            )
        self.state = "loading"
        self.message = "Loading model..."
        self.engine = ClipEngine(self.app.data_dir, model, self.force_cpu)
        return self.engine

    def _run_index(self, root: Path):
        try:
            engine = self._ensure_engine()
            entries = self.app._list_images(root, True)
            model = engine.model_id
            with self.app._connect() as con:
                known = dict(con.execute("SELECT path, mtime FROM embeddings WHERE model = ?", (model,)))
            todo = []
            for abs_str, key, _name, _dir in entries:
                try:
                    mtime = os.stat(abs_str).st_mtime
                except OSError:
                    continue
                if known.get(key) != mtime:
                    todo.append((abs_str, key, mtime))
            self.state = "indexing"
            self.progress = {"done": 0, "total": len(todo)}
            self.message = f"Indexing on {engine.device}"
            target = engine.spec["size"]

            def load(item):
                try:
                    return item, load_image_for_embedding(item[0], target)
                except Exception as exc:
                    cherrypy.log(f"AI index: cannot read {item[0]}: {exc}")
                    return item, None

            np = engine.np
            window = self.DECODE_WORKERS * 4        # photos decoded ahead of the encoder
            pending = deque()
            commit_every = 16
            with ThreadPoolExecutor(max_workers=self.DECODE_WORKERS) as pool, \
                    self.app._connect() as con:
                feed = iter(todo)

                def refill():
                    while len(pending) < window:
                        item = next(feed, None)
                        if item is None:
                            return
                        pending.append(pool.submit(load, item))

                refill()
                batch_items, batch_imgs, since_commit = [], [], 0

                def flush():
                    nonlocal batch_items, batch_imgs, since_commit
                    if not batch_items:
                        return
                    vecs = engine.embed_images(batch_imgs).astype(np.float16)
                    con.executemany(
                        "INSERT INTO embeddings (path, model, mtime, vec) VALUES (?, ?, ?, ?) "
                        "ON CONFLICT(path, model) DO UPDATE SET mtime = excluded.mtime, vec = excluded.vec",
                        [(it[1], model, it[2], v.tobytes()) for it, v in zip(batch_items, vecs)],
                    )
                    since_commit += len(batch_items)
                    batch_items, batch_imgs = [], []
                    if since_commit >= commit_every:
                        con.commit()
                        since_commit = 0

                while pending and not self.stop_flag.is_set():
                    item, img = pending.popleft().result()
                    refill()
                    self.progress["done"] += 1
                    if img is None:
                        continue
                    batch_items.append(item)
                    batch_imgs.append(img)
                    if len(batch_items) >= self.BATCH:
                        flush()
                flush()
                con.commit()
                for fut in pending:
                    fut.cancel()
            self._matrix = None
            self.state = "idle"
            self.message = "Stopped" if self.stop_flag.is_set() else "Done"
        except Exception as exc:
            self._fail(str(exc))

    # -- search --

    def _load_matrix(self, model: str):
        cached = self._matrix
        if cached and cached[0] == model:
            return cached
        np = _np()
        with self.app._connect() as con:
            rows = con.execute("SELECT path, vec FROM embeddings WHERE model = ?", (model,)).fetchall()
        paths = [r[0] for r in rows]
        dim = MODELS[model]["dim"]
        matrix = (np.frombuffer(b"".join(r[1] for r in rows), dtype=np.float16).reshape(-1, dim)
                  if rows else np.zeros((0, dim), dtype=np.float16))
        self._matrix = (model, paths, matrix, {p: i for i, p in enumerate(paths)})
        return self._matrix

    def _rank(self, query_vec, allowed: set | None, limit: int, exclude: str = ""):
        np = _np()
        model, paths, matrix, _index = self._load_matrix(self.current_model())
        if not paths:
            return []
        scores = np.empty(len(paths), dtype="float32")
        for start in range(0, len(paths), 20000):
            scores[start:start + 20000] = matrix[start:start + 20000].astype("float32") @ query_vec
        if allowed is not None:
            mask = np.fromiter((p in allowed for p in paths), dtype=bool, count=len(paths))
            scores = np.where(mask, scores, -np.inf)
        if exclude and exclude in _index:
            scores[_index[exclude]] = -np.inf
        count = min(limit, int(np.isfinite(scores).sum()))
        if count <= 0:
            return []
        top = np.argpartition(-scores, count - 1)[:count]
        top = top[np.argsort(-scores[top])]
        return [(paths[i], float(scores[i])) for i in top]

    def search_text(self, query: str, allowed: set | None, limit: int):
        engine = self._ensure_engine_for_query()
        return self._rank(engine.embed_text(query), allowed, limit)

    def search_similar(self, key: str, allowed: set | None, limit: int):
        np = _np()
        _model, _paths, matrix, index = self._load_matrix(self.current_model())
        if key not in index:
            raise ValueError("This photo is not indexed yet")
        vec = matrix[index[key]].astype("float32")
        # The photo itself leads the results, whatever the scope, so the list starts from it.
        ranked = self._rank(vec / max(float(np.linalg.norm(vec)), 1e-12), allowed, limit - 1, exclude=key)
        return [(key, 1.0)] + ranked

    # -- tag suggestions --

    SUGGEST_MIN_POSITIVES = 3
    SUGGEST_NEG_SAMPLE = 4000        # unlabeled photos used to train each model
    SUGGEST_THRESHOLD = 0.5

    def _tag_scores(self, tag: str, allowed: set | None):
        """Probability that each candidate photo belongs to `tag`: [(path, p)], best first.

        Candidates are indexed photos in `allowed` that neither have the tag nor were rejected for
        it. The unlabeled photos are split in two folds and scored by the model trained on the other
        fold, so a photo is never scored by a model that was told it is a negative.
        """
        np = _np()
        model, paths, matrix, index = self._load_matrix(self.current_model())
        with self.app._connect() as con:
            tagged = [r[0] for r in con.execute("SELECT path FROM image_tags WHERE tag = ?", (tag,))]
            rejected = [r[0] for r in con.execute("SELECT path FROM tag_rejections WHERE tag = ?", (tag,))]
        pos = np.array(sorted({index[p] for p in tagged if p in index}), dtype=int)
        if len(pos) < self.SUGGEST_MIN_POSITIVES:
            raise ValueError(
                f"Tag '{tag}' needs at least {self.SUGGEST_MIN_POSITIVES} indexed photos "
                f"(it has {len(pos)})"
            )
        known = np.zeros(len(paths), dtype=bool)
        known[pos] = True
        rej = np.array(sorted({index[p] for p in rejected if p in index} - set(pos.tolist())), dtype=int)
        known[rej] = True
        unlabeled = np.flatnonzero(~known)
        if len(unlabeled) == 0:
            return []
        rng = np.random.default_rng(0)
        order = rng.permutation(unlabeled)
        f32 = lambda idx: matrix[idx].astype("float32")      # noqa: E731
        if len(unlabeled) < 20:
            folds = [(order, order)]
        else:
            folds = [(order[0::2], order[1::2]), (order[1::2], order[0::2])]
        scores = np.full(len(paths), -1.0, dtype="float32")
        for train_idx, score_idx in folds:
            fn = fit_logreg(f32(pos), f32(train_idx[: self.SUGGEST_NEG_SAMPLE]), f32(rej) if len(rej) else f32(pos)[:0])
            for start in range(0, len(score_idx), 20000):
                chunk = score_idx[start:start + 20000]
                scores[chunk] = fn(f32(chunk))
        out = []
        for i in np.argsort(-scores):
            if scores[i] < 0:
                break
            if allowed is None or paths[i] in allowed:
                out.append((paths[i], float(scores[i])))
        return out

    def suggest_tag(self, tag: str, allowed: set | None, limit: int):
        return self._tag_scores(tag, allowed)[:limit]

    def suggest_summary(self, allowed: set | None):
        """For every tag: how many photos it has and how many likely candidates are in scope."""
        with self.app._connect() as con:
            tags = [r[0] for r in con.execute("SELECT name FROM tags ORDER BY position, name")]
            counts = dict(con.execute("SELECT tag, COUNT(*) FROM image_tags GROUP BY tag"))
        result = []
        for tag in tags:
            entry = {"tag": tag, "photos": counts.get(tag, 0), "candidates": None}
            try:
                ranked = self._tag_scores(tag, allowed)
                entry["candidates"] = sum(1 for _p, s in ranked if s >= self.SUGGEST_THRESHOLD)
            except ValueError:
                pass            # too few examples
            result.append(entry)
        return result

    def reject_tag(self, keys: list, tag: str):
        with self.app._connect() as con:
            con.executemany(
                "INSERT OR IGNORE INTO tag_rejections (path, tag) VALUES (?, ?)", [(k, tag) for k in keys]
            )

    def _ensure_engine_for_query(self):
        with self.lock:
            if self.state in ("downloading",):
                raise ValueError("Model is still downloading")
            if self.engine is not None and self.engine.model_id == self.current_model():
                return self.engine
            if not model_ready(self.app.data_dir, self.current_model()):
                raise ValueError("Model not installed: build the index first")
            self.engine = ClipEngine(self.app.data_dir, self.current_model(), self.force_cpu)
            return self.engine
