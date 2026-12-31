"""
Tests for the pipeline rules that need no database and no models:
selfie person help (guest_app/matcher.py), similar photos with the small CLIP check
(group_similar.py), folders with review (classify_events.py), the memory saver (low_memory.py),
learning from hand-sorted folders (tune_folders.py) and keeping the last automatic backups
(backup_db.py).

Run from Application/ai with the venv:  python -m unittest discover -s tests -v
"""

import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

import numpy as np

AI = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(AI), str(AI.parent / "guest_app")]

import backup_db  # noqa: E402
import classify_events  # noqa: E402
import group_similar  # noqa: E402
import low_memory  # noqa: E402
import matcher  # noqa: E402
import tune_folders  # noqa: E402


class SelfiePerson(unittest.TestCase):
    """The selfie is clearly one person: their other photos (side views, small faces) are added."""

    def test_clear_person(self):
        scores = np.array([0.85, 0.70, 0.55, 0.40], dtype=np.float32)
        persons = np.array([7, 7, 9, -1])
        self.assertEqual(matcher._matched_person(scores, persons), 7)

    def test_two_people_too_close(self):
        scores = np.array([0.85, 0.80], dtype=np.float32)  # gap 0.05 < MATCH_PERSON_GAP 0.08
        self.assertIsNone(matcher._matched_person(scores, np.array([7, 9])))

    def test_not_alike_enough(self):
        scores = np.array([0.75, 0.30], dtype=np.float32)  # below MATCH_PERSON 0.78
        self.assertIsNone(matcher._matched_person(scores, np.array([7, 9])))

    def test_no_people_grouped(self):
        self.assertIsNone(matcher._matched_person(np.array([0.99], dtype=np.float32), np.array([-1])))


def unit(v):
    v = np.asarray(v, dtype=np.float32)
    return v / np.linalg.norm(v)


class SimilarPhotos(unittest.TestCase):
    start = datetime(2026, 12, 14, 18, 0, 0)

    def photo(self, pid, seconds, phash, sim):
        return {"id": pid, "taken_at": self.start + timedelta(seconds=seconds), "phash": phash, "sim": sim, "clip": None}

    def ids(self, groups):
        return sorted(sorted(p["id"] for p in g) for g in groups)

    def test_burst_by_phash(self):
        photos = [self.photo(1, 0, "ffff0000ffff0000", None), self.photo(2, 3, "ffff0000ffff0001", None)]
        self.assertEqual(self.ids(group_similar.find_groups(photos, [])), [[1, 2]])

    def test_same_picture_by_clip_within_a_minute(self):
        a, b = unit([1, 0.1, 0]), unit([1, 0.12, 0.01])  # about 0.9998 alike
        far = "0000000000000000"
        photos = [self.photo(1, 0, "ffffffffffffffff", a), self.photo(2, 40, far, b)]
        self.assertEqual(self.ids(group_similar.find_groups(photos, [])), [[1, 2]])
        self.assertEqual(group_similar.find_groups(photos, [], use_clip=False), [])

    def test_clip_not_after_a_minute_or_when_different(self):
        a = unit([1, 0.1, 0])
        photos = [self.photo(1, 0, "ffffffffffffffff", a), self.photo(2, 90, "0000000000000000", a)]
        self.assertEqual(group_similar.find_groups(photos, []), [])
        other = unit([0.6, 0.8, 0])  # 0.68 alike
        photos = [self.photo(1, 0, "ffffffffffffffff", a), self.photo(2, 10, "0000000000000000", other)]
        self.assertEqual(group_similar.find_groups(photos, []), [])


