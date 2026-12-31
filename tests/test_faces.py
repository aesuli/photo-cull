"""Face profile workflow tests with a fake detector (no models needed). Skipped without OpenCV/numpy."""
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import photo_cull  # noqa: E402

try:
    import numpy as np
    import photo_cull_ai
    import photo_cull_faces
    HAVE = photo_cull_faces.available() and photo_cull_ai is not None
except ImportError:
    HAVE = False


class FakeFaceEngine:
    """One face per photo; red photos are 'Alice', blue ones 'Bob', each with a little noise."""
    calls = []

    def __init__(self):
        rng = np.random.default_rng(7)
        self.ident = {"red": self._unit(rng.normal(size=128)), "blue": self._unit(rng.normal(size=128))}

    @staticmethod
    def _unit(v):
        return (v / np.linalg.norm(v)).astype("float32")

    def process(self, img):
        arr = np.asarray(img.convert("RGB"), dtype="float32").mean(axis=(0, 1))
        FakeFaceEngine.calls.append(1)
        who = "red" if arr[0] > arr[2] else "blue"
        noise = np.random.default_rng(int(arr.sum() * 1000) % 2**31).normal(size=128) * 0.02
        return [(0.25, 0.25, 0.5, 0.5, 0.99, self._unit(self.ident[who] + noise))]


