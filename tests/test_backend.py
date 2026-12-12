"""Backend tests: image cache, previews, path safety. Run with: python -m unittest discover tests"""
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import photo_cull  # noqa: E402
from fixtures import _noise_image  # noqa: E402


class BackendTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        base = Path(self._tmp.name)
        self.photos = base / "photos"
        self.data = base / "data"
        self.photos.mkdir()
        self.app = photo_cull.PhotoCullingApp(self.photos, self.data)

    def tearDown(self):
        self._tmp.cleanup()

    def _save(self, name, size=(2400, 1600), **kwargs):
        path = self.photos / name
        _noise_image(size, 1).save(path, **kwargs)
        return path

    def test_safe_join_blocks_traversal_and_sibling_prefix(self):
        root = self.photos
        with self.assertRaises(ValueError):
            photo_cull.safe_join(root, "../outside.jpg")
        sibling = root.parent / (root.name + "2")
        sibling.mkdir()
        with self.assertRaises(ValueError):
            photo_cull.safe_join(root, "../" + sibling.name + "/x.jpg")
        self.assertEqual(photo_cull.safe_join(root, "a/b.jpg"), (root / "a" / "b.jpg").resolve())

    def test_same_stem_different_extension_get_distinct_thumbnails(self):
        jpg = self._save("same.jpg")
        png = self.photos / "same.png"
        Image.new("RGB", (800, 600), (255, 0, 0)).save(png)
        thumb_jpg = self.app._ensure_thumbnail(jpg)
        thumb_png = self.app._ensure_thumbnail(png)
        self.assertNotEqual(thumb_jpg, thumb_png)
        self.assertTrue(thumb_jpg.is_file() and thumb_png.is_file())
        self.assertEqual(Image.open(thumb_png).convert("RGB").getpixel((5, 5))[0] > 200, True)

    def test_thumbnail_is_regenerated_when_file_changes(self):
        path = self._save("a.jpg")
        thumb = self.app._ensure_thumbnail(path)
        first = thumb.stat().st_mtime_ns
        Image.new("RGB", (2400, 1600), (0, 255, 0)).save(path)
        os.utime(path, (path.stat().st_atime, path.stat().st_mtime + 5))
        self.app._ensure_thumbnail(path)
        self.assertGreater(thumb.stat().st_mtime_ns, first)

    def test_preview_is_downscaled_to_the_bucket(self):
        path = self._save("big.jpg", size=(3000, 2000))
        preview = self.app._ensure_preview(path, 1600)
        with Image.open(preview) as img:
            self.assertEqual(max(img.size), 1600)

    def test_small_images_and_gifs_are_served_as_originals(self):
        small = self._save("small.jpg", size=(800, 600))
        self.assertIsNone(self.app._ensure_preview(small, 1600))
        gif = self.photos / "anim.gif"
        Image.new("P", (3000, 2000)).save(gif)
        self.assertIsNone(self.app._ensure_preview(gif, 1600))

    def test_preview_applies_exif_orientation_and_keeps_icc(self):
        path = self.photos / "rot.jpg"
        img = _noise_image((3000, 2000), 2)
        exif = Image.Exif()
        exif[0x0112] = 6   # rotate 90° clockwise when displayed
        icc = b"\x00" * 128   # not a valid profile, but it round-trips as opaque bytes
        img.save(path, exif=exif, icc_profile=icc)
        preview = self.app._ensure_preview(path, 1600)
        with Image.open(preview) as out:
            self.assertGreater(out.height, out.width)   # now portrait
            self.assertEqual(out.info.get("icc_profile"), icc)

    def test_concurrent_requests_leave_no_temp_files(self):
        path = self._save("c.jpg", size=(3000, 2000))
        results = []
        threads = [threading.Thread(target=lambda: results.append(self.app._ensure_preview(path, 1600))) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(set(results)), 1)
        leftovers = [p for p in self.data.rglob("*.tmp")]
        self.assertEqual(leftovers, [])

    def test_preview_cache_evicts_least_recently_used(self):
        paths = [self._save(f"p{i}.jpg", size=(2400, 1600)) for i in range(4)]
        previews = [self.app._ensure_preview(p, 1600) for p in paths]
        base = max(p.stat().st_mtime for p in previews)
        for age, preview in enumerate(previews):   # previews[0] oldest, previews[3] newest
            os.utime(preview, (base + age, base + age))
        total = sum(p.stat().st_size for p in previews)
        self.app.PREVIEW_CACHE_MAX_BYTES = int(total * 0.9)
        self.app._prune_previews()
        self.assertFalse(previews[0].exists())
        self.assertTrue(previews[3].exists())


if __name__ == "__main__":
    unittest.main()
