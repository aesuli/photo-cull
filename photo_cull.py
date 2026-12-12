#!/usr/bin/env python3
"""
Photo Culling Web App with Pillow Thumbnails
============================================

* Browse a directory tree of photos
* View each image and give it a rating (1‑5)
* Store ratings in <data_dir>/.ratings.db (SQLite)
* Generate thumbnails on‑demand and keep them cached in
    <data_dir>/.cache/<relative_path>.jpg

Requirements
------------
    pip install cherrypy pillow
"""

import io
import os
import re
import sqlite3
import sys
import threading
import time
import zipfile
import cherrypy
from concurrent.futures import ThreadPoolExecutor
from html import escape
from pathlib import Path
from datetime import datetime
from cherrypy.lib import static as cherrypy_static
from PIL import Image, ImageOps


def _resource_root() -> Path:
    """Return the directory that contains bundled runtime resources."""
    if hasattr(sys, "_MEIPASS"):
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).parent


def _license_path() -> Path | None:
    """Return the first available license file path across script and bundled runs."""
    candidates = [
        _resource_root() / "LICENSE",
        Path(__file__).with_name("LICENSE"),
        Path(sys.argv[0]).resolve().parent / "LICENSE",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None

def is_image_file(fname: str) -> bool:
    """Return True for common image extensions."""
    IMG_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tiff"}
    return Path(fname).suffix.lower() in IMG_EXTS

def safe_join(root: Path, rel_path: str) -> Path:
    """
    Return an absolute Path that is guaranteed to stay inside `root`.
    Raises ValueError if the resulting path would escape the root.
    """
    # Resolve any '..' and symlinks
    resolved_root = root.resolve()
    new_path = (root / rel_path).resolve()
    if not new_path.is_relative_to(resolved_root):
        raise ValueError("Attempted path traversal")
    return new_path


def _format_exif_datetime(exif_value: str):
    """Convert EXIF datetime (YYYY:MM:DD HH:MM:SS) to date/time strings."""
    try:
        dt = datetime.strptime(str(exif_value).strip(), "%Y:%m:%d %H:%M:%S")
    except (TypeError, ValueError):
        return None
    return dt.strftime("%Y-%m-%d"), dt.strftime("%H:%M")


def _rational_to_float(value):
    """Convert EXIF rational values to float when possible."""
    try:
        if isinstance(value, tuple) and len(value) == 2 and value[1]:
            return float(value[0]) / float(value[1])
        return float(value)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _extract_exif_shot_datetime(exif):
    """Return (date, time) from EXIF shot timestamp tags, or None if unavailable."""
    for tag in (36867, 36868, 306):  # DateTimeOriginal, DateTimeDigitized, DateTime
        dt_parts = _format_exif_datetime(exif.get(tag))
        if dt_parts:
            return dt_parts
    return None

class ApiHandler:
    """CherryPy sub-handler providing JSON endpoints for the SPA."""

    def __init__(self, photo_app: "PhotoCullingApp"):
        self._app = photo_app

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def tree(self, dir=""):
        """Return immediate sub-directories of *dir* (relative to base_dir).
        Each item: {name, path, hasChildren}
        """
        try:
            abs_dir = safe_join(self._app.base_dir, dir)
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")
        if not abs_dir.is_dir():
            raise cherrypy.HTTPError(404, "Not Found")
        result = []
        try:
            entries = sorted(abs_dir.iterdir(), key=lambda p: p.name.lower())
        except PermissionError:
            return result
        for entry in entries:
            if entry.is_dir() and not entry.name.startswith("."):
                rel_path = str(entry.relative_to(self._app.base_dir)).replace("\\", "/")
                try:
                    has_children = any(
                        e.is_dir() and not e.name.startswith(".")
                        for e in entry.iterdir()
                    )
                except PermissionError:
                    has_children = False
                result.append({
                    "name": entry.name,
                    "path": rel_path,
                    "hasChildren": has_children,
                })
        return result

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def images(self, dir="", load_id="", recursive=""):
        """Return image files in *dir* (relative to base_dir).
        Each item: {name, path, date, time, exif, rating}
        """
        load_id = str(load_id or "").strip()
        try:
            abs_dir = safe_join(self._app.base_dir, dir)
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")
        if not abs_dir.is_dir():
            raise cherrypy.HTTPError(404, "Not Found")
        result = []
        include_subdirectories = str(recursive).lower() in {"1", "true", "yes", "on"}
        try:
            if include_subdirectories:
                entries = sorted(
                    (
                        entry for entry in abs_dir.rglob("*")
                        if entry.is_file()
                        and is_image_file(entry.name)
                        and not any(part.startswith(".") for part in entry.relative_to(abs_dir).parts)
                    ),
                    key=lambda p: str(p).lower(),
                )
            else:
                entries = sorted(abs_dir.iterdir(), key=lambda p: p.name.lower())
        except PermissionError:
            return result
        image_entries = [e for e in entries if e.is_file() and is_image_file(e.name)]
        total_images = len(image_entries)
        self._app._set_load_progress(
            load_id,
            phase="Checking metadata",
            processed=0,
            total=total_images,
            done=False,
        )

        try:
            metadata_dirs = {}
            for entry in image_entries:
                metadata_dirs.setdefault(entry.parent, []).append(entry)
            metadata_processed = 0
            for metadata_dir, metadata_entries in metadata_dirs.items():
                self._app._sync_directory_metadata(
                    metadata_dir,
                    metadata_entries,
                    progress_callback=lambda processed, total: self._app._set_load_progress(
                        load_id,
                        phase="Checking metadata",
                        processed=metadata_processed + processed,
                        total=total_images,
                        done=False,
                    ),
                )
                metadata_processed += len(metadata_entries)
            self._app._set_load_progress(
                load_id,
                phase="Loading images",
                processed=0,
                total=total_images,
                done=False,
            )
            bulk_ratings = self._app._get_all_ratings()
            bulk_metadata = self._app._get_all_image_metadata()
            bulk_tags = self._app._get_all_image_tags()
            for index, entry in enumerate(image_entries, start=1):
                rel_path = str(entry.relative_to(self._app.base_dir)).replace("\\", "/")
                key = self._app._rating_key(entry)
                meta = bulk_metadata.get(key)
                if meta is None:
                    fallback_date, fallback_time = self._app._file_modified_metadata(entry)
                    meta = (fallback_date, fallback_time, "", 0)
                result.append({
                    "name": entry.name,
                    "path": rel_path,
                    "date": meta[0],
                    "time": meta[1],
                    "exif": meta[2],
                    "mtime": meta[3],
                    "rating": bulk_ratings.get(key, ""),
                    "tags": bulk_tags.get(key, []),
                })
                if index % 500 == 0 or index == total_images:
                    self._app._set_load_progress(
                        load_id,
                        phase="Loading images",
                        processed=index,
                        total=total_images,
                        done=False,
                    )
        except Exception as exc:
            self._app._set_load_progress(
                load_id,
                phase="Failed to load images",
                processed=0,
                total=total_images,
                done=True,
                error=str(exc),
            )
            raise

        self._app._start_thumbnail_warmup(image_entries)
        self._app._set_load_progress(
            load_id,
            phase="Loaded images",
            processed=total_images,
            total=total_images,
            done=True,
        )
        return result

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def load_progress(self, load_id=""):
        """Return folder image-loading progress for a client-generated request id."""
        return self._app._get_load_progress(load_id)

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def rate(self):
        """Set a rating for one or more images.
        Payload: {"paths": ["relative/path.jpg", ...], "rating": "1".."5" or ""}
        """
        payload = cherrypy.request.json or {}
        paths = payload.get("paths", [])
        rating = str(payload.get("rating", "")).strip()

        if rating not in {"", "1", "2", "3", "4", "5"}:
            raise cherrypy.HTTPError(400, "Invalid rating")

        if not isinstance(paths, list):
            raise cherrypy.HTTPError(400, "Invalid paths")

        updated = 0
        for rel_path in paths:
            if not isinstance(rel_path, str):
                continue
            try:
                abs_path = safe_join(self._app.base_dir, rel_path)
            except ValueError:
                continue
            if not abs_path.is_file() or not is_image_file(abs_path.name):
                continue

            if rating == "":
                self._app._clear_rating(abs_path)
            else:
                self._app._set_rating(abs_path, rating)
            updated += 1

        return {"ok": True, "updated": updated, "rating": rating}

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def settings(self):
        """Return all persisted UI settings as {key: string}."""
        return self._app._get_settings()

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def settings_save(self):
        """Persist UI settings. Payload: {"values": {key: string, ...}}."""
        payload = cherrypy.request.json or {}
        values = payload.get("values", {})
        if not isinstance(values, dict) or len(values) > 64:
            raise cherrypy.HTTPError(400, "Invalid settings")
        clean = {}
        for key, value in values.items():
            if not isinstance(key, str) or not isinstance(value, str):
                raise cherrypy.HTTPError(400, "Settings must be strings")
            if not 0 < len(key) <= 64 or len(value) > 65536:
                raise cherrypy.HTTPError(400, "Setting too large")
            clean[key] = value
        self._app._save_settings(clean)
        return {"ok": True}

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def tags(self):
        """Return all tag definitions: [{name, color}]."""
        return self._app._list_tags()

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def tag_save(self):
        """Create or update a tag. Payload: {name, color, oldName?} (oldName renames)."""
        payload = cherrypy.request.json or {}
        name = str(payload.get("name", "")).strip()
        old_name = str(payload.get("oldName", "") or "").strip()
        color = str(payload.get("color", "")).strip() or "#58a6ff"
        if not name or len(name) > 40:
            raise cherrypy.HTTPError(400, "Tag name must be 1-40 characters")
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
            raise cherrypy.HTTPError(400, "Invalid color")
        try:
            self._app._save_tag(name, color, old_name)
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return {"ok": True, "tags": self._app._list_tags()}

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def tag_delete(self):
        """Delete a tag definition and remove it from every image."""
        payload = cherrypy.request.json or {}
        name = str(payload.get("name", "")).strip()
        self._app._delete_tag(name)
        return {"ok": True, "tags": self._app._list_tags()}

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def tag_apply(self):
        """Add or remove a tag on images. Payload: {paths, tag, mode: "add"|"remove"}."""
        payload = cherrypy.request.json or {}
        paths = payload.get("paths", [])
        tag = str(payload.get("tag", "")).strip()
        mode = str(payload.get("mode", "add"))
        if mode not in {"add", "remove"}:
            raise cherrypy.HTTPError(400, "Invalid mode")
        if not isinstance(paths, list):
            raise cherrypy.HTTPError(400, "Invalid paths")
        if not self._app._tag_exists(tag):
            raise cherrypy.HTTPError(404, "Unknown tag")
        keys = []
        for rel_path in paths:
            if not isinstance(rel_path, str):
                continue
            try:
                abs_path = safe_join(self._app.base_dir, rel_path)
            except ValueError:
                continue
            if abs_path.is_file() and is_image_file(abs_path.name):
                keys.append(self._app._rating_key(abs_path))
        self._app._apply_tag(keys, tag, mode == "add")
        return {"ok": True, "updated": len(keys), "tag": tag, "mode": mode}

    @cherrypy.expose
    @cherrypy.tools.json_in()
    def download(self):
        """Download selected images as a file (single) or ZIP (multiple)."""
        payload = cherrypy.request.json or {}
        paths = payload.get("paths", [])
        keep_structure = bool(payload.get("keepStructure", True))
        current_dir = str(payload.get("dir", "")).strip().replace("\\", "/")

        if not isinstance(paths, list):
            raise cherrypy.HTTPError(400, "Invalid paths")

        valid_abs_paths = []
        for rel_path in paths:
            if not isinstance(rel_path, str):
                continue
            try:
                abs_path = safe_join(self._app.base_dir, rel_path)
            except ValueError:
                continue
            if not abs_path.is_file() or not is_image_file(abs_path.name):
                continue
            valid_abs_paths.append(abs_path)

        if not valid_abs_paths:
            raise cherrypy.HTTPError(400, "No valid images selected")

        # Single selection: return the original file as an attachment.
        if len(valid_abs_paths) == 1:
            one = valid_abs_paths[0]
            return cherrypy_static.serve_file(
                str(one), disposition="attachment", name=one.name
            )

        if current_dir in {"", "/"}:
            archive_name = "files.zip"
        else:
            normalized_dir = current_dir.strip("/")
            safe_dir = normalized_dir.replace("/", "_")
            archive_name = f"files_{safe_dir}.zip"

        zip_buffer = io.BytesIO()
        added = set()
        with zipfile.ZipFile(zip_buffer, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for abs_path in valid_abs_paths:
                rel = str(abs_path.relative_to(self._app.base_dir)).replace("\\", "/")
                arcname = rel if keep_structure else Path(rel).name
                if arcname in added:
                    stem = Path(arcname).stem
                    suffix = Path(arcname).suffix
                    n = 2
                    while True:
                        candidate = f"{stem}_{n}{suffix}"
                        if candidate not in added:
                            arcname = candidate
                            break
                        n += 1
                zf.write(abs_path, arcname=arcname)
                added.add(arcname)

        data = zip_buffer.getvalue()
        cherrypy.response.headers["Content-Type"] = "application/zip"
        cherrypy.response.headers["Content-Disposition"] = f'attachment; filename="{archive_name}"'
        cherrypy.response.headers["Content-Length"] = str(len(data))
        return data


class PhotoCullingApp:
    """
    CherryPy application for browsing & rating images.
    Handles thumbnail creation and caching transparently.
    """

    THUMB_MAX_SIZE = (400, 400) 
    THUMB_QUALITY = 85
    METADATA_WORKERS = 4
    WARMUP_WORKERS = 2
    WARMUP_LIMIT = 5000

    def __init__(self, base_dir: Path, data_dir: Path):
        self.base_dir = base_dir
        self.data_dir = data_dir
        self.license_path = _license_path()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / ".ratings.db"
        self.cache_dir = self.data_dir / ".cache"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        cpus = os.cpu_count() or 4
        self._thumb_slots = threading.BoundedSemaphore(max(2, min(8, cpus)))
        self._thumb_locks = [threading.Lock() for _ in range(64)]
        self._warm_lock = threading.Lock()
        self._warm_generation = 0
        self._load_progress_lock = threading.Lock()
        self._load_progress: dict[str, dict] = {}
        self._init_db()
        self.api = ApiHandler(self)

    def _init_db(self):
        with sqlite3.connect(self.db_path) as con:
            con.execute(
                "CREATE TABLE IF NOT EXISTS ratings "
                "(path TEXT PRIMARY KEY, rating TEXT NOT NULL)"
            )
            con.execute(
                "CREATE TABLE IF NOT EXISTS image_metadata "
                "(path TEXT PRIMARY KEY, date TEXT NOT NULL DEFAULT '', "
                "time TEXT NOT NULL DEFAULT '', exif TEXT NOT NULL DEFAULT '')"
            )
            existing_cols = {row[1] for row in con.execute("PRAGMA table_info(image_metadata)")}
            if "mtime" not in existing_cols:
                con.execute("ALTER TABLE image_metadata ADD COLUMN mtime REAL")
            if "size" not in existing_cols:
                con.execute("ALTER TABLE image_metadata ADD COLUMN size INTEGER")
            con.execute(
                "CREATE TABLE IF NOT EXISTS tags "
                "(name TEXT PRIMARY KEY, color TEXT NOT NULL DEFAULT '#58a6ff', "
                "position INTEGER NOT NULL DEFAULT 0)"
            )
            con.execute(
                "CREATE TABLE IF NOT EXISTS image_tags "
                "(path TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (path, tag))"
            )
            con.execute("CREATE INDEX IF NOT EXISTS idx_image_tags_tag ON image_tags (tag)")
            con.execute(
                "CREATE TABLE IF NOT EXISTS settings "
                "(key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )

    def _get_settings(self) -> dict:
        with sqlite3.connect(self.db_path) as con:
            return dict(con.execute("SELECT key, value FROM settings").fetchall())

    def _save_settings(self, values: dict):
        with sqlite3.connect(self.db_path) as con:
            con.executemany(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                list(values.items()),
            )

    def _get_all_ratings(self) -> dict:
        with sqlite3.connect(self.db_path) as con:
            return dict(con.execute("SELECT path, rating FROM ratings").fetchall())

    def _get_all_image_metadata(self) -> dict:
        with sqlite3.connect(self.db_path) as con:
            rows = con.execute("SELECT path, date, time, exif, mtime FROM image_metadata").fetchall()
        return {r[0]: (r[1] or "", r[2] or "", r[3] or "", int(r[4] or 0)) for r in rows}

    def _get_all_image_tags(self) -> dict:
        with sqlite3.connect(self.db_path) as con:
            rows = con.execute(
                "SELECT it.path, it.tag FROM image_tags it "
                "JOIN tags t ON t.name = it.tag ORDER BY t.position, t.name"
            ).fetchall()
        result: dict[str, list[str]] = {}
        for path, tag in rows:
            result.setdefault(path, []).append(tag)
        return result

    def _list_tags(self) -> list[dict]:
        with sqlite3.connect(self.db_path) as con:
            rows = con.execute("SELECT name, color FROM tags ORDER BY position, name").fetchall()
        return [{"name": n, "color": c} for n, c in rows]

    def _tag_exists(self, name: str) -> bool:
        with sqlite3.connect(self.db_path) as con:
            return con.execute("SELECT 1 FROM tags WHERE name = ?", (name,)).fetchone() is not None

    def _save_tag(self, name: str, color: str, old_name: str = ""):
        with sqlite3.connect(self.db_path) as con:
            if old_name and old_name != name:
                if con.execute("SELECT 1 FROM tags WHERE name = ?", (name,)).fetchone():
                    raise ValueError(f"Tag '{name}' already exists")
                cur = con.execute(
                    "UPDATE tags SET name = ?, color = ? WHERE name = ?", (name, color, old_name)
                )
                if cur.rowcount:
                    con.execute("UPDATE image_tags SET tag = ? WHERE tag = ?", (name, old_name))
                    return
            exists = con.execute("SELECT 1 FROM tags WHERE name = ?", (name,)).fetchone()
            if exists:
                con.execute("UPDATE tags SET color = ? WHERE name = ?", (color, name))
            else:
                pos = con.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM tags").fetchone()[0]
                con.execute(
                    "INSERT INTO tags (name, color, position) VALUES (?, ?, ?)", (name, color, pos)
                )

    def _delete_tag(self, name: str):
        with sqlite3.connect(self.db_path) as con:
            con.execute("DELETE FROM image_tags WHERE tag = ?", (name,))
            con.execute("DELETE FROM tags WHERE name = ?", (name,))

    def _apply_tag(self, keys: list[str], tag: str, add: bool):
        with sqlite3.connect(self.db_path) as con:
            if add:
                con.executemany(
                    "INSERT OR IGNORE INTO image_tags (path, tag) VALUES (?, ?)",
                    [(k, tag) for k in keys],
                )
            else:
                con.executemany(
                    "DELETE FROM image_tags WHERE path = ? AND tag = ?",
                    [(k, tag) for k in keys],
                )

    def _rating_key(self, abs_path: Path) -> str:
        """Return a key relative to the base_dir."""
        return str(abs_path.relative_to(self.base_dir))

    def _get_rating(self, abs_path: Path) -> str:
        key = self._rating_key(abs_path)
        with sqlite3.connect(self.db_path) as con:
            row = con.execute(
                "SELECT rating FROM ratings WHERE path = ?", (key,)
            ).fetchone()
        return row[0] if row else ""

    def _set_rating(self, abs_path: Path, rating: str):
        key = self._rating_key(abs_path)
        with sqlite3.connect(self.db_path) as con:
            con.execute(
                "INSERT INTO ratings (path, rating) VALUES (?, ?) "
                "ON CONFLICT(path) DO UPDATE SET rating = excluded.rating",
                (key, rating),
            )

    def _clear_rating(self, abs_path: Path):
        key = self._rating_key(abs_path)
        with sqlite3.connect(self.db_path) as con:
            con.execute("DELETE FROM ratings WHERE path = ?", (key,))

    def _file_modified_metadata(self, abs_path: Path):
        """Return (date, time) derived from file modification timestamp."""
        try:
            modified_dt = datetime.fromtimestamp(abs_path.stat().st_mtime)
            return modified_dt.strftime("%Y-%m-%d"), modified_dt.strftime("%H:%M")
        except OSError:
            return "", ""

    def _extract_exif_metadata_from_file(self, abs_path: Path):
        """Return (shot_date, shot_time, exif_info) extracted from EXIF metadata."""
        shot_date = ""
        shot_time = ""
        exif_info = ""
        try:
            with Image.open(abs_path) as img:
                exif = img.getexif()
                if exif:
                    shot_dt = _extract_exif_shot_datetime(exif)
                    if shot_dt:
                        shot_date, shot_time = shot_dt

                    exif_parts = []

                    make = str(exif.get(271, "")).strip()
                    model = str(exif.get(272, "")).strip()
                    camera = " ".join(part for part in (make, model) if part)
                    if camera:
                        exif_parts.append(camera)

                    iso = exif.get(34855)
                    if iso:
                        exif_parts.append(f"ISO {iso}")

                    focal = _rational_to_float(exif.get(37386))
                    if focal:
                        exif_parts.append(f"{focal:.0f}mm")

                    fnum = _rational_to_float(exif.get(33437))
                    if fnum:
                        exif_parts.append(f"f/{fnum:.1f}")

                    exposure = _rational_to_float(exif.get(33434))
                    if exposure:
                        if exposure >= 1:
                            exif_parts.append(f"{exposure:.1f}s")
                        else:
                            denom = round(1 / exposure) if exposure > 0 else 0
                            if denom > 0:
                                exif_parts.append(f"1/{denom}s")

                    if exif_parts:
                        exif_info = " | ".join(exif_parts)
        except Exception:
            pass
        return shot_date, shot_time, exif_info

    def _sync_directory_metadata(
        self,
        abs_dir: Path,
        image_entries: list[Path],
        progress_callback=None,
    ):
        """Keep metadata rows in step with the files of a directory.

        Rows are (re)built only for new files or files whose mtime/size changed, so
        opening an already scanned folder costs one stat() per image and no image decoding.
        """
        dir_rel = str(abs_dir.relative_to(self.base_dir)).replace("\\", "/")
        if dir_rel == ".":
            dir_rel = ""

        current_keys = {self._rating_key(entry) for entry in image_entries}
        total_entries = len(image_entries)
        with sqlite3.connect(self.db_path) as con:
            known = {
                row[0]: (row[1], row[2])
                for row in con.execute("SELECT path, mtime, size FROM image_metadata")
            }
            for db_key in list(known):
                normalized_key = str(db_key).replace("\\", "/")
                parent_dir = normalized_key.rsplit("/", 1)[0] if "/" in normalized_key else ""
                if parent_dir == dir_rel and db_key not in current_keys:
                    con.execute("DELETE FROM image_metadata WHERE path = ?", (db_key,))

            stale = []
            for index, entry in enumerate(image_entries, start=1):
                key = self._rating_key(entry)
                try:
                    st = entry.stat()
                except OSError:
                    continue
                if known.get(key) != (st.st_mtime, st.st_size):
                    stale.append((entry, key, st))
                elif progress_callback is not None and index % 200 == 0:
                    progress_callback(index, total_entries)

            def extract(item):
                entry, key, st = item
                shot_date, shot_time, exif_info = self._extract_exif_metadata_from_file(entry)
                if not (shot_date and shot_time):
                    modified = datetime.fromtimestamp(st.st_mtime)
                    shot_date, shot_time = modified.strftime("%Y-%m-%d"), modified.strftime("%H:%M")
                return key, shot_date, shot_time, exif_info, st.st_mtime, st.st_size

            if stale:
                with ThreadPoolExecutor(max_workers=self.METADATA_WORKERS) as pool:
                    for done, row in enumerate(pool.map(extract, stale), start=1):
                        con.execute(
                            "INSERT INTO image_metadata (path, date, time, exif, mtime, size) "
                            "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET "
                            "date = excluded.date, time = excluded.time, exif = excluded.exif, "
                            "mtime = excluded.mtime, size = excluded.size",
                            (row[0], row[1], row[2], row[3], row[4], row[5]),
                        )
                        if progress_callback is not None and done % 20 == 0:
                            progress_callback(total_entries - len(stale) + done, total_entries)
        if progress_callback is not None:
            progress_callback(total_entries, total_entries)

    def _set_load_progress(
        self,
        load_id: str,
        *,
        phase: str,
        processed: int,
        total: int,
        done: bool,
        error: str = "",
    ):
        """Store coarse progress state for a single in-flight folder load."""
        if not load_id:
            return
        now = time.time()
        progress = {
            "phase": phase,
            "processed": max(0, int(processed)),
            "total": max(0, int(total)),
            "done": bool(done),
            "error": error,
            "updated_at": now,
        }
        with self._load_progress_lock:
            self._prune_load_progress_locked(now)
            self._load_progress[load_id] = progress

    def _get_load_progress(self, load_id: str):
        """Return progress snapshot for a folder load request."""
        if not load_id:
            return {
                "phase": "Loading images",
                "processed": 0,
                "total": 0,
                "done": False,
                "error": "",
            }
        now = time.time()
        with self._load_progress_lock:
            self._prune_load_progress_locked(now)
            progress = self._load_progress.get(load_id)
        if progress is None:
            return {
                "phase": "Loading images",
                "processed": 0,
                "total": 0,
                "done": False,
                "error": "",
            }
        return {
            "phase": progress["phase"],
            "processed": progress["processed"],
            "total": progress["total"],
            "done": progress["done"],
            "error": progress["error"],
        }

    def _prune_load_progress_locked(self, now: float):
        """Remove stale progress snapshots from older folder loads."""
        cutoff = now - 300
        stale_ids = [
            load_id
            for load_id, progress in self._load_progress.items()
            if progress.get("updated_at", 0) < cutoff
        ]
        for load_id in stale_ids:
            self._load_progress.pop(load_id, None)

    def _thumb_path(self, abs_path: Path) -> Path:
        """Return where the (always JPEG) thumbnail for abs_path lives in the cache."""
        rel = abs_path.relative_to(self.base_dir)
        return (self.cache_dir / rel).with_suffix(".jpg")

    def _ensure_thumbnail(self, abs_path: Path):
        """Return the cached thumbnail path, generating or refreshing it when needed."""
        thumb = self._thumb_path(abs_path)
        try:
            source_mtime = abs_path.stat().st_mtime
        except OSError:
            return thumb

        def is_fresh() -> bool:
            try:
                return thumb.stat().st_mtime >= source_mtime
            except OSError:
                return False

        if is_fresh():
            return thumb

        # One generator per file at a time (striped locks), and a global cap on concurrent decodes.
        with self._thumb_locks[hash(thumb) % len(self._thumb_locks)]:
            if is_fresh():
                return thumb
            with self._thumb_slots:
                self._generate_thumbnail(abs_path, thumb)
        return thumb

    def _generate_thumbnail(self, abs_path: Path, thumb: Path):
        tmp = thumb.with_name(f"{thumb.stem}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            thumb.parent.mkdir(parents=True, exist_ok=True)
            with Image.open(abs_path) as img:
                # Shrink first: for JPEG this lets the decoder work at reduced scale (DCT scaling).
                # Rotating afterwards touches ~400px instead of the full-resolution frame.
                img.thumbnail(self.THUMB_MAX_SIZE, Image.LANCZOS)
                img = ImageOps.exif_transpose(img)
                if img.mode not in ("RGB", "L"):
                    img = img.convert("RGB")
                img.save(tmp, format="JPEG", quality=self.THUMB_QUALITY)
            os.replace(tmp, thumb)
        except Exception as exc:
            cherrypy.log(f"Thumbnail error for {abs_path}: {exc}")
            try:
                tmp.unlink()
            except OSError:
                pass

    def _start_thumbnail_warmup(self, image_entries: list[Path]):
        """Pre-generate missing thumbnails of the folder just opened, in the background.

        Starting a new warm-up (e.g. after switching folder) cancels the previous one.
        """
        with self._warm_lock:
            self._warm_generation += 1
            generation = self._warm_generation
        entries = image_entries[: self.WARMUP_LIMIT]

        def job(entry: Path):
            if self._warm_generation == generation:
                self._ensure_thumbnail(entry)

        def run():
            with ThreadPoolExecutor(max_workers=self.WARMUP_WORKERS) as pool:
                for entry in entries:
                    if self._warm_generation != generation:
                        break
                    pool.submit(job, entry)

        threading.Thread(target=run, name="thumb-warmup", daemon=True).start()

    @cherrypy.expose
    def index(self, **kwargs):
        """Serve the single-page application shell."""
        return """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Photo Cull</title>
  <link rel="stylesheet" href="/static/app.css">
</head>
<body>
  <header id="header">
    <h1>Photo Cull</h1>
        <span id="photo-stats" aria-live="polite">
            <span id="stats-total">Total: 0</span>
            <div id="stats-bar-wrap"><div id="stats-bar"></div></div>
        </span>
    <label for="cols-input">Columns:</label>
    <input type="number" id="cols-input" min="1" max="20" value="4">
        <button id="fit-toggle" title="Toggle fill and fit image mode">Fit</button>
        <button id="sort-toggle" title="Cycle sort mode">Sort: Name</button>
        <button id="sort2-toggle" title="Cycle secondary sort mode">Then: Name</button>
        <button id="info-toggle" title="Toggle image info overlay">Show Info</button>
        <button id="rating-toggle" title="Toggle image ratings overlay">Show Ratings</button>
        <button id="group-toggle" title="Show/hide rating group separators">Hide Groups</button>
        <button id="directory-scope-toggle" title="Include subdirectories (A)">Current directory</button>
        <label id="group-date-wrap" for="group-date-interval" title="Grouping interval when main sort is date/time">
            Group Date:
            <select id="group-date-interval">
                <option value="year">Year</option>
                <option value="month">Month</option>
                <option value="day" selected>Day</option>
                <option value="hour">Hour</option>
            </select>
        </label>
        <label id="group-name-wrap" for="group-name-prefix" title="Grouping prefix length when main sort is name">
            Name Prefix:
            <input type="number" id="group-name-prefix" min="1" max="20" value="1">
        </label>
        <select id="rating-filter" title="Filter images by rating"></select>
        <select id="tag-filter" title="Filter images by tag"></select>
        <button id="stale-badge" class="hidden" title="Filters or sorting no longer match the edited images. Click to refresh the view."></button>
        <button id="tags-btn" title="Manage tags">Tags</button>
        <button id="theme-toggle" title="Toggle light and dark theme">Theme</button>
                <button id="download-btn" title="Download selected images (Z)">Download</button>
        <button id="help-toggle" title="Show help and shortcuts">?</button>
    <button id="sidebar-toggle" title="Toggle directory tree">Directories &#9776;</button>
  </header>
  <div id="layout">
    <main id="gallery">
      <div id="grid"></div>
    </main>
    <div id="sidebar-resize-handle" title="Drag to resize folder tree"></div>
    <aside id="sidebar">
      <div id="tree"></div>
    </aside>
  </div>
  <div id="fullpage" class="hidden" role="dialog" aria-modal="true" aria-label="Full-page photo view">
    <img id="fullpage-img" src="" alt="">
        <div id="fullpage-info" class="cell-info">
            <div class="cell-info-top">
                <span id="fullpage-name" class="cell-info-chip name"></span>
                <span class="cell-info-meta">
                    <span id="fullpage-datetime" class="cell-info-chip datetime"></span>
                    <span id="fullpage-exif" class="cell-info-chip exif"></span>
                </span>
            </div>
            <div class="cell-info-bottom">
                <span id="fullpage-rating" class="cell-info-chip rating"></span>
                <span id="fullpage-tags" class="cell-tags"></span>
            </div>
    </div>
        <span id="fullpage-counter" class="cell-info-chip"></span>
  </div>
    <div id="help-modal" class="hidden" role="dialog" aria-modal="true" aria-labelledby="help-title">
        <div id="help-panel">
            <div id="help-brand">
                <h2 id="help-app-name">Photo Cull</h2>
                <p id="help-copyright">Copyright 2026 <a href="https://www.esuli.it" target="_blank" rel="noopener noreferrer">Andrea Esuli</a></p>
                <p id="help-license">License: <a href="/license" target="_blank" rel="noopener noreferrer">BSD 3-Clause</a></p>
            </div>
            <div id="help-head">
                <h2 id="help-title">Photo Cull Help</h2>
                <button id="help-close" title="Close help">Close</button>
            </div>
            <div id="help-content"></div>
            <div id="help-footer">
                <button id="help-shortcuts-btn" type="button">Customize shortcuts&hellip;</button>
            </div>
        </div>
    </div>
    <div id="tags-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="tags-title">
        <div class="dialog-panel">
            <div class="dialog-head">
                <h2 id="tags-title">Tags</h2>
                <button id="tags-close" type="button">Close</button>
            </div>
            <div class="dialog-body">
                <div id="tags-list"></div>
                <form id="tag-add-form">
                    <input id="tag-add-color" type="color" value="#58a6ff" title="Tag color">
                    <input id="tag-add-name" type="text" maxlength="40" placeholder="New tag name" autocomplete="off">
                    <button type="submit">Add</button>
                </form>
                <p id="tags-error" class="dialog-error"></p>
                <p class="dialog-hint">Click a tag's key button to assign a shortcut that toggles it on the selected images.</p>
            </div>
        </div>
    </div>
    <div id="shortcuts-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">
        <div class="dialog-panel">
            <div class="dialog-head">
                <h2 id="shortcuts-title">Keyboard shortcuts</h2>
                <span>
                    <button id="shortcuts-reset" type="button">Reset all</button>
                    <button id="shortcuts-close" type="button">Close</button>
                </span>
            </div>
            <div class="dialog-body">
                <p class="dialog-hint">Click a shortcut, then press the new key combination. Escape cancels, Backspace/Delete unbinds.</p>
                <div id="shortcuts-list"></div>
                <p id="shortcuts-error" class="dialog-error"></p>
            </div>
        </div>
    </div>
    <div id="download-modal" class="hidden" role="dialog" aria-modal="true" aria-labelledby="download-title">
        <div id="download-panel">
            <h2 id="download-title">Download Selected</h2>
            <p id="download-message">Download selected image(s)?</p>
            <label id="download-keep-wrap" for="download-keep-structure" class="hidden">
                <input id="download-keep-structure" type="checkbox" checked>
                Keep the directory structure (K)
            </label>
            <div id="download-actions">
                <button id="download-cancel" type="button" title="Cancel download">Cancel</button>
                <button id="download-confirm" type="button" title="Confirm download">Download</button>
            </div>
            <p id="download-hint">Press Enter to confirm.</p>
        </div>
    </div>
  <script src="/static/app.js"></script>
</body>
</html>"""

    @cherrypy.expose
    def license(self):
        """Render the bundled license text in the browser."""
        if self.license_path is None:
            raise cherrypy.HTTPError(404, "License file not found")

        try:
            license_text = self.license_path.read_text(encoding="utf-8")
        except OSError as exc:
            raise cherrypy.HTTPError(500, f"Unable to read license file: {exc}")

        return f"""<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Photo Cull License</title>
    <style>
        :root {{
            color-scheme: light dark;
            font-family: "Segoe UI", sans-serif;
        }}

        body {{
            margin: 0;
            padding: 24px;
            background: Canvas;
            color: CanvasText;
        }}

        main {{
            max-width: 900px;
            margin: 0 auto;
        }}

        h1 {{
            margin-top: 0;
            font-size: 1.5rem;
        }}

        pre {{
            white-space: pre-wrap;
            word-break: break-word;
            padding: 16px;
            border: 1px solid color-mix(in srgb, CanvasText 18%, transparent);
            border-radius: 8px;
            background: color-mix(in srgb, Canvas 90%, CanvasText 10%);
            line-height: 1.5;
        }}
    </style>
</head>
<body>
    <main>
        <h1>Photo Cull License</h1>
        <pre>{escape(license_text)}</pre>
    </main>
</body>
</html>"""

    @cherrypy.expose
    def photo(self, path):
        """Serve the original full-resolution photo."""
        try:
            abs_path = safe_join(self.base_dir, path)
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")

        if not abs_path.is_file() or not is_image_file(abs_path):
            raise cherrypy.HTTPError(404, "Not Found")

        return cherrypy_static.serve_file(
            str(abs_path), disposition="inline"
        )

    @cherrypy.expose
    def thumb(self, path, v=""):
        """
        Serve a cached thumbnail, generating it on-demand.
        URL: /thumb?path=relative/path/to/file&v=<file mtime>
        The client passes the file's mtime as `v`, so a given URL never changes
        content and can be cached by the browser indefinitely.
        """
        try:
            abs_path = safe_join(self.base_dir, path)
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")

        if not abs_path.is_file() or not is_image_file(abs_path):
            raise cherrypy.HTTPError(404, "Not Found")

        thumb_path = self._ensure_thumbnail(abs_path)
        if not thumb_path.is_file():
            raise cherrypy.HTTPError(404, "Thumbnail unavailable")

        cherrypy.response.headers["Cache-Control"] = (
            "private, max-age=31536000, immutable" if v else "no-cache"
        )
        return cherrypy_static.serve_file(str(thumb_path), disposition="inline")

def create_app(base_dir: Path, data_dir: Path) -> cherrypy.Application:
    """
    Helper that creates the CherryPy root app object.
    """
    app = PhotoCullingApp(base_dir, data_dir)
    # Thumbnail requests can block while images are decoded; keep enough threads free for the API.
    cherrypy.config.update({"server.thread_pool": 32})
    return app


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(
        description="Photo Culling Web App with on‑demand thumbnails"
    )
    parser.add_argument(
        "directory",
        help="Root directory containing photos to browse",
    )
    parser.add_argument(
        "--data-dir",
        default=".",
        help=(
            "Directory where .ratings.db and .cache are stored "
            "(default: current working directory)"
        ),
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Host interface to bind the web server to (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=12121,
        help="TCP port to bind the web server to (default: 12121)",
    )
    args = parser.parse_args()

    base_dir = Path(args.directory).resolve()
    if not base_dir.is_dir():
        raise SystemExit(f"Error: '{base_dir}' is not a directory")

    data_dir = Path(args.data_dir).resolve()
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise SystemExit(f"Error: cannot create data directory '{data_dir}': {exc}")
    print(f'Internal data directory: {data_dir}')

    conf = {
        "/": {
            "tools.sessions.on": True,
            "tools.sessions.timeout": 60,  # minutes
        },
        "/static": {
            "tools.staticdir.on": True,
            "tools.staticdir.dir": str(_resource_root() / "static"),
        },
    }

    cherrypy.config.update(
        {
            "server.socket_host": args.host,
            "server.socket_port": args.port,
        }
    )

    print(
        f"Serving photos from {base_dir} with data in {data_dir} "
        f"on http://{args.host}:{args.port} ..."
    )
    cherrypy.quickstart(create_app(base_dir, data_dir), config=conf)
