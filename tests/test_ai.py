"""AI edition tests with a fake embedding engine (no model download). Skipped without numpy/onnxruntime."""
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import photo_cull  # noqa: E402

try:
    import numpy as np
    import onnxruntime  # noqa: F401
    import tokenizers  # noqa: F401
    import photo_cull_ai
except ImportError:
    photo_cull_ai = None

COLORS = {"red": (255, 0, 0), "green": (0, 255, 0), "blue": (0, 0, 255)}


class FakeEngine:
    """Embeds an image as its mean colour and a text as the colour word it contains."""
    model_id = "nllb-siglip"
    device = "Fake"
    spec = {"size": 32, "dim": 768}
    np = np if photo_cull_ai else None

    def _pad(self, vec):
        out = np.zeros(768, dtype="float32")
        out[:3] = vec
        return out / max(float(np.linalg.norm(out)), 1e-12)

    def embed_images(self, images):
        return np.stack([self._pad(np.asarray(i.convert("RGB"), dtype="float32").mean(axis=(0, 1))) for i in images])

    def embed_text(self, text):
        for word, rgb in COLORS.items():
            if word in text.lower():
                return self._pad(np.array(rgb, dtype="float32"))
        return self._pad(np.ones(3, dtype="float32"))


@unittest.skipIf(photo_cull_ai is None, "AI dependencies not installed")
class AITests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        base = Path(self._tmp.name)
        self.photos = base / "photos"
        (self.photos / "sub").mkdir(parents=True)
        for rel, color in [("r1.jpg", "red"), ("r2.jpg", "red"), ("sub/g1.jpg", "green"), ("sub/b1.jpg", "blue")]:
            Image.new("RGB", (64, 48), COLORS[color]).save(self.photos / rel)
        self.app = photo_cull.PhotoCullingApp(self.photos, base / "data")
        self.ai = self.app.ai
        self.ai._ensure_engine = lambda: self._engine()
        self.ai._ensure_engine_for_query = lambda: self._engine()
        self._fake = FakeEngine()
        self.ai.engine = self._fake

    def _engine(self):
        self.ai.engine = self._fake
        return self._fake

    def tearDown(self):
        self._tmp.cleanup()

    def _index(self):
        self.ai.start_indexing(self.photos)
        self.ai.thread.join(30)
        self.assertEqual(self.ai.state, "idle", self.ai.message)

    def test_edition_flags(self):
        self.assertTrue(self.ai.available())
        self.assertEqual(self.ai.status()["edition"], "ai")

    def test_index_search_scope_and_incremental(self):
        self._index()
        self.assertEqual(self.ai.indexed_count("nllb-siglip"), 4)
        hits = [k for k, _s in self.ai.search_text("a red thing", None, 2)]
        self.assertEqual(sorted(hits), ["r1.jpg", "r2.jpg"])
        scoped = self.ai.search_text("red", {"sub\\g1.jpg", "sub/g1.jpg", "sub\\b1.jpg", "sub/b1.jpg"}, 10)
        self.assertTrue(all(k.startswith("sub") for k, _s in scoped) and len(scoped) == 2)

        # Nothing changed: a second run must not re-encode anything.
        calls = []
        orig = self._fake.embed_images
        self._fake.embed_images = lambda imgs: (calls.append(len(imgs)), orig(imgs))[1]
        self._index()
        self.assertEqual(calls, [])
        # A changed file is re-encoded alone.
        path = self.photos / "r1.jpg"
        Image.new("RGB", (64, 48), COLORS["blue"]).save(path)
        import os
        os.utime(path, (time.time() + 5, time.time() + 5))
        self._index()
        self.assertEqual(calls, [1])
        self.assertEqual(self.ai.search_text("blue", None, 1)[0][0] in ("r1.jpg", "sub\\b1.jpg", "sub/b1.jpg"), True)

    def test_similar_puts_itself_first_then_ranks_same_colour_next(self):
        self._index()
        ranked = self.ai.search_similar("r1.jpg", None, 3)
        self.assertEqual(len(ranked), 3)
        self.assertEqual([k for k, _ in ranked][:2], ["r1.jpg", "r2.jpg"])
        self.assertEqual([k for k, _ in ranked].count("r1.jpg"), 1)
        self.assertEqual(self.ai.search_similar("r1.jpg", {"r2.jpg"}, 3)[0][0], "r1.jpg")
        with self.assertRaises(ValueError):
            self.ai.search_similar("missing.jpg", None, 3)

    def test_items_for_ranked_drops_deleted_files(self):
        self._index()
        (self.photos / "r2.jpg").unlink()
        items = self.app._items_for_ranked(self.ai.search_text("red", None, 4), self.app._list_profiles()[0]["id"])
        self.assertNotIn("r2.jpg", [i["path"] for i in items])
        self.assertIn("score", items[0])
        self.assertIn("tags", items[0])

    def test_model_listing_and_cpu_fallback_order(self):
        providers = photo_cull_ai.detect_providers(force_cpu=True)
        self.assertEqual(providers, [("CPUExecutionProvider", "CPU")])
        self.assertEqual(photo_cull_ai.default_model_id(providers), "xlm-vit-b32")
        self.assertEqual(photo_cull_ai.detect_providers()[-1][0], "CPUExecutionProvider")

    def test_text_preprocessing_matches_model_spec(self):
        for model_id, spec in photo_cull_ai.MODELS.items():
            engine = FakeEngine()
            engine.spec = spec
            engine.mean = np.array(spec["mean"], dtype="float32").reshape(1, 1, 3)
            engine.std = np.array(spec["std"], dtype="float32").reshape(1, 1, 3)
            arr = photo_cull_ai.ClipEngine.preprocess(engine, Image.new("RGB", (300, 200), (10, 20, 30)))
            self.assertEqual(arr.shape, (3, spec["size"], spec["size"]), model_id)


