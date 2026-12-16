"""
Face recognition for Photo Cull (AI edition), built on OpenCV only:

* YuNet detects faces, SFace turns each face into a 128-d vector (both Apache-2.0, from the
  OpenCV model zoo, a few tens of MB in total, run on the CPU through cv2.dnn).
* Faces are stored in SQLite, clustered into anonymous groups, and the user names the groups to
  create profiles ("people"). Unassigned faces are matched against the confirmed faces of every
  profile; those automatic matches stay flagged until the user verifies them.
"""

import os
import sqlite3
import threading
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import cherrypy
from PIL import Image, ImageOps

HF_BASE = "https://huggingface.co/{repo}/resolve/main/{file}"
MODEL_FILES = {
    "face_detection_yunet_2023mar.onnx": ("opencv/face_detection_yunet", 232_589),
    "face_recognition_sface_2021dec.onnx": ("opencv/face_recognition_sface", 38_696_353),
}
DETECTOR, RECOGNIZER = list(MODEL_FILES)

DETECT_SIZE = 1280          # long edge of the image handed to the detector
MIN_FACE_PX = 24            # smaller faces (at DETECT_SIZE) are too blurry to recognise
MIN_SCORE = 0.8
MATCH_THRESHOLD = 0.40      # cosine similarity to a profile's confirmed faces for an automatic match
CLUSTER_THRESHOLD = 0.40    # cosine similarity to a group's centroid to join it (SFace: same person >= 0.363)
CROP_SIZE = 112


def available() -> bool:
    try:
        import cv2
        import numpy  # noqa: F401
        return hasattr(cv2, "FaceDetectorYN") and hasattr(cv2, "FaceRecognizerSF")
    except Exception:
        return False


def models_ready(data_dir: Path) -> bool:
    base = Path(data_dir) / ".models" / "faces"
    for name, (_repo, size) in MODEL_FILES.items():
        try:
            if (base / name).stat().st_size != size:
                return False
        except OSError:
            return False
    return True


def download_models(data_dir: Path, progress=None, cancelled=lambda: False):
    base = Path(data_dir) / ".models" / "faces"
    base.mkdir(parents=True, exist_ok=True)
    total = sum(size for _r, size in MODEL_FILES.values())
    done = 0
    for name, (repo, size) in MODEL_FILES.items():
        dest = base / name
        if dest.is_file() and dest.stat().st_size == size:
            done += size
            continue
        tmp = dest.with_suffix(dest.suffix + ".part")
        req = urllib.request.Request(HF_BASE.format(repo=repo, file=name), headers={"User-Agent": "photo-cull"})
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


def load_for_faces(path: str) -> Image.Image:
    """Decode a photo cheaply, upright, with its long edge at most DETECT_SIZE."""
    with Image.open(path) as img:
        try:
            img.draft("RGB", (DETECT_SIZE, DETECT_SIZE))
        except Exception:
            pass
        img.load()
        img = ImageOps.exif_transpose(img)
        if img.mode != "RGB":
            img = img.convert("RGB")
        img.thumbnail((DETECT_SIZE, DETECT_SIZE), Image.BILINEAR)
        return img.copy()


def lower_thread_priority():
    """Run the calling worker thread below normal priority so the UI stays responsive."""
    try:
        if os.name == "nt":
            import ctypes
            kernel = ctypes.windll.kernel32
            kernel.SetThreadPriority(kernel.GetCurrentThread(), -1)      # BELOW_NORMAL
        else:
            os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
    except Exception:
        pass


