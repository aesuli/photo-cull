"""Folder watcher tests (needs watchdog). Run with: python -m unittest discover tests"""
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import photo_cull_watch  # noqa: E402
from photo_cull import is_image_file  # noqa: E402


@unittest.skipIf(photo_cull_watch.Observer is None, "watchdog is not installed")
class WatcherTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = Path(self._tmp.name) / "photos"
        (self.root / "sub").mkdir(parents=True)
        (self.root / ".data").mkdir()
        self.w = photo_cull_watch.LibraryWatcher(self.root, is_image_file, ignore=[self.root / ".data"])
        self.w.QUIET, self.w.MAX_WAIT = 0.4, 2.0
        self.assertTrue(self.w.start())

    def tearDown(self):
        self.w.stop()
        self._tmp.cleanup()

    def _wait_gen(self, gen, timeout=6):
        end = time.time() + timeout
        while time.time() < end:
            if self.w.changes_since(0)["gen"] >= gen:
                return True
            time.sleep(0.05)
        return False

    def test_burst_of_new_images_is_one_debounced_change(self):
        for i in range(30):
            (self.root / "sub" / f"i{i}.jpg").write_bytes(b"x")
            time.sleep(0.02)
        self.assertEqual(self.w.changes_since(0)["gen"], 0)        # still inside the quiet period
        self.assertTrue(self._wait_gen(1))
        time.sleep(1.0)
        res = self.w.changes_since(0)
        self.assertEqual(res["gen"], 1)
        self.assertEqual(res["dirs"], ["sub"])
        self.assertFalse(res["tree"])
        self.assertEqual(self.w.changes_since(1)["dirs"], [])

    def test_non_images_hidden_and_ignored_paths_are_not_reported(self):
        (self.root / "notes.txt").write_text("x")
        (self.root / ".data" / "a.jpg").write_bytes(b"x")
        (self.root / ".hidden").mkdir()
        (self.root / ".hidden" / "b.jpg").write_bytes(b"x")
        time.sleep(1.5)
        self.assertEqual(self.w.changes_since(0)["gen"], 0)

    def test_new_folder_flags_tree_change(self):
        (self.root / "new").mkdir()
        self.assertTrue(self._wait_gen(1))
        res = self.w.changes_since(0)
        self.assertTrue(res["tree"])
        self.assertIn("new", res["dirs"])

    def test_rename_reports_both_folders(self):
        (self.root / "a.jpg").write_bytes(b"x")
        self.assertTrue(self._wait_gen(1))
        (self.root / "a.jpg").rename(self.root / "sub" / "a.jpg")
        self.assertTrue(self._wait_gen(2))
        self.assertEqual(self.w.changes_since(1)["dirs"], ["", "sub"])

    def test_restart_and_history_overflow(self):
        self.assertFalse(self.w.changes_since(5)["dirs"])           # client ahead of server: reset
        for g in range(1, 120):
            self.w._pending_dirs = {"sub"}
            with self.w._lock:
                self.w._publish_locked()
        self.assertTrue(self.w.changes_since(3)["overflow"])
        self.assertFalse(self.w.changes_since(110)["overflow"])


if __name__ == "__main__":
    unittest.main()
