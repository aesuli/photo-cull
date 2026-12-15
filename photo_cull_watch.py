"""Live tracking of the photo folder: a watchdog observer plus a debounce.

The observer only records *which folders* saw an image or sub-folder change. Events are
collected until the folder has been quiet for QUIET seconds (or MAX_WAIT seconds have passed
since the first one, so a long copy still surfaces), then published as one "change" with an
increasing generation number. The browser polls /api/changes and offers a refresh; nothing is
re-indexed here, the existing incremental mtime scan does that when the folder is reloaded.

Cost: on Windows and macOS one recursive OS watch covers the tree (no per-folder handle); on
Linux inotify needs one watch per folder. The observer is idle until the OS delivers an event.
"""
import os
import threading
import time
from collections import deque
from pathlib import Path

try:
    from watchdog.events import FileSystemEventHandler
    from watchdog.observers import Observer
except ImportError:      # optional dependency: without it the app simply doesn't track changes
    FileSystemEventHandler = object
    Observer = None

_RELEVANT = ("created", "deleted", "moved", "modified")


class LibraryWatcher(FileSystemEventHandler):
    QUIET = 2.0         # seconds without events before a change is published
    MAX_WAIT = 10.0     # publish at the latest this long after the first pending event
    HISTORY = 100       # published changes kept for clients that poll late

    def __init__(self, base_dir: Path, is_image, ignore: list[Path] | None = None):
        """`is_image(filename) -> bool` selects the files that matter; `ignore` lists folders
        (e.g. the app's own data directory) whose changes are never reported."""
        self.base_dir = Path(base_dir)
        self._is_image = is_image
        self._base = str(self.base_dir)
        self._ignore = [os.path.normcase(str(p)) for p in (ignore or [])]
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._pending_dirs: set[str] = set()
        self._pending_tree = False
        self._first = 0.0
        self._last = 0.0
        self._gen = 0
        self._history: deque = deque(maxlen=self.HISTORY)     # (gen, dirs, tree)
        self._observer = None
        self._thread = None
        self.enabled = False

    # -- lifecycle -------------------------------------------------------------------------

    def start(self) -> bool:
        if Observer is None:
            return False
        try:
            observer = Observer()
            observer.schedule(self, self._base, recursive=True)
            observer.daemon = True
            observer.start()
        except Exception as exc:        # unsupported file system, watch limit reached, ...
            print(f"Folder watching disabled: {exc}")
            return False
        self._observer = observer
        self._thread = threading.Thread(target=self._publisher, name="library-watch", daemon=True)
        self._thread.start()
        self.enabled = True
        return True

    def stop(self):
        self._stop.set()
        self._wake.set()
        if self._observer is not None:
            try:
                self._observer.stop()
                self._observer.join(timeout=2)
            except Exception:
                pass
        self.enabled = False

    # -- event intake (watchdog thread) --------------------------------------------------------

    def _rel(self, path) -> str | None:
        """Folder-relative path with '/' separators, or None for paths we don't track."""
        path = os.fsdecode(path)
        if any(os.path.normcase(path) == ig or os.path.normcase(path).startswith(ig + os.sep)
               for ig in self._ignore):
            return None
        try:
            rel = os.path.relpath(path, self._base)
        except ValueError:
            return None
        if rel == ".":
            return ""
        parts = rel.replace("\\", "/").split("/")
        if parts[0] == ".." or any(p.startswith(".") for p in parts):
            return None
        return "/".join(parts)

    def on_any_event(self, event):
        if event.event_type not in _RELEVANT:
            return
        is_dir = event.is_directory
        if is_dir and event.event_type == "modified":
            return                                   # a folder's mtime changing is noise
        dirs, tree = set(), False
        for raw in (event.src_path, getattr(event, "dest_path", "")):
            if not raw:
                continue
            rel = self._rel(raw)
            if rel is None:
                continue
            if is_dir:
                tree = True
                dirs.add(rel)                         # the folder itself (contents appear/vanish)
            elif not self._is_image(os.path.basename(rel)):
                continue
            dirs.add(rel.rpartition("/")[0])          # the folder holding it
        if not dirs and not tree:
            return
        now = time.monotonic()
        with self._lock:
            if not self._pending_dirs and not self._pending_tree:
                self._first = now
            self._last = now
            self._pending_dirs |= dirs
            self._pending_tree = self._pending_tree or tree
        self._wake.set()

    # -- debounce (publisher thread) ----------------------------------------------------------

    def _publisher(self):
        while not self._stop.is_set():
            self._wake.wait()
            self._wake.clear()
            while not self._stop.is_set():
                with self._lock:
                    if not self._pending_dirs and not self._pending_tree:
                        break
                    now = time.monotonic()
                    due = min(self._last + self.QUIET, self._first + self.MAX_WAIT)
                    if now >= due:
                        self._publish_locked()
                        break
                    delay = due - now
                if self._stop.wait(delay):
                    return

    def _publish_locked(self):
        self._gen += 1
        self._history.append((self._gen, frozenset(self._pending_dirs), self._pending_tree))
        self._pending_dirs = set()
        self._pending_tree = False

    # -- queries (request threads) ---------------------------------------------------------------

    def changes_since(self, since: int) -> dict:
        """Everything published after generation `since`: the folders touched and whether
        folders were added/removed/renamed. `overflow` means `since` is older than the history,
        so the client must assume everything changed."""
        with self._lock:
            gen = self._gen
            if since > gen:                          # the server restarted: nothing to report
                return {"enabled": self.enabled, "gen": gen, "dirs": [], "tree": False, "overflow": False}
            dirs, tree = set(), False
            for g, d, t in self._history:
                if g > since:
                    dirs |= d
                    tree = tree or t
            oldest = self._history[0][0] if self._history else gen + 1
            overflow = since < gen and oldest > since + 1
        return {"enabled": self.enabled, "gen": gen, "dirs": sorted(dirs), "tree": tree,
                "overflow": overflow}