class FaceEngine:
    """YuNet detector + SFace recogniser. Not thread-safe: use one instance per thread."""

    def __init__(self, model_dir: Path):
        import cv2
        import numpy
        self.cv2, self.np = cv2, numpy
        self.detector = cv2.FaceDetectorYN.create(
            str(Path(model_dir) / DETECTOR), "", (320, 320), MIN_SCORE, 0.3, 5000
        )
        self.recognizer = cv2.FaceRecognizerSF.create(str(Path(model_dir) / RECOGNIZER), "")

    def process(self, img: Image.Image) -> list:
        """Return [(x, y, w, h, score, vec128)] with the box normalised to the image size."""
        np = self.np
        rgb = np.asarray(img.convert("RGB"))
        bgr = np.ascontiguousarray(rgb[:, :, ::-1])
        height, width = bgr.shape[:2]
        self.detector.setInputSize((width, height))
        _ok, found = self.detector.detect(bgr)
        out = []
        if found is None:
            return out
        for row in found:
            x, y, w, h = (float(v) for v in row[:4])
            if min(w, h) < MIN_FACE_PX:
                continue
            vec = self.recognizer.feature(self.recognizer.alignCrop(bgr, row)).ravel().astype("float32")
            norm = float(np.linalg.norm(vec))
            if norm < 1e-9:
                continue
            x0, y0 = max(0.0, x), max(0.0, y)
            x1, y1 = min(float(width), x + w), min(float(height), y + h)
            out.append((x0 / width, y0 / height, (x1 - x0) / width, (y1 - y0) / height,
                        float(row[14]), vec / norm))
        return out


def leader_cluster(vectors, threshold: float, batch: int = 512):
    """Greedy leader clustering by cosine similarity (unit vectors). Returns an int label per row.

    Rows join the nearest existing centroid when similar enough, otherwise start a new cluster
    (together with the similar rows of their batch). A final pass reassigns every row to its
    nearest centroid. Cost is rows x clusters, fine for hundreds of thousands of faces.
    """
    import numpy as np
    n = len(vectors)
    labels = np.full(n, -1, dtype=np.int64)
    if n == 0:
        return labels
    dim = vectors.shape[1]
    sums = np.zeros((0, dim), dtype="float32")

    def centroids():
        norms = np.linalg.norm(sums, axis=1, keepdims=True)
        return sums / np.maximum(norms, 1e-12)

    for start in range(0, n, batch):
        block = vectors[start:start + batch]
        assigned = np.full(len(block), -1, dtype=np.int64)
        if len(sums):
            sim = block @ centroids().T
            best = sim.argmax(axis=1)
            ok = sim[np.arange(len(block)), best] >= threshold
            assigned[ok] = best[ok]
            if ok.any():
                np.add.at(sums, assigned[ok], block[ok])
        rest = np.flatnonzero(assigned < 0)
        if len(rest):
            local = block[rest] @ block[rest].T >= threshold
            new_rows = []
            for k in range(len(rest)):
                if assigned[rest[k]] >= 0:
                    continue
                members = rest[local[k] & (assigned[rest] < 0)]
                assigned[members] = len(sums) + len(new_rows)
                new_rows.append(block[members].sum(axis=0))
            sums = np.vstack([sums, np.array(new_rows, dtype="float32")])
        labels[start:start + len(block)] = assigned

    cent = centroids()
    for start in range(0, n, 4096):
        sim = vectors[start:start + 4096] @ cent.T
        best = sim.argmax(axis=1)
        keep = sim[np.arange(len(best)), best] >= threshold
        labels[start:start + len(best)] = np.where(keep, best, labels[start:start + len(best)])
    return labels