@unittest.skipUnless(HAVE, "OpenCV / AI dependencies not installed")
class FaceTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        base = Path(self._tmp.name)
        self.photos = base / "photos"
        self.photos.mkdir()
        self._n = 0
        for _ in range(6):
            self._photo("red")
            self._photo("blue")
        self.app = photo_cull.PhotoCullingApp(self.photos, base / "data")
        self.faces = self.app.ai.faces
        self.assertIsNotNone(self.faces)
        self.faces._make_engine = FakeFaceEngine
        self.faces._ensure_models = lambda: None
        FakeFaceEngine.calls.clear()

    def tearDown(self):
        self._tmp.cleanup()

    def _photo(self, who):
        self._n += 1
        color = (200 + self._n, 20, 20) if who == "red" else (20, 20, 200 + self._n)
        path = self.photos / f"{who}{self._n:02d}.jpg"
        Image.new("RGB", (160, 120), color).save(path)
        return path

    def _index(self):
        self.faces.start_indexing(self.photos)
        self.faces.thread.join(60)
        self.assertEqual(self.faces.state, "idle", self.faces.message)

    def _group_ids(self):
        return [g["cluster"] for g in self.faces.groups()]

    def test_ui_writes_not_blocked_by_indexer(self):
        """A tag write must go through while the indexer has uncommitted writes pending."""
        import time
        with self.faces.db() as con:
            con.execute("INSERT INTO faces_done (path, mtime) VALUES ('x.jpg', 1)")   # open write txn
            con.commit()
            con.execute("INSERT INTO faces_done (path, mtime) VALUES ('y.jpg', 1)")   # pending, uncommitted
            t0 = time.time()
            # WAL: readers are not blocked by the pending writer.
            with self.app._connect() as reader:
                reader.execute("SELECT COUNT(*) FROM image_tags").fetchone()
            self.assertLess(time.time() - t0, 1)
        self.assertEqual(self.app._connect().execute("PRAGMA journal_mode").fetchone()[0], "wal")

    def test_index_groups_and_is_incremental(self):
        self._index()
        st = self.faces.status()
        self.assertEqual((st["faces"], st["photos"], st["groups"], st["people"]), (12, 12, 2, 0))
        self.assertEqual([g["size"] for g in self.faces.groups()], [6, 6])
        self.assertEqual(len(FakeFaceEngine.calls), 12)
        self._index()
        self.assertEqual(len(FakeFaceEngine.calls), 12)            # nothing re-processed

    def test_naming_a_group_creates_a_profile_and_matches_new_photos(self):
        self._index()
        red_group = next(g for g in self.faces.groups() if "red" in self._path_of(g["faces"][0]))
        pid = self.faces.assign(cluster=red_group["cluster"], name="Alice")
        people = {p["name"]: p for p in self.faces.people()}
        self.assertEqual((people["Alice"]["faces"], people["Alice"]["toCheck"]), (6, 0))
        self.assertEqual(self.faces.people_by_path()[self._path_of(red_group["faces"][0])], ["Alice"])

        self._photo("red")
        self._photo("blue")
        self._index()
        people = {p["name"]: p for p in self.faces.people()}
        self.assertEqual((people["Alice"]["faces"], people["Alice"]["toCheck"]), (7, 1))   # new red photo auto-matched
        self.assertEqual(self.faces.status()["toCheck"], 1)
        auto = [f for f in self.faces.faces_of(pid) if not f["confirmed"]]
        self.assertEqual(len(auto), 1)
        self.assertTrue(auto[0]["path"].startswith("red"))
        self.assertEqual(self.faces.status()["groups"], 1)          # Bob's group is still unnamed

        self.faces.confirm([auto[0]["id"]])
        self.assertEqual(self.faces.status()["toCheck"], 0)

    def test_assign_selected_photos_to_a_person(self):
        self._index()
        with self.faces.db() as con:
            all_paths = [r[0] for r in con.execute("SELECT path FROM faces ORDER BY id")]
        red = [p for p in all_paths if p.startswith("red")]
        out = self.faces.assign_photos(red[:2], name="Alice")
        self.assertEqual(sorted(out["paths"]), sorted(red[:2]))
        self.assertEqual(self.faces.people_by_path()[red[0]], ["Alice"])
        # Same photos again: nothing to do.  Unknown path: no faces.  Other photos of her get matched.
        again = self.faces.assign_photos(red[:2] + ["nope.jpg"], name="alice")
        self.assertEqual((again["paths"], again["already"], again["noFaces"]), ([], 2, 1))
        people = {p["name"]: p for p in self.faces.people()}
        self.assertEqual(people["Alice"]["faces"], 6)
        self.assertEqual(people["Alice"]["toCheck"], 4)
        blue = [p for p in all_paths if p.startswith("blue")][:1]
        self.assertTrue(self.faces.assign_photos(blue, name="Bob")["paths"])

    def test_faces_in_photo_lists_each_face_with_its_person(self):
        self._index()
        rel = sorted(p.name for p in self.photos.glob("*.jpg"))[0]
        faces = self.faces.faces_in_photo(rel)["faces"]
        self.assertEqual(len(faces), 1)
        self.assertIsNone(faces[0]["person"])
        self.faces.assign(face_ids=[faces[0]["id"]], name="Zoe")
        again = self.faces.faces_in_photo(rel)["faces"]
        self.assertEqual((again[0]["person"], again[0]["confirmed"]), ("Zoe", True))
        self.faces.unassign([faces[0]["id"]])
        self.assertIsNone(self.faces.faces_in_photo(rel)["faces"][0]["person"])

    def test_person_without_a_visible_face(self):
        self._index()
        rel = sorted(p.name for p in self.photos.glob("*.jpg"))[0]
        out = self.faces.mark_photos([rel], name="Zoe")
        self.assertEqual(out["name"], "Zoe")
        self.assertIn("Zoe", self.faces.people_by_path().get(rel, self.faces.people_by_path().get(rel.replace("/", "\\"), [])))
        self.assertEqual([m["person"] for m in self.faces.faces_in_photo(rel)["marked"]], ["Zoe"])
        self.assertEqual(self.faces.people()[0]["photos"], 1)
        self.faces.mark_photos([rel], person_id=out["personId"])       # idempotent
        self.assertEqual(len(self.faces.faces_in_photo(rel)["marked"]), 1)
        self.faces.unmark_photos([rel], out["personId"])
        self.assertEqual(self.faces.faces_in_photo(rel)["marked"], [])
        self.faces.mark_photos([rel], person_id=out["personId"])
        self.faces.delete(out["personId"])
        self.assertEqual(self.faces.people_by_path().get(rel, []), [])

    def test_not_this_person_is_remembered(self):
        self._index()
        red_group = next(g for g in self.faces.groups() if "red" in self._path_of(g["faces"][0]))
        pid = self.faces.assign(cluster=red_group["cluster"], name="Alice")
        self._photo("red")
        self._index()
        auto = [f for f in self.faces.faces_of(pid) if not f["confirmed"]][0]
        self.faces.unassign([auto["id"]])
        self.faces.regroup()
        self.assertEqual([f for f in self.faces.faces_of(pid) if not f["confirmed"]], [])
        with sqlite3.connect(self.app.db_path) as con:
            self.assertEqual(con.execute("SELECT COUNT(*) FROM face_rejections").fetchone()[0], 1)

    def test_accepted_and_rejected_views(self):
        self._index()
        red_group = next(g for g in self.faces.groups() if "red" in self._path_of(g["faces"][0]))
        pid = self.faces.assign(cluster=red_group["cluster"], name="Alice")
        self._photo("red")
        self._index()
        cands = self.faces.faces_of(pid, view="candidates")
        self.assertTrue(cands and not any(f["confirmed"] for f in cands))
        self.faces.confirm([cands[0]["id"]])
        self.assertNotIn(cands[0]["id"], [f["id"] for f in self.faces.faces_of(pid, view="candidates")])
        accepted = self.faces.faces_of(pid, view="accepted")
        self.assertTrue(accepted and all(f["confirmed"] for f in accepted))
        self.assertEqual(self.faces.faces_of(pid, view="rejected"), [])
        wrong = accepted[0]["id"]
        self.faces.unassign([wrong])                                # a wrongly accepted face
        self.assertNotIn(wrong, [f["id"] for f in self.faces.faces_of(pid, view="accepted")])
        rejected = self.faces.faces_of(pid, view="rejected")
        self.assertEqual([f["id"] for f in rejected], [wrong])
        self.assertIsNone(rejected[0]["person"])
        self.faces.forget_rejection([wrong], pid)
        self.assertEqual(self.faces.faces_of(pid, view="rejected"), [])
        self.faces.unassign([wrong])
        self.faces.assign([wrong], person_id=pid)                   # "It is this person"
        self.assertEqual(self.faces.faces_of(pid, view="rejected"), [])
        self.assertIn(wrong, [f["id"] for f in self.faces.faces_of(pid, view="accepted")])

    def test_restore_undoes_not_this_person(self):
        self._index()
        red_group = next(g for g in self.faces.groups() if "red" in self._path_of(g["faces"][0]))
        pid = self.faces.assign(cluster=red_group["cluster"], name="Alice")
        self._photo("red")
        self._index()
        before = {f["id"]: f["confirmed"] for f in self.faces.faces_of(pid)}
        self.assertIn(False, before.values())
        self.assertIn(True, before.values())
        ids = list(before)
        self.faces.unassign(ids)
        self.faces.assign(ids[:1], name="Bob")                      # also given to somebody else
        self.faces.restore(ids, pid, [i for i, c in before.items() if c])
        self.assertEqual({f["id"]: f["confirmed"] for f in self.faces.faces_of(pid)}, before)
        self.assertEqual(self.faces.faces_of(pid, view="rejected"), [])
        with self.assertRaises(ValueError):
            self.faces.restore(ids, 9999, [])

    def test_rename_merge_delete(self):
        self._index()
        a, b = self.faces.groups()
        alice = self.faces.assign(cluster=a["cluster"], name="Alice")
        bob = self.faces.assign(cluster=b["cluster"], name="Bobby")
        with self.assertRaises(ValueError):
            self.faces.rename(bob, "alice")                        # case-insensitive clash
        self.faces.rename(bob, "Bob")
        self.faces.merge(bob, alice)
        self.assertEqual([p["name"] for p in self.faces.people()], ["Alice"])
        self.assertEqual(self.faces.people()[0]["faces"], 12)
        self.faces.delete(alice)
        self.assertEqual(self.faces.people(), [])
        self.assertEqual(self.faces.status()["faces"], 12)         # faces are kept, just unassigned

    def test_crop_and_api(self):
        self._index()
        face_id = self.faces.groups()[0]["faces"][0]
        crop = self.faces.crop_path(face_id)
        self.assertEqual(Image.open(crop).size, (photo_cull_faces.CROP_SIZE, photo_cull_faces.CROP_SIZE))
        api = self.app.api
        self.assertEqual(api.faces_status()["faces"], 12)
        self.assertEqual(len(api.faces_groups()), 2)
        items = self.app._items_for_ranked([(self._path_of(face_id), 0.5)], self.app._list_profiles()[0]["id"])
        self.assertEqual(items[0]["people"], [])

    def test_leader_cluster_separates_blobs(self):
        rng = np.random.default_rng(3)
        centers = rng.normal(size=(3, 64))
        pts = np.vstack([c + rng.normal(size=(40, 64)) * 0.05 for c in centers])
        pts = (pts / np.linalg.norm(pts, axis=1, keepdims=True)).astype("float32")
        pts = pts[rng.permutation(len(pts))]
        labels = photo_cull_faces.leader_cluster(pts, 0.6)
        self.assertEqual(len(set(labels.tolist())), 3)

    def _path_of(self, face_id):
        with sqlite3.connect(self.app.db_path) as con:
            return con.execute("SELECT path FROM faces WHERE id = ?", (face_id,)).fetchone()[0]


if __name__ == "__main__":
    unittest.main()