@unittest.skipIf(photo_cull_ai is None, "AI dependencies not installed")
class SuggestionTests(unittest.TestCase):
    """Tag suggestions: 8 reddish and 40 bluish photos, three of the red ones tagged."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        base = Path(self._tmp.name)
        self.photos = base / "photos"
        self.photos.mkdir()
        rng = np.random.default_rng(1)
        for i in range(8):
            Image.new("RGB", (32, 32), (int(200 + rng.integers(0, 55)), int(rng.integers(0, 60)), int(rng.integers(0, 60)))).save(self.photos / f"red{i}.jpg")
        for i in range(40):
            Image.new("RGB", (32, 32), (int(rng.integers(0, 60)), int(rng.integers(0, 60)), int(200 + rng.integers(0, 55)))).save(self.photos / f"blue{i}.jpg")
        self.app = photo_cull.PhotoCullingApp(self.photos, base / "data")
        self.ai = self.app.ai
        fake = FakeEngine()
        self.ai._ensure_engine = lambda: fake
        self.ai.engine = fake
        self.ai.start_indexing(self.photos)
        self.ai.thread.join(30)
        self.app._save_tag("warm", "#ff0000")

    def tearDown(self):
        self._tmp.cleanup()

    def _tag(self, *names):
        self.app._apply_tag(list(names), "warm", True)

    def test_needs_enough_examples(self):
        self._tag("red0.jpg", "red1.jpg")
        with self.assertRaises(ValueError):
            self.ai.suggest_tag("warm", None, 5)

    def test_suggests_the_similar_untagged_photos_first(self):
        self._tag("red0.jpg", "red1.jpg", "red2.jpg")
        ranked = self.ai.suggest_tag("warm", None, 5)
        self.assertEqual({k for k, _ in ranked}, {f"red{i}.jpg" for i in range(3, 8)})
        self.assertTrue(all(p > 0.5 for _k, p in ranked))
        everything = self.ai.suggest_tag("warm", None, 100)
        self.assertEqual(len(everything), 45)                       # tagged photos are not candidates
        self.assertTrue(all(p < 0.5 for k, p in everything if k.startswith("blue")))

    def test_rejection_removes_candidate_until_tag_is_applied(self):
        self._tag("red0.jpg", "red1.jpg", "red2.jpg")
        self.ai.reject_tag(["red3.jpg"], "warm")
        self.assertNotIn("red3.jpg", [k for k, _ in self.ai.suggest_tag("warm", None, 100)])
        self.app._apply_tag(["red3.jpg"], "warm", True)             # accepting clears the rejection
        with sqlite3.connect(self.app.db_path) as con:
            self.assertEqual(con.execute("SELECT COUNT(*) FROM tag_rejections").fetchone()[0], 0)

    def test_scope_and_summary(self):
        self._tag("red0.jpg", "red1.jpg", "red2.jpg")
        scoped = self.ai.suggest_tag("warm", {"red3.jpg", "blue0.jpg"}, 10)
        self.assertEqual([k for k, _ in scoped][0], "red3.jpg")
        self.assertEqual(len(scoped), 2)
        self.app._save_tag("empty", "#00ff00")
        summary = {e["tag"]: e for e in self.ai.suggest_summary(None)}
        self.assertEqual(summary["warm"]["photos"], 3)
        self.assertEqual(summary["warm"]["candidates"], 5)
        self.assertIsNone(summary["empty"]["candidates"])

    def test_api_endpoints(self):
        import cherrypy
        self._tag("red0.jpg", "red1.jpg", "red2.jpg")
        items = self.app.api.ai_suggest(tag="warm", dir="", recursive="1", limit="3")
        self.assertEqual(len(items), 3)
        self.assertTrue(all(i["name"].startswith("red") and "score" in i for i in items))
        with self.assertRaises(cherrypy.HTTPError):
            self.app.api.ai_suggest(tag="nope")
        summary = self.app.api.ai_suggest_summary(dir="", recursive="1")
        self.assertEqual({e["tag"] for e in summary}, {"warm"})

    def test_deleting_a_tag_forgets_its_rejections(self):
        self.ai.reject_tag(["red3.jpg"], "warm")
        self.app._delete_tag("warm")
        with sqlite3.connect(self.app.db_path) as con:
            self.assertEqual(con.execute("SELECT COUNT(*) FROM tag_rejections").fetchone()[0], 0)


class LiteTests(unittest.TestCase):
    def test_lite_status_when_module_missing(self):
        saved = photo_cull.photo_cull_ai
        photo_cull.photo_cull_ai = None
        try:
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                (Path(tmp) / "p").mkdir()
                app = photo_cull.PhotoCullingApp(Path(tmp) / "p", Path(tmp) / "d")
                self.assertIsNone(app.ai)
                self.assertEqual(app.api.ai_status(), {"edition": "lite", "available": False})
        finally:
            photo_cull.photo_cull_ai = saved


if __name__ == "__main__":
    unittest.main()
