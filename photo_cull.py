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
import json
import os
import re
import secrets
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

import photo_cull_watch

try:    # The AI edition ships photo_cull_ai.py; the lighter edition is built without it.
    import photo_cull_ai
except ImportError:
    photo_cull_ai = None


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
        Each item: {name, path, date, time, exif, rating, others?}: `rating` is the current
        profile's, `others` is [sum, count] of the other profiles' ratings, if there are any.
        """
        user_id = self._user()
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
            image_entries = self._app._list_images(abs_dir, include_subdirectories)
        except PermissionError:
            return result
        total_images = len(image_entries)
        self._app._set_load_progress(
            load_id,
            phase="Checking metadata",
            processed=0,
            total=total_images,
            done=False,
        )

        try:
            self._app._sync_metadata(
                image_entries,
                progress_callback=lambda processed, total: self._app._set_load_progress(
                    load_id,
                    phase="Checking metadata",
                    processed=processed,
                    total=total,
                    done=False,
                ),
            )
            self._app._set_load_progress(
                load_id,
                phase="Loading images",
                processed=0,
                total=total_images,
                done=False,
            )
            bulk_ratings = self._app._get_all_ratings(user_id)
            bulk_others = self._app._get_other_ratings(user_id)
            bulk_metadata = self._app._get_all_image_metadata()
            bulk_tags = self._app._get_all_image_tags()
            bulk_people = self._app._get_all_image_people()
            for abs_str, key, name, _rel_dir in image_entries:
                meta = bulk_metadata.get(key)
                if meta is None:
                    fallback_date, fallback_time = self._app._file_modified_metadata(Path(abs_str))
                    meta = (fallback_date, fallback_time, "", 0)
                item = {
                    "name": name,
                    "path": key.replace("\\", "/"),
                    "date": meta[0],
                    "time": meta[1],
                    "exif": meta[2],
                    "mtime": meta[3],
                    "rating": bulk_ratings.get(key, ""),
                    "tags": bulk_tags.get(key, []),
                    "people": bulk_people.get(key, []),
                }
                if key in bulk_others:
                    item["others"] = bulk_others[key]
                result.append(item)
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
    def changes(self, since="0"):
        """Image/folder changes made outside the app since generation `since` (see
        photo_cull_watch). The client keeps the returned `gen` for its next poll."""
        try:
            since = int(since)
        except (TypeError, ValueError):
            since = 0
        return self._app.watcher.changes_since(since)

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def load_progress(self, load_id=""):
        """Return folder image-loading progress for a client-generated request id."""
        return self._app._get_load_progress(load_id)

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def rate(self):
        """Set the current profile's rating for one or more images.
        Payload: {"paths": ["relative/path.jpg", ...], "rating": "1".."5" or ""}
        """
        user_id = self._user()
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
                self._app._clear_rating(user_id, abs_path)
            else:
                self._app._set_rating(user_id, abs_path, rating)
            updated += 1

        return {"ok": True, "updated": updated, "rating": rating}

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def settings(self):
        """Return the current profile's UI settings as {key: string}."""
        return self._app._get_user_settings(self._user())

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def settings_save(self):
        """Persist the current profile's UI settings. Payload: {"values": {key: string, ...}}."""
        user_id = self._user()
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
        self._app._save_user_settings(user_id, clean)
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

    # ── Profiles ────────────────────────────────────────────────────────────────────────────────

    def _user(self) -> int:
        """Profile the page is working as. Each page names it in a header, so two tabs can use
        different profiles. There are no passwords: this separates ratings, it does not protect them."""
        # The same URL answers differently for each profile, so browsers must not reuse answers.
        cherrypy.response.headers["Cache-Control"] = "no-store"
        ids = {p["id"] for p in self._app._list_profiles()}
        header = cherrypy.request.headers.get("X-Photo-Cull-Profile", "")
        if not header:
            if len(ids) == 1:
                return next(iter(ids))
            raise cherrypy.HTTPError(400, "Choose a profile first")
        user_id = self._int(header, -1)
        if user_id not in ids:
            raise cherrypy.HTTPError(401, "This profile no longer exists")
        return user_id

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def profiles(self):
        """All profiles, oldest first: [{id, name, ratings}] (ratings = number of rated photos)."""
        return self._app._list_profiles(count_ratings=True)

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def profile_save(self):
        """Create a profile, or rename one. Payload: {name, id?}. Returns {id, profiles}."""
        payload = cherrypy.request.json or {}
        name = " ".join(str(payload.get("name", "")).split())
        if not 0 < len(name) <= 40:
            raise cherrypy.HTTPError(400, "Profile name must be 1-40 characters")
        user_id = payload.get("id")
        try:
            user_id = self._app._save_profile(name, None if user_id is None else self._int(user_id, -1))
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return {"id": user_id, "profiles": self._app._list_profiles(count_ratings=True)}

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def profile_delete(self):
        """Delete a profile with its ratings and settings. Payload: {id}."""
        payload = cherrypy.request.json or {}
        try:
            self._app._delete_profile(self._int(payload.get("id"), -1))
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return {"ok": True, "profiles": self._app._list_profiles(count_ratings=True)}

    # ── AI features (only when photo_cull_ai is bundled) ─────────────────────────────────────────

    def _ai(self):
        if self._app.ai is None:
            raise cherrypy.HTTPError(404, "AI features are not part of this edition")
        return self._app.ai

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def ai_status(self):
        """Edition and AI state; {"edition": "lite"} when AI is not bundled."""
        if self._app.ai is None:
            return {"edition": "lite", "available": False}
        return self._app.ai.status()

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def ai_config(self):
        """Payload: {model?, forceCpu?}."""
        ai = self._ai()
        payload = cherrypy.request.json or {}
        try:
            ai.configure(str(payload.get("model", "")), payload.get("forceCpu"))
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return ai.status()

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def ai_index(self):
        """Start (or resume) indexing of a folder tree. Payload: {dir}."""
        ai = self._ai()
        payload = cherrypy.request.json or {}
        try:
            root = safe_join(self._app.base_dir, str(payload.get("dir", "")))
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")
        if not root.is_dir():
            raise cherrypy.HTTPError(404, "Not Found")
        try:
            ai.start_indexing(root)
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return ai.status()

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def ai_stop(self):
        ai = self._ai()
        ai.stop()
        return ai.status()

    def _scope_keys(self, dir: str, recursive: bool):
        """Keys of the images in a folder scope, or None for the whole library."""
        try:
            abs_dir = safe_join(self._app.base_dir, dir)
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")
        if not abs_dir.is_dir():
            raise cherrypy.HTTPError(404, "Not Found")
        if recursive and abs_dir == self._app.base_dir.resolve():
            return None
        return {e[1] for e in self._app._list_images(abs_dir, recursive)}

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def ai_search(self, q="", dir="", recursive="", limit="300"):
        """Free-text search over indexed photos; items like /api/images plus a `score`, best first."""
        ai = self._ai()
        user_id = self._user()
        q = str(q).strip()
        if not q or len(q) > 300:
            raise cherrypy.HTTPError(400, "Query must be 1-300 characters")
        try:
            limit = max(1, min(2000, int(limit)))
        except ValueError:
            limit = 300
        allowed = self._scope_keys(dir, str(recursive).lower() in {"1", "true", "yes", "on"})
        try:
            ranked = ai.search_text(q, allowed, limit)
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return self._app._items_for_ranked(ranked, user_id)

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def ai_similar(self, path="", dir="", recursive="", limit="300"):
        """Photos most similar to `path`, best first."""
        ai = self._ai()
        user_id = self._user()
        try:
            key = self._app._rating_key(safe_join(self._app.base_dir, path))
            limit = max(1, min(2000, int(limit)))
        except (ValueError, TypeError):
            raise cherrypy.HTTPError(400, "Bad request")
        allowed = self._scope_keys(dir, str(recursive).lower() in {"1", "true", "yes", "on"})
        try:
            ranked = ai.search_similar(key, allowed, limit)
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return self._app._items_for_ranked(ranked, user_id)

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def ai_suggest(self, tag="", dir="", recursive="", limit="300"):
        """Photos likely to deserve `tag`, learned from the photos that already have it."""
        ai = self._ai()
        user_id = self._user()
        tag = str(tag).strip()
        if not self._app._tag_exists(tag):
            raise cherrypy.HTTPError(404, "Unknown tag")
        try:
            limit = max(1, min(2000, int(limit)))
        except ValueError:
            limit = 300
        allowed = self._scope_keys(dir, str(recursive).lower() in {"1", "true", "yes", "on"})
        try:
            ranked = ai.suggest_tag(tag, allowed, limit)
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return self._app._items_for_ranked(ranked, user_id)

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def ai_suggest_summary(self, dir="", recursive=""):
        """Per tag: number of tagged photos and of likely candidates in scope (null: too few examples)."""
        ai = self._ai()
        allowed = self._scope_keys(dir, str(recursive).lower() in {"1", "true", "yes", "on"})
        try:
            return ai.suggest_summary(allowed)
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def ai_reject(self):
        """Refuse photos as suggestions for a tag. Payload: {paths, tag}."""
        ai = self._ai()
        payload = cherrypy.request.json or {}
        tag = str(payload.get("tag", "")).strip()
        paths = payload.get("paths", [])
        if not self._app._tag_exists(tag) or not isinstance(paths, list):
            raise cherrypy.HTTPError(400, "Bad request")
        keys = []
        for rel_path in paths:
            try:
                abs_path = safe_join(self._app.base_dir, str(rel_path))
            except ValueError:
                continue
            if abs_path.is_file():
                keys.append(self._app._rating_key(abs_path))
        ai.reject_tag(keys, tag)
        return {"ok": True, "rejected": len(keys)}

    # ── Faces / people (AI edition, needs OpenCV) ──────────────────────────────────────────────

    def _faces(self):
        ai = self._app.ai
        if ai is None or ai.faces is None:
            raise cherrypy.HTTPError(404, "Face recognition is not available in this edition")
        return ai.faces

    @staticmethod
    def _int(value, default=None):
        try:
            return int(value)
        except (TypeError, ValueError):
            return default

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_status(self):
        return self._faces().status()

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def faces_index(self):
        """Detect faces in every photo not processed yet, then group them. Payload: {}"""
        faces = self._faces()
        faces.start_indexing(self._app.base_dir)
        return faces.status()

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_group(self):
        faces = self._faces()
        faces.start_grouping()
        return faces.status()

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_stop(self):
        faces = self._faces()
        faces.stop()
        return faces.status()

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_people(self):
        return self._faces().people()

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_groups(self, limit="40"):
        return self._faces().groups(limit=max(1, min(200, self._int(limit, 40))))

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_of(self, person="", offset="0", limit="120", view="all"):
        pid = self._int(person)
        if pid is None or view not in ("all", "candidates", "accepted", "rejected"):
            raise cherrypy.HTTPError(400, "Bad request")
        return self._faces().faces_of(pid, max(0, self._int(offset, 0)), max(1, min(500, self._int(limit, 120))), view)

    @cherrypy.expose
    @cherrypy.tools.json_out()
    def faces_in_photo(self, path=""):
        """The faces found in one photo, with the person each one was given (if any)."""
        try:
            safe_join(self._app.base_dir, path)
        except ValueError:
            raise cherrypy.HTTPError(400, "Bad request")
        try:
            return self._faces().faces_in_photo(path)
        except RuntimeError as exc:
            raise cherrypy.HTTPError(409, str(exc))

    @cherrypy.expose
    def face_crop(self, id=""):
        """Square JPEG thumbnail of one detected face."""
        fid = self._int(id)
        path = self._faces().crop_path(fid) if fid is not None else None
        if path is None:
            raise cherrypy.HTTPError(404, "Not Found")
        cherrypy.response.headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return cherrypy_static.serve_file(str(path), content_type="image/jpeg", disposition="inline")

    @cherrypy.expose
    @cherrypy.tools.json_in()
    @cherrypy.tools.json_out()
    def faces_edit(self):
        """Edit profiles. Payload {action, ...}: assign {faceIds|cluster, personId|name},
        assign_photos {paths, personId|name}, mark_photos {paths, personId|name} (person present without a
        visible face), unmark_photos {paths, personId}, unassign {faceIds},
        confirm {faceIds}, restore {faceIds, personId, confirmedIds}, forget_rejection {faceIds, personId}, rename {personId, name}, delete {personId}, merge {source, target}."""
        faces = self._faces()
        p = cherrypy.request.json or {}
        action = str(p.get("action", ""))
        ids = [i for i in (self._int(v) for v in p.get("faceIds", []) or []) if i is not None]
        try:
            if action == "assign_photos":
                paths = [str(v) for v in p.get("paths", []) or [] if isinstance(v, str)]
                return {"ok": True, **faces.assign_photos(paths, self._int(p.get("personId")), str(p.get("name", "")))}
            if action in ("mark_photos", "unmark_photos"):
                paths = [str(v) for v in p.get("paths", []) or [] if isinstance(v, str)]
                if action == "mark_photos":
                    return {"ok": True, **faces.mark_photos(paths, self._int(p.get("personId")), str(p.get("name", "")))}
                faces.unmark_photos(paths, self._int(p.get("personId"), -1))
                return {"ok": True}
            if action == "assign":
                pid = faces.assign(ids, self._int(p.get("cluster")), self._int(p.get("personId")), str(p.get("name", "")))
                return {"ok": True, "personId": pid}
            if action == "unassign":
                faces.unassign(ids)
            elif action == "confirm":
                faces.confirm(ids)
            elif action == "restore":
                confirmed = [i for i in (self._int(v) for v in p.get("confirmedIds", []) or []) if i is not None]
                faces.restore(ids, self._int(p.get("personId"), -1), confirmed)
            elif action == "forget_rejection":
                faces.forget_rejection(ids, self._int(p.get("personId"), -1))
            elif action == "rename":
                faces.rename(self._int(p.get("personId"), -1), str(p.get("name", "")))
            elif action == "delete":
                faces.delete(self._int(p.get("personId"), -1))
            elif action == "merge":
                faces.merge(self._int(p.get("source"), -1), self._int(p.get("target"), -1))
            else:
                raise cherrypy.HTTPError(400, "Unknown action")
        except ValueError as exc:
            raise cherrypy.HTTPError(409, str(exc))
        return {"ok": True}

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
    PREVIEW_SIZES = (1600, 2560, 3840)      # long-edge buckets the viewer can ask for
    PREVIEW_DEFAULT_SIZE = 2560
    PREVIEW_QUALITY = 88
    PREVIEW_CACHE_MAX_BYTES = 2 * 1024 ** 3  # oldest previews are evicted beyond this
    PREVIEW_PRUNE_EVERY = 25                 # check the cache size every N generated previews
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
        self.preview_dir = self.data_dir / ".previews"
        self.preview_dir.mkdir(parents=True, exist_ok=True)
        self._preview_counter = 0
        self._prune_lock = threading.Lock()
        self._preview_counter_lock = threading.Lock()
        cpus = os.cpu_count() or 4
        self._thumb_slots = threading.BoundedSemaphore(max(2, min(8, cpus)))
        self._thumb_locks = [threading.Lock() for _ in range(64)]
        self._warm_lock = threading.Lock()
        self._warm_generation = 0
        self._load_progress_lock = threading.Lock()
        self._load_progress: dict[str, dict] = {}
        self._init_db()
        self.ai = photo_cull_ai.AIService(self) if photo_cull_ai is not None else None
        self.api = ApiHandler(self)
        self.watcher = photo_cull_watch.LibraryWatcher(
            base_dir, is_image_file, ignore=[data_dir, self.cache_dir, self.preview_dir])

    def start_watching(self):
        """Start tracking changes to the photo folder (no-op if watchdog is unavailable)."""
        return self.watcher.start()

    def _connect(self):
        """Open the database. WAL lets readers and the UI's small writes proceed while a
        background indexer (AI / faces) is writing; the timeout covers brief write overlaps."""
        con = sqlite3.connect(self.db_path, timeout=30)
        con.execute("PRAGMA busy_timeout = 30000")
        con.execute("PRAGMA synchronous = NORMAL")
        return con

    def _init_db(self):
        with self._connect() as con:
            con.execute("PRAGMA journal_mode = WAL")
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
            # Photos the user refused as suggestions for a tag (used by the AI edition).
            con.execute(
                "CREATE TABLE IF NOT EXISTS tag_rejections "
                "(path TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (path, tag))"
            )
            con.execute(
                "CREATE TABLE IF NOT EXISTS settings "
                "(key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
        self._init_profiles()

    def _init_profiles(self):
        """Create the per-profile tables. A database from before profiles existed is converted: its
        ratings and UI settings go to the first profile, and a copy of the file is kept."""
        con = self._connect()
        try:
            columns = {row[1] for row in con.execute("PRAGMA table_info(ratings)")}
            legacy = bool(columns) and "user_id" not in columns
            if legacy and con.execute("SELECT 1 FROM ratings LIMIT 1").fetchone():
                self._backup_db(con)
            con.isolation_level = None      # explicit transaction: all of the conversion or nothing
            con.execute("BEGIN IMMEDIATE")
            try:
                con.execute(
                    "CREATE TABLE IF NOT EXISTS users "
                    "(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, "
                    "position INTEGER NOT NULL)"
                )
                con.execute(
                    "CREATE TABLE IF NOT EXISTS user_settings "
                    "(user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, "
                    "PRIMARY KEY (user_id, key))"
                )
                first = con.execute("SELECT id FROM users ORDER BY position LIMIT 1").fetchone()
                user_id = first[0] if first else self._insert_profile(con, "Default")
                if legacy:
                    con.execute("ALTER TABLE ratings RENAME TO ratings_old")
                con.execute(
                    "CREATE TABLE IF NOT EXISTS ratings "
                    "(user_id INTEGER NOT NULL, path TEXT NOT NULL, rating TEXT NOT NULL, "
                    "PRIMARY KEY (user_id, path)) WITHOUT ROWID"
                )
                if legacy:
                    con.execute(
                        "INSERT INTO ratings (user_id, path, rating) SELECT ?, path, rating FROM ratings_old",
                        (user_id,),
                    )
                    con.execute("DROP TABLE ratings_old")
                    # "ai.*" settings describe the shared index and stay in `settings`.
                    con.execute(
                        "INSERT INTO user_settings (user_id, key, value) "
                        "SELECT ?, key, value FROM settings WHERE key NOT LIKE 'ai.%'", (user_id,)
                    )
                    con.execute("DELETE FROM settings WHERE key NOT LIKE 'ai.%'")
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
        finally:
            con.close()

    def _backup_db(self, con):
        """Copy the database next to itself; an existing copy is never overwritten."""
        target = self.data_dir / ".ratings.before-profiles.db"
        if target.exists():
            return
        partial = self.data_dir / ".ratings.before-profiles.tmp"
        copy = sqlite3.connect(partial)
        try:
            con.backup(copy)
        finally:
            copy.close()
        partial.replace(target)

    @staticmethod
    def _insert_profile(con, name: str) -> int:
        # Random ids: a browser that remembers a profile of one library must not match another
        # library's profile by accident. 48 bits are exact in JavaScript.
        user_id = secrets.randbelow(2 ** 48) + 1
        con.execute(
            "INSERT INTO users (id, name, position) "
            "VALUES (?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM users))", (user_id, name)
        )
        return user_id

    def _list_profiles(self, count_ratings: bool = False) -> list[dict]:
        with self._connect() as con:
            rows = con.execute("SELECT id, name FROM users ORDER BY position").fetchall()
            if not count_ratings:
                return [{"id": i, "name": n} for i, n in rows]
            counts = dict(con.execute("SELECT user_id, COUNT(*) FROM ratings GROUP BY user_id").fetchall())
        return [{"id": i, "name": n, "ratings": counts.get(i, 0)} for i, n in rows]

    def _save_profile(self, name: str, user_id: int | None = None) -> int:
        """Create a profile (user_id None) or rename one; returns its id."""
        try:
            with self._connect() as con:
                if user_id is None:
                    return self._insert_profile(con, name)
                if not con.execute("UPDATE users SET name = ? WHERE id = ?", (name, user_id)).rowcount:
                    raise ValueError("Unknown profile")
                return user_id
        except sqlite3.IntegrityError:
            raise ValueError(f"Profile '{name}' already exists") from None

    def _delete_profile(self, user_id: int):
        with self._connect() as con:
            con.execute("BEGIN IMMEDIATE")      # the "last profile" check must hold until the delete
            ids = [r[0] for r in con.execute("SELECT id FROM users")]
            if user_id not in ids:
                raise ValueError("Unknown profile")
            if len(ids) == 1:
                raise ValueError("The last profile cannot be deleted")
            con.execute("DELETE FROM ratings WHERE user_id = ?", (user_id,))
            con.execute("DELETE FROM user_settings WHERE user_id = ?", (user_id,))
            con.execute("DELETE FROM users WHERE id = ?", (user_id,))

    def _get_user_settings(self, user_id: int) -> dict:
        with self._connect() as con:
            return dict(con.execute(
                "SELECT key, value FROM user_settings WHERE user_id = ?", (user_id,)).fetchall())

    def _save_user_settings(self, user_id: int, values: dict):
        with self._connect() as con:
            con.executemany(
                "INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?) "
                "ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value",
                [(user_id, k, v) for k, v in values.items()],
            )

    def _get_settings(self) -> dict:
        """Settings of the whole library (AI model, ...), shared by all profiles."""
        with self._connect() as con:
            return dict(con.execute("SELECT key, value FROM settings").fetchall())

    def _save_settings(self, values: dict):
        with self._connect() as con:
            con.executemany(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                list(values.items()),
            )

    def _get_all_ratings(self, user_id: int) -> dict:
        with self._connect() as con:
            return dict(con.execute(
                "SELECT path, rating FROM ratings WHERE user_id = ?", (user_id,)).fetchall())

    def _get_other_ratings(self, user_id: int) -> dict:
        """{path: [sum, count]} of the ratings given by the other profiles."""
        with self._connect() as con:
            rows = con.execute(
                "SELECT path, SUM(CAST(rating AS INTEGER)), COUNT(*) FROM ratings "
                "WHERE user_id <> ? GROUP BY path", (user_id,)).fetchall()
        return {path: [total, count] for path, total, count in rows}

    def _get_all_image_metadata(self) -> dict:
        with self._connect() as con:
            rows = con.execute("SELECT path, date, time, exif, mtime FROM image_metadata").fetchall()
        return {r[0]: (r[1] or "", r[2] or "", r[3] or "", int(r[4] or 0)) for r in rows}

    def _get_all_image_tags(self) -> dict:
        with self._connect() as con:
            rows = con.execute(
                "SELECT it.path, it.tag FROM image_tags it "
                "JOIN tags t ON t.name = it.tag ORDER BY t.position, t.name"
            ).fetchall()
        result: dict[str, list[str]] = {}
        for path, tag in rows:
            result.setdefault(path, []).append(tag)
        return result

    def _get_all_image_people(self) -> dict:
        """Names of the recognised people of each photo (AI edition only)."""
        faces = self.ai.faces if self.ai is not None else None
        return faces.people_by_path() if faces is not None else {}

    def _list_tags(self) -> list[dict]:
        with self._connect() as con:
            rows = con.execute("SELECT name, color FROM tags ORDER BY position, name").fetchall()
        return [{"name": n, "color": c} for n, c in rows]

    def _tag_exists(self, name: str) -> bool:
        with self._connect() as con:
            return con.execute("SELECT 1 FROM tags WHERE name = ?", (name,)).fetchone() is not None

    def _save_tag(self, name: str, color: str, old_name: str = ""):
        with self._connect() as con:
            if old_name and old_name != name:
                if con.execute("SELECT 1 FROM tags WHERE name = ?", (name,)).fetchone():
                    raise ValueError(f"Tag '{name}' already exists")
                cur = con.execute(
                    "UPDATE tags SET name = ?, color = ? WHERE name = ?", (name, color, old_name)
                )
                if cur.rowcount:
                    con.execute("UPDATE image_tags SET tag = ? WHERE tag = ?", (name, old_name))
                    con.execute("UPDATE tag_rejections SET tag = ? WHERE tag = ?", (name, old_name))
                    self._rename_tag_shortcuts(con, old_name, name)
                    return
            exists = con.execute("SELECT 1 FROM tags WHERE name = ?", (name,)).fetchone()
            if exists:
                con.execute("UPDATE tags SET color = ? WHERE name = ?", (color, name))
            else:
                pos = con.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM tags").fetchone()[0]
                con.execute(
                    "INSERT INTO tags (name, color, position) VALUES (?, ?, ?)", (name, color, pos)
                )

    @staticmethod
    def _rename_tag_shortcuts(con, old_name: str, name: str):
        """Tags are shared but shortcuts are per profile: keep every profile's key on the renamed tag."""
        for user_id, value in con.execute(
                "SELECT user_id, value FROM user_settings WHERE key = 'keyBindings'").fetchall():
            try:
                bindings = json.loads(value)
            except ValueError:
                continue
            if isinstance(bindings, dict) and f"tag:{old_name}" in bindings:
                bindings[f"tag:{name}"] = bindings.pop(f"tag:{old_name}")
                con.execute("UPDATE user_settings SET value = ? WHERE user_id = ? AND key = 'keyBindings'",
                            (json.dumps(bindings), user_id))

    def _delete_tag(self, name: str):
        with self._connect() as con:
            con.execute("DELETE FROM image_tags WHERE tag = ?", (name,))
            con.execute("DELETE FROM tag_rejections WHERE tag = ?", (name,))
            con.execute("DELETE FROM tags WHERE name = ?", (name,))

    def _apply_tag(self, keys: list[str], tag: str, add: bool):
        with self._connect() as con:
            if add:
                con.executemany(
                    "INSERT OR IGNORE INTO image_tags (path, tag) VALUES (?, ?)",
                    [(k, tag) for k in keys],
                )
                con.executemany(
                    "DELETE FROM tag_rejections WHERE path = ? AND tag = ?", [(k, tag) for k in keys]
                )
            else:
                con.executemany(
                    "DELETE FROM image_tags WHERE path = ? AND tag = ?",
                    [(k, tag) for k in keys],
                )

    def _items_for_ranked(self, ranked: list, user_id: int) -> list:
        """Build /api/images-style items for [(key, score), ...], dropping files that vanished."""
        ratings = self._get_all_ratings(user_id)
        others = self._get_other_ratings(user_id)
        metadata = self._get_all_image_metadata()
        tags = self._get_all_image_tags()
        people = self._get_all_image_people()
        items = []
        for key, score in ranked:
            abs_path = self.base_dir / key
            if not abs_path.is_file():
                continue
            meta = metadata.get(key)
            if meta is None:
                date, time_ = self._file_modified_metadata(abs_path)
                meta = (date, time_, "", 0)
            item = {
                "name": abs_path.name, "path": key.replace("\\", "/"),
                "date": meta[0], "time": meta[1], "exif": meta[2], "mtime": meta[3],
                "rating": ratings.get(key, ""), "tags": tags.get(key, []),
                "people": people.get(key, []), "score": round(score, 4),
            }
            if key in others:
                item["others"] = others[key]
            items.append(item)
        return items

    def _rating_key(self, abs_path: Path) -> str:
        """Return a key relative to the base_dir."""
        return str(abs_path.relative_to(self.base_dir))

    def _set_rating(self, user_id: int, abs_path: Path, rating: str):
        key = self._rating_key(abs_path)
        with self._connect() as con:
            con.execute(
                "INSERT INTO ratings (user_id, path, rating) VALUES (?, ?, ?) "
                "ON CONFLICT(user_id, path) DO UPDATE SET rating = excluded.rating",
                (user_id, key, rating),
            )

    def _clear_rating(self, user_id: int, abs_path: Path):
        key = self._rating_key(abs_path)
        with self._connect() as con:
            con.execute("DELETE FROM ratings WHERE user_id = ? AND path = ?", (user_id, key))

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

    def _list_images(self, abs_dir: Path, recursive: bool) -> list:
        """List image files as sorted (abs_path, key, name, rel_dir) tuples.

        `key` is the path relative to base_dir (the DB key); `rel_dir` is the containing directory
        relative to base_dir with "/" separators ("" for the root). Plain string operations keep this
        fast for tens of thousands of files, where pathlib's per-object overhead dominates.
        """
        base = str(self.base_dir)
        found = []

        def collect(root: str, names):
            rel_root = os.path.relpath(root, base)
            if rel_root == ".":
                prefix, rel_dir = "", ""
            else:
                prefix, rel_dir = rel_root + os.sep, rel_root.replace("\\", "/")
            for name in names:
                found.append((os.path.join(root, name), prefix + name, name, rel_dir))

        if recursive:
            for root, dirs, files in os.walk(str(abs_dir)):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                collect(root, [f for f in files if not f.startswith(".") and is_image_file(f)])
            found.sort(key=lambda e: e[0].lower())
        else:
            with os.scandir(abs_dir) as it:
                names = [e.name for e in it if is_image_file(e.name) and e.is_file()]
            collect(str(abs_dir), names)
            found.sort(key=lambda e: e[2].lower())
        return found

    def _sync_metadata(self, entries: list, progress_callback=None):
        """Keep metadata rows in step with the given image files (see _list_images).

        Rows are (re)built only for new files or files whose mtime/size changed, so opening an
        already scanned folder costs one stat() per image and no image decoding. Rows of files that
        disappeared from the listed directories are removed.
        """
        total_entries = len(entries)
        dir_rels = {entry[3] for entry in entries}
        current_keys = {entry[1] for entry in entries}

        with self._connect() as con:
            known = {
                row[0]: (row[1], row[2])
                for row in con.execute("SELECT path, mtime, size FROM image_metadata")
            }
            gone = []
            for db_key in known:
                if db_key in current_keys:
                    continue
                normalized_key = str(db_key).replace("\\", "/")
                parent_dir = normalized_key.rsplit("/", 1)[0] if "/" in normalized_key else ""
                if parent_dir in dir_rels:
                    gone.append((db_key,))
            if gone:
                con.executemany("DELETE FROM image_metadata WHERE path = ?", gone)

            stale = []
            for checked, (abs_str, key, _name, _rel_dir) in enumerate(entries, start=1):
                try:
                    st = os.stat(abs_str)
                except OSError:
                    continue
                if known.get(key) != (st.st_mtime, st.st_size):
                    stale.append((abs_str, key, st))
                if progress_callback is not None and checked % 500 == 0:
                    progress_callback(checked, total_entries)

            def extract(item):
                abs_str, key, st = item
                shot_date, shot_time, exif_info = self._extract_exif_metadata_from_file(Path(abs_str))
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
                            row,
                        )
                        if progress_callback is not None and done % 20 == 0:
                            progress_callback(total_entries - len(stale) + done, total_entries)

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

    def _cache_path(self, root: Path, abs_path: Path, suffix: str = "") -> Path:
        """Cache file for abs_path under root. The original extension is kept in the name, so
        a.jpg and a.png in one folder do not share (and overwrite) the same cache entry."""
        rel = abs_path.relative_to(self.base_dir)
        return root / rel.with_name(f"{rel.name}{suffix}.jpg")

    def _thumb_path(self, abs_path: Path) -> Path:
        """Return where the (always JPEG) thumbnail for abs_path lives in the cache."""
        return self._cache_path(self.cache_dir, abs_path)

    def _preview_path(self, abs_path: Path, size: int) -> Path:
        return self._cache_path(self.preview_dir, abs_path, f".{size}")

    def _ensure_cached(self, abs_path: Path, dest: Path, render) -> Path:
        """Return `dest`, calling render(abs_path, dest) first when it is missing or older than the source."""
        try:
            source_mtime = abs_path.stat().st_mtime
        except OSError:
            return dest

        def is_fresh() -> bool:
            try:
                return dest.stat().st_mtime >= source_mtime
            except OSError:
                return False

        if is_fresh():
            return dest

        # One generator per file at a time (striped locks), and a global cap on concurrent decodes.
        with self._thumb_locks[hash(dest) % len(self._thumb_locks)]:
            if is_fresh():
                return dest
            with self._thumb_slots:
                render(abs_path, dest)
        return dest

    def _ensure_thumbnail(self, abs_path: Path) -> Path:
        """Return the cached thumbnail path, generating or refreshing it when needed."""
        return self._ensure_cached(abs_path, self._thumb_path(abs_path), self._generate_thumbnail)

    def _ensure_preview(self, abs_path: Path, size: int):
        """Return a cached screen-sized JPEG, or None when the original should be served instead
        (animated GIFs, and images that are not larger than the requested size)."""
        if abs_path.suffix.lower() == ".gif":
            return None
        dest = self._preview_path(abs_path, size)
        self._ensure_cached(abs_path, dest, lambda a, d: self._generate_preview(a, d, size))
        return dest if dest.is_file() else None

    def _render_jpeg(self, abs_path: Path, dest: Path, max_size: tuple, quality: int,
                     keep_icc: bool = False, only_if_larger: bool = False) -> bool:
        """Write a downscaled JPEG of abs_path to dest atomically. Returns True if written."""
        tmp = dest.with_name(f"{dest.stem}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            with Image.open(abs_path) as img:
                if only_if_larger and img.width <= max_size[0] and img.height <= max_size[1]:
                    return False
                icc = img.info.get("icc_profile") if keep_icc else None
                # Shrink first: for JPEG this lets the decoder work at reduced scale (DCT scaling).
                # Rotating afterwards touches the small image instead of the full-resolution frame.
                img.thumbnail(max_size, Image.LANCZOS)
                img = ImageOps.exif_transpose(img)
                if img.mode not in ("RGB", "L"):
                    img = img.convert("RGB")
                    icc = None   # the profile described the original colour mode
                save_args = {"format": "JPEG", "quality": quality}
                if icc:
                    save_args["icc_profile"] = icc
                img.save(tmp, **save_args)
            os.replace(tmp, dest)
            return True
        except Exception as exc:
            cherrypy.log(f"Image render error for {abs_path}: {exc}")
            return False
        finally:
            try:
                tmp.unlink()
            except OSError:
                pass

    def _generate_thumbnail(self, abs_path: Path, thumb: Path):
        self._render_jpeg(abs_path, thumb, self.THUMB_MAX_SIZE, self.THUMB_QUALITY)

    def _generate_preview(self, abs_path: Path, dest: Path, size: int):
        written = self._render_jpeg(
            abs_path, dest, (size, size), self.PREVIEW_QUALITY, keep_icc=True, only_if_larger=True
        )
        if written:
            with self._preview_counter_lock:
                self._preview_counter += 1
                due = self._preview_counter % self.PREVIEW_PRUNE_EVERY == 1
            if due:
                threading.Thread(target=self._prune_previews, name="preview-prune", daemon=True).start()

    def _prune_previews(self):
        """Evict the least recently used previews once the cache exceeds its size cap."""
        if not self._prune_lock.acquire(blocking=False):
            return
        try:
            files = []
            total = 0
            for root, _dirs, names in os.walk(self.preview_dir):
                for name in names:
                    if not name.endswith(".jpg"):
                        continue
                    path = os.path.join(root, name)
                    try:
                        st = os.stat(path)
                    except OSError:
                        continue
                    files.append((st.st_mtime, st.st_size, path))
                    total += st.st_size
            if total <= self.PREVIEW_CACHE_MAX_BYTES:
                return
            target = self.PREVIEW_CACHE_MAX_BYTES * 0.8
            for _mtime, size, path in sorted(files):
                try:
                    os.remove(path)
                except OSError:
                    continue
                total -= size
                if total <= target:
                    break
        finally:
            self._prune_lock.release()

    def _start_thumbnail_warmup(self, image_entries: list):
        """Pre-generate missing thumbnails of the folder just opened, in the background.

        Starting a new warm-up (e.g. after switching folder) cancels the previous one.
        """
        with self._warm_lock:
            self._warm_generation += 1
            generation = self._warm_generation
        entries = [Path(entry[0]) for entry in image_entries[: self.WARMUP_LIMIT]]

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

    # Installable app. Both are served from the root (CherryPy maps the dot to an underscore): a service
    # worker only controls pages below its own path.
    @cherrypy.expose
    def manifest_webmanifest(self):
        cherrypy.response.headers["Cache-Control"] = "no-cache"
        return cherrypy_static.serve_file(
            str(_resource_root().resolve() / "static" / "manifest.webmanifest"), content_type="application/manifest+json")

    @cherrypy.expose
    def sw_js(self):
        cherrypy.response.headers["Cache-Control"] = "no-cache"
        return cherrypy_static.serve_file(
            str(_resource_root().resolve() / "static" / "sw.js"), content_type="text/javascript")

    @cherrypy.expose
    def index(self, **kwargs):
        """Serve the single-page application shell."""
        return """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <title>Photo Cull</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" type="image/png" href="/static/icon-192.png">
  <link rel="apple-touch-icon" href="/static/apple-touch-icon.png">
  <meta name="theme-color" content="#111111">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="Photo Cull">
  <link rel="stylesheet" href="/static/app.css">
</head>
<body>
  <div id="m-bar">
    <button id="m-folders" class="when-browsing" type="button" aria-label="Folders">&#9776;</button>
    <button id="m-clear" class="when-selecting" type="button" aria-label="Clear the selection">&#10005;</button>
    <span id="m-title" aria-live="polite"></span>
    <button id="m-refresh" type="button" aria-label="View out of date: refresh">&#8635;</button>
    <button id="m-options" class="when-browsing" type="button">Options</button>
    <button id="m-all" class="when-selecting" type="button">Select all</button>
  </div>
  <header id="header">
    <h1>Photo Cull</h1>
        <span id="photo-stats" aria-live="polite">
            <span id="stats-total">Total: 0</span>
            <div id="stats-bar-wrap"><div id="stats-bar"></div></div>
        </span>
    <div class="hgroup" role="group" aria-label="Display">
        <label for="cols-input">Columns:</label>
        <input type="number" id="cols-input" min="1" max="20" value="4">
        <button id="fit-toggle" title="Toggle fill / fit image mode">View: Fill</button>
        <button id="info-toggle" title="Toggle image info overlay">Info: Off</button>
        <button id="rating-toggle" title="Toggle image ratings overlay">Ratings: Off</button>
        <button id="average-toggle" class="hidden" title="Show the average rating of all profiles next to yours">Average: Off</button>
    </div>
    <div class="hgroup" role="group" aria-label="Order and grouping">
        <button id="directory-scope-toggle" title="Include subdirectories (A)">Scope: Current folder</button>
        <button id="sort-toggle" title="Cycle sort mode">Sort: Name</button>
        <button id="sort2-toggle" title="Cycle secondary sort mode">Then: Name</button>
        <button id="group-toggle" title="Show/hide rating group separators">Groups: On</button>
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
    </div>
    <div class="hgroup" role="group" aria-label="Filters">
        <select id="rating-filter" title="Filter images by rating"></select>
        <select id="tag-filter" title="Filter images by tag"></select>
        <select id="person-filter" class="hidden" title="Filter images by recognised person"></select>
        <button id="changes-badge" class="hidden" title="Photos or folders were added, removed or changed outside the app. Click to reload."></button>
        <button id="stale-badge" class="hidden" title="Filters or sorting no longer match the edited images. Click to refresh the view."></button>
    </div>
    <div class="hgroup" role="group" aria-label="Search">
        <form id="ai-search-form" class="hidden" autocomplete="off">
            <input id="ai-search-input" type="search" maxlength="300" placeholder="Search photos, any language (/)" title="Describe what you look for, e.g. &quot;a red motorcycle&quot; (/)">
            <button type="submit" id="ai-search-btn" title="Search the current folder scope">Search</button>
        </form>
        <button id="ai-similar-btn" class="hidden" title="Find photos similar to the active photo">Similar</button>
    </div>
    <div class="hgroup" role="group" aria-label="Actions">
        <button id="assign-person-btn" class="hidden" title="Pick a face and say who it is (Shift+P)">Identify faces</button>
        <button id="download-btn" title="Download selected images (Z)">Download</button>
    </div>
    <div class="hgroup" role="group" aria-label="Library and application">
        <div id="manage-wrap">
            <button id="manage-btn" type="button" aria-haspopup="true" aria-expanded="false" title="Manage tags, people and AI">Manage &#9662;</button>
            <div id="manage-menu" class="hidden" role="menu">
                <button id="tags-btn" role="menuitem" title="Manage tags">Tags&hellip;</button>
                <button id="people-btn" role="menuitem" class="hidden" title="Face recognition and people profiles">People&hellip;</button>
                <button id="ai-btn" role="menuitem" class="hidden" title="AI index and settings">AI index&hellip;</button>
                <button id="profiles-btn" role="menuitem" title="Profiles: each one has its own ratings and settings">Profiles&hellip;</button>
                <button id="install-btn" role="menuitem" class="hidden" title="Open Photo Cull in its own window, from its own icon">Install app&hellip;</button>
            </div>
        </div>
        <button id="profile-current" class="hidden" title="Switch profile"></button>
        <button id="theme-toggle" title="Cycle theme: light, dark, system">Theme: System</button>
        <button id="help-toggle" title="Show help and shortcuts">?</button>
        <button id="sidebar-toggle" title="Toggle directory tree">Directories &#9776;</button>
    </div>
  </header>
  <div id="results-bar">
    <button id="search-badge" class="hidden" title="Leave the search results and go back to the folder"></button>
    <span id="suggest-actions" class="hidden">
        <span id="suggest-hint">Select the photos that really match, then:</span>
        <button id="suggest-accept" type="button" title="Add the tag to the selected photos">Tag selected</button>
        <button id="suggest-reject" type="button" title="Remove the selected photos from these suggestions; they will not be suggested for this tag again">Not this tag</button>
        <button id="suggest-done" type="button" title="Stop reviewing and go back to the folder">Done</button>
    </span>
  </div>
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
                <span id="fullpage-average" class="cell-info-chip average"></span>
                <span id="fullpage-tags" class="cell-tags"></span>
            </div>
    </div>
        <span id="fullpage-counter" class="cell-info-chip"></span>
  </div>
  <div id="m-actions" role="group" aria-label="Rating and actions"><button id="m-more" type="button">More</button></div>
  <button id="m-viewer-close" type="button" aria-label="Close the photo">&#10005;</button>
  <div id="m-backdrop"></div>
  <div id="m-sheet" role="dialog" aria-label="Tags and actions"></div>
    <div id="help-modal" class="hidden" role="dialog" aria-modal="true" aria-labelledby="help-title">
        <div id="help-panel">
            <div id="help-brand">
                <h2 id="help-app-name">Photo Cull</h2>
                <p id="help-copyright">Copyright 2026 <a href="https://www.esuli.it" target="_blank" rel="noopener noreferrer">Andrea Esuli</a></p>
                <p id="help-license">License: <a href="/license" target="_blank" rel="noopener noreferrer">BSD 3-Clause</a></p>
                <details id="help-credits" class="hidden">
                    <summary>AI edition: third-party models and libraries</summary>
                    <p>The models below are downloaded on first use and are not covered by the Photo Cull license. Each keeps its own license.</p>
                    <ul>
                        <li data-needs="ai"><a href="https://huggingface.co/visheratin/nllb-clip-base-siglip" target="_blank" rel="noopener noreferrer">NLLB-CLIP SigLIP base</a> (search, similar photos, tag suggestions), by Visheratin, ONNX export by Immich: <strong>CC BY-NC 4.0, non-commercial use only</strong>. Choose the XLM-Roberta model in the AI dialog for commercial use.</li>
                        <li data-needs="ai"><a href="https://huggingface.co/laion/CLIP-ViT-B-32-xlm-roberta-base-laion5B-s13B-b90k" target="_blank" rel="noopener noreferrer">CLIP ViT-B/32 XLM-Roberta base, LAION-5B</a> (same uses), OpenCLIP / LAION, ONNX export by Immich: MIT.</li>
                        <li data-needs="faces"><a href="https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet" target="_blank" rel="noopener noreferrer">YuNet</a> face detector, by Shiqi Yu, from the OpenCV Zoo: MIT.</li>
                        <li data-needs="faces"><a href="https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface" target="_blank" rel="noopener noreferrer">SFace</a> face recognition, by Zhong et al., from the OpenCV Zoo: Apache-2.0.</li>
                        <li data-needs="ai">Libraries: ONNX Runtime (MIT), OpenCV (Apache-2.0), NumPy (BSD-3-Clause), Hugging Face Tokenizers (Apache-2.0).</li>
                    </ul>
                </details>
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
    <div id="profiles-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="profiles-title">
        <div class="dialog-panel">
            <div class="dialog-head">
                <h2 id="profiles-title">Profiles</h2>
                <button id="profiles-close" type="button">Close</button>
            </div>
            <div class="dialog-body">
                <div id="profiles-list"></div>
                <form id="profile-add-form">
                    <input id="profile-add-name" type="text" maxlength="40" placeholder="New profile name" autocomplete="off">
                    <button type="submit">Add</button>
                </form>
                <p id="profiles-error" class="dialog-error"></p>
                <p class="dialog-hint">Each profile has its own ratings, shortcuts and view preferences. Tags and people are shared. Profiles have no password: anyone who can open Photo Cull can use any of them.</p>
            </div>
        </div>
    </div>
    <div id="assign-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="assign-title">
        <div class="dialog-panel">
            <div class="dialog-head">
                <h2 id="assign-title">Who is in the photo?</h2>
                <button id="assign-close" type="button">Close</button>
            </div>
            <div class="dialog-body">
                <p id="assign-count" class="dialog-hint"></p>
                <div id="assign-faces-wrap" class="hidden">
                    <div id="assign-photo"><img id="assign-photo-img" alt=""><div id="assign-boxes"></div></div>
                    <p class="dialog-hint">Click the face you want to name. Faces that already have a name can be cleared.</p>
                    <div id="assign-faces" class="face-grid"></div>
                </div>
                <div id="assign-marked-wrap" class="hidden">
                    <p class="dialog-hint">In this photo without a visible face:</p>
                    <div id="assign-marked"></div>
                </div>
                <form id="assign-form" autocomplete="off">
                    <div class="ai-row">
                        <input id="assign-name" type="text" maxlength="40" list="people-names" placeholder="Person name (existing or new)">
                        <button id="assign-submit" type="submit">Assign to face</button>
                        <button id="assign-noface" type="button" title="The person is in the photo but no face shows (from behind, face covered...). Other faces in the photo are ignored.">Add without a face</button>
                    </div>
                </form>
                <p id="assign-error" class="dialog-error"></p>
                <p id="assign-multi-hint" class="dialog-hint hidden">With several photos selected, the face that looks most like this person is confirmed in each one (the largest face, for a new person). Faces already confirmed as someone else are left alone. To choose faces yourself, select a single photo.</p>
            </div>
        </div>
    </div>
    <div id="people-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="people-title">
        <div class="dialog-panel wide">
            <div class="dialog-head">
                <h2 id="people-title">People</h2>
                <button id="people-close" type="button">Close</button>
            </div>
            <div class="dialog-body">
                <div id="people-overview">
                    <p id="people-summary"></p>
                    <div id="people-progress-wrap" class="hidden"><div id="people-progress-bar"></div></div>
                    <p id="people-message"></p>
                    <div class="ai-actions">
                        <button id="people-detect-btn" type="button">Detect faces in all photos</button>
                        <button id="people-stop-btn" type="button" class="hidden">Stop</button>
                        <button id="people-group-btn" type="button" title="Recompute the automatic matches and the groups of unknown faces">Regroup</button>
                    </div>
                    <p id="people-error" class="dialog-error"></p>
                    <div class="people-list-head">
                        <h3>Profiles</h3>
                        <select id="people-sort" aria-label="Sort profiles">
                            <option value="popular">Sort: Most photos</option>
                            <option value="name">Sort: Name</option>
                        </select>
                    </div>
                    <div id="people-list"></div>
                    <h3>Groups to name</h3>
                    <p class="dialog-hint">Faces that look alike are grouped automatically. Type a name and press Assign to create (or extend) a profile; the other photos of that person are then found automatically and flagged “to verify”.</p>
                    <div id="people-groups"></div>
                    <datalist id="people-names"></datalist>
                </div>
                <div id="people-detail" class="hidden">
                    <div class="people-detail-head">
                        <button id="person-back" type="button">&larr; Back</button>
                        <input id="person-name" type="text" maxlength="40" aria-label="Profile name">
                        <button id="person-rename" type="button">Rename</button>
                        <select id="person-merge" title="Merge this profile into another one"></select>
                        <button id="person-delete" type="button">Delete profile</button>
                    </div>
                    <div class="person-tabs" role="tablist">
                        <button type="button" class="person-tab active" data-view="candidates" role="tab" title="Faces matched automatically that still need your check">Candidates</button>
                        <button type="button" class="person-tab" data-view="accepted" role="tab" title="Faces you confirmed as this person">Accepted</button>
                        <button type="button" class="person-tab" data-view="rejected" role="tab" title="Faces you said are not this person">Rejected</button>
                    </div>
                    <div class="ai-actions">
                        <button id="person-show" type="button">Show photos</button>
                        <button id="person-confirm" type="button">Confirm selected</button>
                        <button id="person-reject" type="button" title="These faces are somebody else: say who, or skip">Not this person&hellip;</button>
                        <button id="person-restore" type="button" class="hidden" title="These faces are this person after all">It is this person</button>
                        <button id="person-forget" type="button" class="hidden" title="Stop excluding these faces: they may be matched to this person again">Forget rejection</button>
                    </div>
                    <p id="person-hint" class="dialog-hint">Faces matched automatically that still need your check. Select them and press Confirm, or Not this person…; they then leave this list.</p>
                    <div id="person-faces" class="face-grid"></div>
                </div>
            </div>
        </div>
    </div>
    <div id="undo-toast" class="hidden" role="status">
        <span id="undo-text"></span>
        <button id="undo-btn" type="button">Undo</button>
    </div>
    <div id="reassign-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="reassign-title">
        <div class="dialog-panel">
            <div class="dialog-head">
                <h2 id="reassign-title">Who is it, then?</h2>
                <button id="reassign-close" type="button">Cancel</button>
            </div>
            <div class="dialog-body">
                <p id="reassign-info" class="dialog-hint"></p>
                <form id="reassign-form" autocomplete="off">
                    <div class="ai-row">
                        <input id="reassign-name" type="text" maxlength="40" list="people-names" placeholder="Correct person (existing or new)">
                        <button id="reassign-submit" type="submit">Assign</button>
                        <button id="reassign-skip" type="button" title="Just remove them from this person; they stay unknown">Skip</button>
                    </div>
                </form>
                <p id="reassign-error" class="dialog-error"></p>
            </div>
        </div>
    </div>
    <div id="ai-modal" class="dialog-modal hidden" role="dialog" aria-modal="true" aria-labelledby="ai-title">
        <div class="dialog-panel">
            <div class="dialog-head">
                <h2 id="ai-title">AI search</h2>
                <button id="ai-close" type="button">Close</button>
            </div>
            <div class="dialog-body">
                <p id="ai-summary"></p>
                <label class="ai-row">Model
                    <select id="ai-model"></select>
                </label>
                <label class="ai-row"><input id="ai-cpu" type="checkbox"> Force CPU (ignore the GPU)</label>
                <div id="ai-progress-wrap" class="hidden"><div id="ai-progress-bar"></div></div>
                <p id="ai-message"></p>
                <div class="ai-actions">
                    <button id="ai-index-btn" type="button"></button>
                    <button id="ai-stop-btn" type="button" class="hidden">Stop</button>
                </div>
                <h3 id="ai-tags-title">Tag suggestions</h3>
                <p class="dialog-hint">Learns from the photos already given each tag (at least 3 indexed ones) and finds more in the current folder scope. Rejected photos are not proposed again.</p>
                <div class="ai-actions"><button id="ai-tags-btn" type="button">Analyze all tags</button></div>
                <div id="ai-tags-list"></div>
                <p class="dialog-hint">Indexing is incremental and can be stopped and resumed: only new or changed photos are processed. Search covers indexed photos in the current folder scope (see "Scope"), or the whole library when the root folder is open with subfolders included. Press / to jump to the search box.</p>
                <p id="ai-error" class="dialog-error"></p>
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

    def _image_for_request(self, path: str) -> Path:
        try:
            abs_path = safe_join(self.base_dir, path)
        except ValueError:
            raise cherrypy.HTTPError(403, "Forbidden")
        if not abs_path.is_file() or not is_image_file(abs_path):
            raise cherrypy.HTTPError(404, "Not Found")
        return abs_path

    @staticmethod
    def _set_cache_headers(versioned: bool):
        # Clients put the file's mtime in `v`, so a versioned URL never changes content.
        cherrypy.response.headers["Cache-Control"] = (
            "private, max-age=31536000, immutable" if versioned else "no-cache"
        )

    @cherrypy.expose
    def photo(self, path, v=""):
        """Serve the original full-resolution photo."""
        abs_path = self._image_for_request(path)
        self._set_cache_headers(bool(v))
        return cherrypy_static.serve_file(str(abs_path), disposition="inline")

    @cherrypy.expose
    def preview(self, path, v="", w=""):
        """
        Serve a screen-sized JPEG of the photo for the full-page viewer.
        `w` is the long-edge size the client wants; it is rounded up to one of PREVIEW_SIZES.
        Photos that are not larger than that (and GIFs) are served as the original.
        """
        abs_path = self._image_for_request(path)
        try:
            wanted = int(w)
        except (TypeError, ValueError):
            wanted = self.PREVIEW_DEFAULT_SIZE
        size = next((s for s in self.PREVIEW_SIZES if s >= wanted), self.PREVIEW_SIZES[-1])

        preview_path = self._ensure_preview(abs_path, size)
        self._set_cache_headers(bool(v))
        if preview_path is None:
            return cherrypy_static.serve_file(str(abs_path), disposition="inline")
        try:
            os.utime(preview_path)   # mark as recently used for eviction
        except OSError:
            pass
        return cherrypy_static.serve_file(str(preview_path), disposition="inline")

    @cherrypy.expose
    def thumb(self, path, v=""):
        """
        Serve a cached thumbnail, generating it on-demand.
        URL: /thumb?path=relative/path/to/file&v=<file mtime>
        """
        abs_path = self._image_for_request(path)
        thumb_path = self._ensure_thumbnail(abs_path)
        if not thumb_path.is_file():
            raise cherrypy.HTTPError(404, "Thumbnail unavailable")
        self._set_cache_headers(bool(v))
        return cherrypy_static.serve_file(str(thumb_path), disposition="inline")

def create_app(base_dir: Path, data_dir: Path) -> cherrypy.Application:
    """
    Helper that creates the CherryPy root app object.
    """
    app = PhotoCullingApp(base_dir, data_dir)
    app.start_watching()
    # Thumbnail requests can block while images are decoded; keep enough threads free for the API.
    cherrypy.config.update({"server.thread_pool": 32})
    return app


_LOADING_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Photo Cull is loading…</title>
<style>
  html,body{height:100%;margin:0}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;
       gap:18px;background:#111;color:#ddd;font:16px system-ui,sans-serif}
  .spin{width:42px;height:42px;border:4px solid #333;border-top-color:#8ab4f8;
        border-radius:50%;animation:s 1s linear infinite}
  @keyframes s{to{transform:rotate(360deg)}}
  small{color:#888}
</style></head>
<body>
  <div class="spin"></div>
  <div>Photo Cull is loading…</div>
  <small>This page will switch to the app as soon as it is ready.</small>
<script>
(function poll() {
  fetch(location.pathname + "?_=" + Date.now(), {cache: "no-store"})
    .then(function (r) {
      if (r.ok && !r.headers.get("X-Photo-Cull-Loading")) location.reload();
      else setTimeout(poll, 700);
    })
    .catch(function () { setTimeout(poll, 700); });
})();
</script>
</body></html>
"""


class LoadingApp:
    """Placeholder served while the real app is still initialising."""

    @cherrypy.expose
    def default(self, *args, **kwargs):
        cherrypy.response.headers["X-Photo-Cull-Loading"] = "1"
        cherrypy.response.headers["Cache-Control"] = "no-store"
        if args:
            cherrypy.response.status = 503
            cherrypy.response.headers["Retry-After"] = "1"
            return b"Photo Cull is loading"
        cherrypy.response.headers["Content-Type"] = "text/html; charset=utf-8"
        return _LOADING_HTML.encode("utf-8")

    @cherrypy.expose
    def index(self, *args, **kwargs):
        return self.default(**kwargs)


def serve_with_loading_page(factory, conf) -> None:
    """
    Start the HTTP server immediately with a "loading" page, build the real app
    via factory() (which may be slow, e.g. loading AI models), then swap it in.
    Blocks until the engine stops.
    """
    cherrypy.tree.mount(LoadingApp(), "/", conf)
    if hasattr(cherrypy.engine, "signal_handler"):
        cherrypy.engine.signal_handler.subscribe()
    if hasattr(cherrypy.engine, "console_control_handler"):
        cherrypy.engine.console_control_handler.subscribe()
    cherrypy.engine.start()
    try:
        app = factory()
    except BaseException:
        cherrypy.engine.exit()
        raise
    cherrypy.tree.mount(app, "/", conf)
    cherrypy.engine.block()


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
    serve_with_loading_page(lambda: create_app(base_dir, data_dir), conf)