class FaceService:
    """Face index, profiles ("people") and their review workflow."""

    WORKERS = max(1, min(4, (os.cpu_count() or 2) // 2))   # leave CPU for the UI

    def __init__(self, photo_app):
        self.app = photo_app
        self.lock = threading.RLock()
        self.state = "idle"                 # idle | downloading | indexing | grouping | error
        self.message = ""
        self.progress = {"done": 0, "total": 0}
        self.stop_flag = threading.Event()
        self.thread = None
        self.model_dir = Path(photo_app.data_dir) / ".models" / "faces"
        self.crop_dir = Path(photo_app.data_dir) / ".faces"
        self._local = threading.local()
        self._init_db()

    # -- storage --

    @contextmanager
    def db(self):
        con = self.app._connect()
        try:
            yield con
            con.commit()
        finally:
            con.close()

    def _init_db(self):
        with self.db() as con:
            con.execute("CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)")
            con.execute(
                "CREATE TABLE IF NOT EXISTS faces (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, "
                "x REAL, y REAL, w REAL, h REAL, score REAL, vec BLOB NOT NULL, "
                "person_id INTEGER, confirmed INTEGER NOT NULL DEFAULT 0, cluster INTEGER)"
            )
            con.execute("CREATE INDEX IF NOT EXISTS idx_faces_path ON faces (path)")
            con.execute("CREATE INDEX IF NOT EXISTS idx_faces_person ON faces (person_id)")
            con.execute("CREATE INDEX IF NOT EXISTS idx_faces_cluster ON faces (cluster)")
            con.execute("CREATE TABLE IF NOT EXISTS faces_done (path TEXT PRIMARY KEY, mtime REAL)")
            con.execute(
                "CREATE TABLE IF NOT EXISTS photo_people (path TEXT NOT NULL, person_id INTEGER NOT NULL, "
                "PRIMARY KEY (path, person_id))"
            )
            con.execute(
                "CREATE TABLE IF NOT EXISTS face_rejections (face_id INTEGER NOT NULL, person_id INTEGER NOT NULL, "
                "PRIMARY KEY (face_id, person_id))"
            )

    def status(self) -> dict:
        with self.db() as con:
            faces = con.execute("SELECT COUNT(*) FROM faces").fetchone()[0]
            photos = con.execute("SELECT COUNT(*) FROM faces_done").fetchone()[0]
            people = con.execute("SELECT COUNT(*) FROM people").fetchone()[0]
            groups = con.execute(
                "SELECT COUNT(DISTINCT cluster) FROM faces WHERE person_id IS NULL AND cluster IS NOT NULL"
            ).fetchone()[0]
            to_check = con.execute("SELECT COUNT(*) FROM faces WHERE person_id IS NOT NULL AND confirmed = 0").fetchone()[0]
        return {
            "state": self.state, "message": self.message, "progress": dict(self.progress),
            "modelsReady": models_ready(self.app.data_dir),
            "faces": faces, "photos": photos, "people": people, "groups": groups, "toCheck": to_check,
        }

    # -- indexing job --

    def busy(self) -> bool:
        return self.state in ("downloading", "indexing", "grouping")

    def start_indexing(self, root: Path):
        with self.lock:
            if self.busy():
                return
            self.stop_flag.clear()
            self.state = "downloading" if not models_ready(self.app.data_dir) else "indexing"
            self.message = "Starting..."
            self.progress = {"done": 0, "total": 0}
            self.thread = threading.Thread(target=self._run_index, args=(root,), name="faces-index", daemon=True)
            self.thread.start()

    def start_grouping(self):
        with self.lock:
            if self.busy():
                return
            self.stop_flag.clear()
            self.state = "grouping"
            self.message = "Grouping faces..."
            self.thread = threading.Thread(target=self._run_group, name="faces-group", daemon=True)
            self.thread.start()

    def stop(self):
        self.stop_flag.set()

    def _fail(self, message: str):
        cherrypy.log(f"Faces error: {message}")
        self.state = "error"
        self.message = message

    def _ensure_models(self):
        if not models_ready(self.app.data_dir):
            self.state = "downloading"
            self.message = "Downloading face models..."
            download_models(self.app.data_dir, lambda d, t: self.progress.update(done=d, total=t), self.stop_flag.is_set)

    def _make_engine(self):
        return FaceEngine(self.model_dir)

    def _engine(self):
        engine = getattr(self._local, "engine", None)
        if engine is None:
            engine = self._local.engine = self._make_engine()
        return engine

    def _detect(self, item):
        try:
            return item, self._engine().process(load_for_faces(item[0]))
        except Exception as exc:
            cherrypy.log(f"Faces: cannot process {item[0]}: {exc}")
            return item, None

    def _run_index(self, root: Path):
        try:
            self._ensure_models()
            entries = self.app._list_images(root, True)
            with self.db() as con:
                done = dict(con.execute("SELECT path, mtime FROM faces_done"))
            todo = []
            for abs_str, key, _name, _dir in entries:
                try:
                    mtime = os.stat(abs_str).st_mtime
                except OSError:
                    continue
                if done.get(key) != mtime:
                    todo.append((abs_str, key, mtime))
            self.state = "indexing"
            self.message = "Detecting faces"
            self.progress = {"done": 0, "total": len(todo)}
            window = self.WORKERS * 4
            pending = deque()
            feed = iter(todo)
            with ThreadPoolExecutor(max_workers=self.WORKERS, initializer=lower_thread_priority) as pool, self.db() as con:
                def refill():
                    while len(pending) < window:
                        item = next(feed, None)
                        if item is None:
                            return
                        pending.append(pool.submit(self._detect, item))
                refill()
                written = 0
                while pending and not self.stop_flag.is_set():
                    item, faces = pending.popleft().result()
                    refill()
                    self.progress["done"] += 1
                    if faces is None:
                        continue
                    self._store(con, item[1], item[2], faces)
                    written += 1
                    if written % 8 == 0:
                        con.commit()
                con.commit()
                for fut in pending:
                    fut.cancel()
            if self.stop_flag.is_set():
                self.state, self.message = "idle", "Stopped"
                return
            self.state, self.message = "grouping", "Grouping faces..."
            self.regroup()
            self.state, self.message = "idle", "Done"
        except Exception as exc:
            self._fail(str(exc))

    @staticmethod
    def _store(con, key: str, mtime: float, faces: list):
        con.execute("DELETE FROM face_rejections WHERE face_id IN (SELECT id FROM faces WHERE path = ?)", (key,))
        con.execute("DELETE FROM faces WHERE path = ?", (key,))
        con.executemany(
            "INSERT INTO faces (path, x, y, w, h, score, vec) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [(key, x, y, w, h, score, vec.astype("float32").tobytes()) for x, y, w, h, score, vec in faces],
        )
        con.execute("INSERT OR REPLACE INTO faces_done (path, mtime) VALUES (?, ?)", (key, mtime))

    def _run_group(self):
        try:
            self.regroup()
            self.state, self.message = "idle", "Done"
        except Exception as exc:
            self._fail(str(exc))

    # -- matching and grouping --

    def _load_vectors(self, con, where: str, args=()):
        import numpy as np
        rows = con.execute(f"SELECT id, person_id, vec FROM faces WHERE {where}", args).fetchall()
        ids = np.array([r[0] for r in rows], dtype=np.int64)
        persons = np.array([r[1] if r[1] is not None else -1 for r in rows], dtype=np.int64)
        vecs = (np.frombuffer(b"".join(r[2] for r in rows), dtype="float32").reshape(len(rows), -1).copy()
                if rows else np.zeros((0, 128), dtype="float32"))
        return ids, persons, vecs

    def _match_updates(self, con, include_auto: bool = False):
        """(person_id, face_id) pairs for faces that resemble a profile's confirmed faces."""
        import numpy as np
        _cid, cpersons, cvecs = self._load_vectors(con, "confirmed = 1 AND person_id IS NOT NULL")
        if len(cvecs) == 0:
            return []
        ids, _p, vecs = self._load_vectors(con, "person_id IS NULL OR confirmed = 0" if include_auto else "person_id IS NULL")
        if len(ids) == 0:
            return []
        people = sorted(set(cpersons.tolist()))
        rejected = {}
        for fid, pid in con.execute("SELECT face_id, person_id FROM face_rejections"):
            rejected.setdefault(fid, set()).add(pid)
        sim = np.full((len(ids), len(people)), -1.0, dtype="float32")
        for column, pid in enumerate(people):
            members = cvecs[cpersons == pid]
            for start in range(0, len(ids), 20000):
                sim[start:start + 20000, column] = (vecs[start:start + 20000] @ members.T).max(axis=1)
        column_of = {pid: c for c, pid in enumerate(people)}
        for row, fid in enumerate(ids.tolist()):
            for pid in rejected.get(fid, ()):
                if pid in column_of:
                    sim[row, column_of[pid]] = -1.0
        best = sim.argmax(axis=1)
        hit = sim[np.arange(len(ids)), best] >= MATCH_THRESHOLD
        return [(int(people[best[r]]), int(ids[r])) for r in np.flatnonzero(hit)]

    _MATCH_SQL = "UPDATE faces SET person_id = ?, confirmed = 0, cluster = NULL WHERE id = ? AND confirmed = 0"

    def rematch(self, con=None):
        """Give unassigned faces to the profile they resemble (flagged as unconfirmed)."""
        if con is None:
            with self.db() as own:
                return self.rematch(own)
        updates = self._match_updates(con)
        con.executemany(self._MATCH_SQL, updates)
        return len(updates)

    def regroup(self):
        """Recompute every automatic decision: profile matches first, then groups of the rest.

        All the heavy work reads only; the database is written in one short transaction at
        the end so the UI's own writes (tags, ratings) are never blocked for long."""
        import numpy as np
        with self.db() as con:
            matches = self._match_updates(con, include_auto=True)
            matched = {fid for _pid, fid in matches}
            ids, _p, vecs = self._load_vectors(con, "person_id IS NULL OR confirmed = 0")
            keep = np.array([i for i, fid in enumerate(ids.tolist()) if fid not in matched], dtype=np.int64)
            ids, vecs = ids[keep], vecs[keep]
            labels = leader_cluster(vecs, CLUSTER_THRESHOLD)
            counts = np.bincount(labels, minlength=labels.max() + 1 if len(labels) else 0)
            order = np.argsort(-counts, kind="stable")
            rank = {int(label): n + 1 for n, label in enumerate(order) if counts[label] >= 2}
            clusters = [(rank[int(lab)], int(fid)) for fid, lab in zip(ids, labels) if int(lab) in rank]
            con.execute("UPDATE faces SET person_id = NULL, cluster = NULL WHERE confirmed = 0")
            con.executemany(self._MATCH_SQL, matches)
            con.executemany("UPDATE faces SET cluster = ? WHERE id = ? AND confirmed = 0 AND person_id IS NULL", clusters)

    # -- queries for the UI --

    def people(self) -> list:
        with self.db() as con:
            rows = con.execute(
                "SELECT p.id, p.name, COUNT(f.id), COUNT(DISTINCT f.path), "
                "COALESCE(SUM(CASE WHEN f.confirmed = 0 THEN 1 ELSE 0 END), 0), "
                "(SELECT id FROM faces WHERE person_id = p.id ORDER BY confirmed DESC, score * w * h DESC LIMIT 1) "
                "FROM people p LEFT JOIN faces f ON f.person_id = p.id GROUP BY p.id ORDER BY p.name COLLATE NOCASE"
            ).fetchall()
            both = dict(con.execute(
                "SELECT person_id, COUNT(DISTINCT path) FROM ("
                "SELECT person_id, path FROM faces WHERE person_id IS NOT NULL "
                "UNION SELECT person_id, path FROM photo_people) GROUP BY person_id").fetchall())
        return [{"id": r[0], "name": r[1], "faces": r[2], "photos": both.get(r[0], 0), "toCheck": r[4], "sample": r[5]}
                for r in rows]

    def groups(self, limit: int = 40, per_group: int = 8) -> list:
        with self.db() as con:
            sizes = con.execute(
                "SELECT cluster, COUNT(*) FROM faces WHERE person_id IS NULL AND cluster IS NOT NULL "
                "GROUP BY cluster ORDER BY COUNT(*) DESC LIMIT ?", (limit,)
            ).fetchall()
            result = []
            for cluster, size in sizes:
                ids = [r[0] for r in con.execute(
                    "SELECT id FROM faces WHERE cluster = ? AND person_id IS NULL ORDER BY score * w * h DESC LIMIT ?",
                    (cluster, per_group))]
                result.append({"cluster": cluster, "size": size, "faces": ids})
        return result

    def faces_of(self, person_id: int, offset: int = 0, limit: int = 120, view: str = "all") -> list:
        """Faces of a profile. view: 'all', 'candidates' (not yet checked by the user), 'accepted' (confirmed by the user) or 'rejected' (faces the
        user said are not this person; 'person' tells who they are now, if anybody)."""
        with self.db() as con:
            if view == "rejected":
                rows = con.execute(
                    "SELECT f.id, f.path, f.confirmed, p.name FROM face_rejections r JOIN faces f ON f.id = r.face_id "
                    "LEFT JOIN people p ON p.id = f.person_id WHERE r.person_id = ? "
                    "ORDER BY f.score * f.w * f.h DESC LIMIT ? OFFSET ?", (person_id, limit, offset)
                ).fetchall()
                return [{"id": r[0], "path": r[1].replace("\\", "/"), "confirmed": bool(r[2]), "person": r[3]} for r in rows]
            rows = con.execute(
                "SELECT id, path, confirmed FROM faces WHERE person_id = ? "
                + ("AND confirmed = 1 " if view == "accepted" else "AND confirmed = 0 " if view == "candidates" else "")
                + "ORDER BY confirmed ASC, score * w * h DESC LIMIT ? OFFSET ?", (person_id, limit, offset)
            ).fetchall()
        return [{"id": r[0], "path": r[1].replace("\\", "/"), "confirmed": bool(r[2])} for r in rows]

    def restore(self, face_ids: list, person_id: int, confirmed_ids: list):
        """Undo 'not this person': give the faces back to the profile, confirmed or not as they were."""
        confirmed = {int(i) for i in confirmed_ids}
        with self.db() as con:
            if not con.execute("SELECT 1 FROM people WHERE id = ?", (person_id,)).fetchone():
                raise ValueError("That profile no longer exists")
            for fid in (int(i) for i in face_ids):
                con.execute("UPDATE faces SET person_id = ?, confirmed = ?, cluster = NULL WHERE id = ?",
                            (person_id, 1 if fid in confirmed else 0, fid))
                con.execute("DELETE FROM face_rejections WHERE face_id = ? AND person_id = ?", (fid, person_id))

    def forget_rejection(self, face_ids: list, person_id: int):
        """Take faces off a profile's 'not this person' list, so they can be matched to it again."""
        with self.db() as con:
            con.executemany("DELETE FROM face_rejections WHERE face_id = ? AND person_id = ?",
                            [(int(i), person_id) for i in face_ids])

    def faces_in_photo(self, path: str) -> dict:
        """Every face of one photo, left to right, with who it is (if known), plus the people
        marked in the photo without a face. Detects on the fly when the photo was never scanned."""
        path = str(path)
        self._detect_missing([path])
        both = (path, path.replace("/", "\\"))
        with self.db() as con:
            rows = con.execute(
                "SELECT f.id, f.x, f.y, f.w, f.h, f.confirmed, p.id, p.name FROM faces f "
                "LEFT JOIN people p ON p.id = f.person_id WHERE f.path IN (?, ?) ORDER BY f.x", both).fetchall()
            marked = con.execute(
                "SELECT DISTINCT p.id, p.name FROM photo_people m JOIN people p ON p.id = m.person_id "
                "WHERE m.path IN (?, ?) ORDER BY p.name COLLATE NOCASE", both).fetchall()
        return {
            "faces": [{"id": r[0], "x": r[1], "y": r[2], "w": r[3], "h": r[4], "confirmed": bool(r[5]),
                       "personId": r[6], "person": r[7]} for r in rows],
            "marked": [{"personId": r[0], "person": r[1]} for r in marked],
        }

    def mark_photos(self, paths: list, person_id=None, name: str = "") -> dict:
        """Say that a person is in these photos although no face shows (seen from behind, face
        covered...). Other faces in the photos are irrelevant and left untouched."""
        with self.db() as con:
            pid = self._person_id(con, person_id, name)
            pname = con.execute("SELECT name FROM people WHERE id = ?", (pid,)).fetchone()[0]
            keys = [str(p).replace("/", os.sep) for p in dict.fromkeys(paths)]
            con.executemany("INSERT OR IGNORE INTO photo_people (path, person_id) VALUES (?, ?)", [(k, pid) for k in keys])
        return {"personId": pid, "name": pname, "paths": [str(p) for p in dict.fromkeys(paths)]}

    def unmark_photos(self, paths: list, person_id: int):
        with self.db() as con:
            for path in dict.fromkeys(str(p) for p in paths):
                con.execute("DELETE FROM photo_people WHERE person_id = ? AND path IN (?, ?)",
                            (person_id, path, path.replace("/", "\\")))

    def people_by_path(self) -> dict:
        with self.db() as con:
            rows = con.execute(
                "SELECT f.path, p.name FROM faces f JOIN people p ON p.id = f.person_id GROUP BY f.path, p.id "
                "UNION SELECT m.path, p.name FROM photo_people m JOIN people p ON p.id = m.person_id"
            ).fetchall()
        result = {}
        for path, name in rows:
            result.setdefault(path, []).append(name)
        for names in result.values():
            names.sort(key=str.lower)
        return result

    # -- profile editing --

    def _person_id(self, con, person_id, name: str) -> int:
        name = (name or "").strip()
        if name:
            if len(name) > 40:
                raise ValueError("Name must be at most 40 characters")
            row = con.execute("SELECT id FROM people WHERE name = ? COLLATE NOCASE", (name,)).fetchone()
            if row:
                return row[0]
            return con.execute("INSERT INTO people (name) VALUES (?)", (name,)).lastrowid
        if person_id is not None and con.execute("SELECT 1 FROM people WHERE id = ?", (person_id,)).fetchone():
            return int(person_id)
        raise ValueError("Unknown person")

    def assign(self, face_ids=None, cluster=None, person_id=None, name: str = "") -> int:
        """Confirm faces (explicit ids, or a whole group) as one person, creating it by name if needed."""
        with self.db() as con:
            pid = self._person_id(con, person_id, name)
            if cluster is not None:
                face_ids = [r[0] for r in con.execute(
                    "SELECT id FROM faces WHERE cluster = ? AND person_id IS NULL", (int(cluster),))]
            face_ids = [int(i) for i in (face_ids or [])]
            con.executemany(
                "UPDATE faces SET person_id = ?, confirmed = 1, cluster = NULL WHERE id = ?", [(pid, i) for i in face_ids])
            con.executemany("DELETE FROM face_rejections WHERE face_id = ? AND person_id = ?", [(i, pid) for i in face_ids])
            self.rematch(con)
        return pid

    def _detect_missing(self, paths: list):
        """Run face detection now on the photos that were never scanned (or changed since)."""
        base = Path(self.app.base_dir).resolve()
        with self.db() as con:
            done = dict(con.execute("SELECT path, mtime FROM faces_done"))
        todo = []
        for path in paths:
            key = path.replace("/", os.sep)
            try:
                abs_path = (base / key).resolve()
                abs_path.relative_to(base)
                mtime = os.stat(abs_path).st_mtime
            except (OSError, ValueError):
                continue
            if done.get(key, done.get(path)) != mtime:
                todo.append((str(abs_path), key, mtime))
        if not todo:
            return
        self._ensure_models()
        results = [self._detect(item) for item in todo]
        with self.db() as con:
            for item, faces in results:
                if faces is not None:
                    self._store(con, item[1], item[2], faces)

    def assign_photos(self, paths: list, person_id=None, name: str = "") -> dict:
        """Say that each of these photos shows one person. In every photo the face that most
        resembles the person's confirmed faces (or the largest one, for a new profile) is confirmed
        as that person; faces already confirmed as somebody else are left alone."""
        import numpy as np
        paths = list(dict.fromkeys(str(p) for p in paths))
        self._detect_missing(paths)
        with self.db() as con:
            pid = self._person_id(con, person_id, name)
            pname = con.execute("SELECT name FROM people WHERE id = ?", (pid,)).fetchone()[0]
            _i, _p, members = self._load_vectors(con, "person_id = ? AND confirmed = 1", (pid,))
            assigned, no_faces, already = [], 0, 0
            for path in dict.fromkeys(str(p) for p in paths):
                rows = con.execute(
                    "SELECT id, person_id, confirmed, score * w * h, vec FROM faces WHERE path IN (?, ?)",
                    (path, path.replace("/", "\\"))).fetchall()
                if any(r[1] == pid and r[2] for r in rows):
                    already += 1
                    continue
                candidates = [r for r in rows if not (r[2] and r[1] is not None)]
                if not candidates:
                    no_faces += 1
                    continue
                if len(members):
                    vecs = np.frombuffer(b"".join(r[4] for r in candidates), dtype="float32").reshape(len(candidates), -1)
                    best = candidates[int(np.argmax((vecs @ members.T).max(axis=1)))]
                else:
                    best = max(candidates, key=lambda r: r[3] or 0)
                con.execute("UPDATE faces SET person_id = ?, confirmed = 1, cluster = NULL WHERE id = ?", (pid, best[0]))
                con.execute("DELETE FROM face_rejections WHERE face_id = ? AND person_id = ?", (best[0], pid))
                assigned.append(path)
            self.rematch(con)
        return {"personId": pid, "name": pname, "paths": assigned, "noFaces": no_faces, "already": already}

    def unassign(self, face_ids: list):
        """'Not this person': the faces leave their profile and are never matched to it again."""
        with self.db() as con:
            for fid in (int(i) for i in face_ids):
                row = con.execute("SELECT person_id FROM faces WHERE id = ?", (fid,)).fetchone()
                if row and row[0] is not None:
                    con.execute("INSERT OR IGNORE INTO face_rejections (face_id, person_id) VALUES (?, ?)", (fid, row[0]))
                con.execute("UPDATE faces SET person_id = NULL, confirmed = 0, cluster = NULL WHERE id = ?", (fid,))

    def confirm(self, face_ids: list):
        with self.db() as con:
            con.executemany("UPDATE faces SET confirmed = 1 WHERE id = ? AND person_id IS NOT NULL", [(int(i),) for i in face_ids])

    def rename(self, person_id: int, name: str):
        name = (name or "").strip()
        if not name or len(name) > 40:
            raise ValueError("Name must be 1-40 characters")
        with self.db() as con:
            if con.execute("SELECT 1 FROM people WHERE name = ? COLLATE NOCASE AND id != ?", (name, person_id)).fetchone():
                raise ValueError(f"'{name}' already exists; merge the profiles instead")
            con.execute("UPDATE people SET name = ? WHERE id = ?", (name, person_id))

    def delete(self, person_id: int):
        with self.db() as con:
            con.execute("UPDATE faces SET person_id = NULL, confirmed = 0, cluster = NULL WHERE person_id = ?", (person_id,))
            con.execute("DELETE FROM face_rejections WHERE person_id = ?", (person_id,))
            con.execute("DELETE FROM photo_people WHERE person_id = ?", (person_id,))
            con.execute("DELETE FROM people WHERE id = ?", (person_id,))

    def merge(self, source: int, target: int):
        if source == target:
            return
        with self.db() as con:
            if not con.execute("SELECT 1 FROM people WHERE id = ?", (target,)).fetchone():
                raise ValueError("Unknown person")
            con.execute("UPDATE faces SET person_id = ? WHERE person_id = ?", (target, source))
            con.execute("DELETE FROM face_rejections WHERE person_id = ?", (source,))
            con.execute("UPDATE OR IGNORE photo_people SET person_id = ? WHERE person_id = ?", (target, source))
            con.execute("DELETE FROM photo_people WHERE person_id = ?", (source,))
            con.execute("DELETE FROM people WHERE id = ?", (source,))

    # -- face thumbnails --

    def crop_path(self, face_id: int):
        """Cached square JPEG of a face (with some margin); None when the face or photo is gone."""
        dest = self.crop_dir / f"{int(face_id)}.jpg"
        if dest.is_file():
            return dest
        with self.db() as con:
            row = con.execute("SELECT path, x, y, w, h FROM faces WHERE id = ?", (int(face_id),)).fetchone()
        if not row:
            return None
        abs_path = Path(self.app.base_dir) / row[0]
        try:
            img = load_for_faces(str(abs_path))
        except Exception:
            return None
        width, height = img.size
        cx, cy = (row[1] + row[3] / 2) * width, (row[2] + row[4] / 2) * height
        half = max(row[3] * width, row[4] * height) * 0.8
        crop = img.crop((round(cx - half), round(cy - half), round(cx + half), round(cy + half)))
        crop = crop.resize((CROP_SIZE, CROP_SIZE), Image.LANCZOS)
        self.crop_dir.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".tmp")
        crop.save(tmp, format="JPEG", quality=85)
        os.replace(tmp, dest)
        return dest
