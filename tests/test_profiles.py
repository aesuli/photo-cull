"""Profile tests: conversion of old databases, separate ratings and settings, averages."""
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import photo_cull  # noqa: E402
from fixtures import make_basic  # noqa: E402


class ProfileTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        base = Path(self._tmp.name)
        self.photos = base / "photos"
        self.data = base / "data"
        self.data.mkdir()
        make_basic(self.photos)

    def tearDown(self):
        self._tmp.cleanup()

    def _app(self):
        return photo_cull.PhotoCullingApp(self.photos, self.data)

    def _old_db(self):
        """A database as written by the versions without profiles."""
        with closing(sqlite3.connect(self.data / ".ratings.db")) as con, con:
            con.execute("CREATE TABLE ratings (path TEXT PRIMARY KEY, rating TEXT NOT NULL)")
            con.execute("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            con.executemany("INSERT INTO ratings VALUES (?, ?)", [("a.jpg", "5"), ("b.jpg", "2")])
            con.executemany("INSERT INTO settings VALUES (?, ?)", [("theme", "dark"), ("ai.cpu", "1")])

    def _old_ratings(self, name):
        with closing(sqlite3.connect(self.data / name)) as con:
            return dict(con.execute("SELECT path, rating FROM ratings"))

    def test_new_database_has_one_profile(self):
        app = self._app()
        self.assertEqual([p["name"] for p in app._list_profiles()], ["Default"])
        self.assertFalse((self.data / ".ratings.before-profiles.db").exists())

    def test_old_database_goes_to_the_first_profile(self):
        self._old_db()
        app = self._app()
        (profile,) = app._list_profiles(count_ratings=True)
        self.assertEqual(profile["ratings"], 2)
        self.assertEqual(app._get_all_ratings(profile["id"]), {"a.jpg": "5", "b.jpg": "2"})
        self.assertEqual(app._get_user_settings(profile["id"]), {"theme": "dark"})
        self.assertEqual(app._get_settings(), {"ai.cpu": "1"})
        self.assertEqual(self._old_ratings(".ratings.before-profiles.db"), {"a.jpg": "5", "b.jpg": "2"})

    def test_restart_changes_nothing(self):
        self._old_db()
        first = self._app()
        profile = first._list_profiles()[0]["id"]
        first._set_rating(profile, self.photos / "c.png", "4")
        again = self._app()
        self.assertEqual([p["id"] for p in again._list_profiles()], [profile])
        self.assertEqual(again._get_all_ratings(profile), {"a.jpg": "5", "b.jpg": "2", "c.png": "4"})

    def test_failed_conversion_leaves_the_old_database_intact(self):
        self._old_db()
        with mock.patch.object(photo_cull.PhotoCullingApp, "_insert_profile", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                self._app()
        self.assertEqual(self._old_ratings(".ratings.db"), {"a.jpg": "5", "b.jpg": "2"})
        app = self._app()       # and the next start converts it
        self.assertEqual(len(app._get_all_ratings(app._list_profiles()[0]["id"])), 2)

    def test_ratings_are_separate(self):
        app = self._app()
        ann = app._list_profiles()[0]["id"]
        bob = app._save_profile("Bob")
        eve = app._save_profile("Eve")
        photo = self.photos / "a.jpg"
        app._set_rating(ann, photo, "5")
        app._set_rating(bob, photo, "2")
        app._set_rating(eve, photo, "3")
        self.assertEqual(app._get_all_ratings(bob), {"a.jpg": "2"})
        self.assertEqual(app._get_other_ratings(ann), {"a.jpg": [5, 2]})
        app._clear_rating(bob, photo)
        self.assertEqual(app._get_all_ratings(bob), {})
        self.assertEqual(app._get_all_ratings(ann), {"a.jpg": "5"})
        self.assertEqual(app._get_other_ratings(eve), {"a.jpg": [5, 1]})
        item, other = app._items_for_ranked([("a.jpg", 1.0), ("b.jpg", 0.5)], bob)
        self.assertEqual((item["rating"], item["others"]), ("", [8, 2]))
        self.assertNotIn("others", other)

    def test_settings_are_separate(self):
        app = self._app()
        ann = app._list_profiles()[0]["id"]
        bob = app._save_profile("Bob")
        app._save_user_settings(ann, {"theme": "dark"})
        app._save_user_settings(bob, {"theme": "light"})
        self.assertEqual(app._get_user_settings(ann), {"theme": "dark"})

    def test_renaming_a_shared_tag_keeps_everybodys_shortcut(self):
        app = self._app()
        bob = app._save_profile("Bob")
        app._save_tag("best", "#ff8800")
        app._save_user_settings(bob, {"keyBindings": json.dumps({"tag:best": "b", "rate-1": "x"})})
        app._save_tag("top", "#ff8800", "best")
        self.assertEqual(json.loads(app._get_user_settings(bob)["keyBindings"]), {"tag:top": "b", "rate-1": "x"})

    def test_names_are_unique_and_rename_keeps_ratings(self):
        app = self._app()
        bob = app._save_profile("Bob")
        app._set_rating(bob, self.photos / "a.jpg", "4")
        with self.assertRaises(ValueError):
            app._save_profile("bob")
        app._save_profile("Robert", bob)
        self.assertEqual(app._get_all_ratings(bob), {"a.jpg": "4"})
        with self.assertRaises(ValueError):
            app._save_profile("Nobody", -1)

    def test_delete_removes_only_that_profile_and_never_the_last(self):
        app = self._app()
        ann = app._list_profiles()[0]["id"]
        bob = app._save_profile("Bob")
        for user in (ann, bob):
            app._set_rating(user, self.photos / "a.jpg", "4")
        app._delete_profile(bob)
        self.assertEqual(app._get_all_ratings(bob), {})
        self.assertEqual(app._get_all_ratings(ann), {"a.jpg": "4"})
        with self.assertRaises(ValueError):
            app._delete_profile(ann)


if __name__ == "__main__":
    unittest.main()