class Folders(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rules = classify_events.load_rules()
        cls.d = classify_events.Decider(cls.rules)

    def probs(self, main, main_score, sub=None, sub_score=None):
        """A row like FolderModel.probs(): main scores, then each main's sub scores."""
        d = self.d
        p = np.zeros(len(d.mains) + sum(len(n) for _, n in d.sub_cols.values()), dtype=np.float32)
        rest = (1 - main_score) / (len(d.mains) - 1)
        p[:len(d.mains)] = rest
        p[d.mains.index(main)] = main_score
        for m, (at, names) in d.sub_cols.items():
            p[at:at + len(names)] = 1 / len(names)
            if m == main and sub:
                p[at:at + len(names)] = (1 - sub_score) / (len(names) - 1)
                p[at + names.index(sub)] = sub_score
        return p

    def test_clear_sub_folder(self):
        self.assertEqual(self.d.decide(self.probs("marriage", 0.9, "wedding", 0.7))[:2], ("marriage", "wedding"))

    def test_unclear_sub_folder_goes_to_review(self):
        main, sub, _ = self.d.decide(self.probs("marriage", 0.9, "wedding", 0.4))
        self.assertEqual((main, sub), ("marriage", self.d.review))
        self.assertEqual(self.d.path(main, sub), self.d.review)

    def test_biday_needs_more(self):
        self.assertEqual(self.d.sub_need("marriage", "biday"), 0.85)
        self.assertEqual(self.d.sub_need("marriage", "wedding"), self.rules["limits"]["sub_min_confidence"])
        self.assertEqual(self.d.decide(self.probs("marriage", 0.9, "biday", 0.8))[1], self.d.review)
        self.assertEqual(self.d.decide(self.probs("marriage", 0.9, "biday", 0.9))[1], "biday")

    def test_unclear_main_folder_is_unsorted(self):
        main, sub, _ = self.d.decide(self.probs("travel", 0.3))
        self.assertIsNone(main)
        self.assertEqual(self.d.path(main, sub), self.rules["unsorted"])

    def test_scores_are_kept_for_review_guesses(self):
        entry = dict(zip(classify_events.SCORE_KEYS, self.d.scores(self.probs("marriage", 0.9, "wedding", 0.4))))
        kept = classify_events.json.loads(classify_events.score_json(entry))
        self.assertEqual((kept["main"], kept["sub"]), ("marriage", "wedding"))
        self.assertAlmostEqual(kept["sub_score"], 0.4, places=3)
        self.assertIsNone(classify_events.score_json({"folder": "unsorted"}))


class MemorySaver(unittest.TestCase):
    def test_setting(self):
        for value, want in (("on", True), ("yes", True), ("off", False), ("0", False)):
            with mock.patch.dict(os.environ, {"MEMORY_SAVER": value}):
                self.assertEqual(low_memory.on(), want, value)

    def test_auto_by_ram(self):
        with mock.patch.dict(os.environ, {"MEMORY_SAVER": "auto"}):
            with mock.patch.object(low_memory, "total_ram_gb", return_value=3.9):
                self.assertTrue(low_memory.on())
            with mock.patch.object(low_memory, "total_ram_gb", return_value=16.0):
                self.assertFalse(low_memory.on())
            with mock.patch.object(low_memory, "total_ram_gb", return_value=0):
                self.assertFalse(low_memory.on())  # unknown: not on

    def test_ram_is_read(self):
        self.assertGreater(low_memory.total_ram_gb(), 0.5)


class LearnFromHandSorting(unittest.TestCase):
    def test_collect(self):
        rows = [
            ("marriage/wedding 14 dec", {"main": "marriage", "main_score": 0.9, "sub": "wedding", "sub_score": 0.45}),
            ("marriage/reception", {"main": "marriage", "main_score": 0.8, "sub": "wedding", "sub_score": 0.6}),
            ("travel", {"main": "marriage", "main_score": 0.5}),
            ("review", {"main": "marriage", "main_score": 0.5}),  # says nothing
            ("marriage", None),
        ]
        mains, subs = tune_folders.collect(rows)
        self.assertEqual(sorted(mains["marriage"]), [(0.5, False), (0.8, True), (0.9, True)])
        self.assertEqual(sorted(subs[("marriage", "wedding")]), [(0.45, True), (0.6, False)])

    def test_best_limit(self):
        # right ones from 0.40, wrong ones below 0.35: a limit of 0.35 or 0.40 has no mistakes
        examples = [(0.40, True), (0.45, True), (0.6, True), (0.9, True), (0.30, False), (0.33, False)]
        limit, cost = tune_folders.best_limit(examples)
        self.assertEqual(cost, 0)
        self.assertEqual(limit, 0.35)
        self.assertEqual(tune_folders.cost_at(examples, 0.5), 2)  # two right ones sent to review

    def test_suggestion_text(self):
        rules = classify_events.load_rules()
        examples = [(0.40, True), (0.42, True), (0.45, True), (0.47, True), (0.30, False)]
        text = tune_folders.suggest(rules, {}, {("marriage", "wedding"): examples})[0]
        self.assertIn("suggest 0.35", text)
        few = tune_folders.suggest(rules, {}, {("marriage", "wedding"): examples[:2]})[0]
        self.assertIn("too few", few)


class AutomaticBackups(unittest.TestCase):
    def test_keeps_the_newest_automatic_ones_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            names = [f"auto-2026120{i}-1200.dump" for i in range(1, 10)]
            for k, name in enumerate(names):
                f = folder / name
                f.write_bytes(b"x")
                os.utime(f, (time.time() - 1000 + k, time.time() - 1000 + k))
            mine = folder / "photo_sorter-before-task1.dump"
            mine.write_bytes(b"x")
            with mock.patch.object(backup_db, "FOLDER", folder), mock.patch.object(backup_db, "KEEP", 7):
                backup_db.prune()
            left = sorted(f.name for f in folder.iterdir())
            self.assertEqual(left, sorted(names[2:] + [mine.name]))


if __name__ == "__main__":
    unittest.main()
