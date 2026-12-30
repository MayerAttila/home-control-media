import tempfile
import unittest
from pathlib import Path

from publish_media import plan, publish


class PublishTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.save = self.root / "downloads"
        self.save.mkdir()
        self.spec = dict(title="Example", season=4)

    def files(self, *names):
        for name in names:
            (self.save/name).write_bytes(b"test")
        return [dict(name=n, priority=1, progress=1, size=4) for n in names]

    def series(self, files):
        return plan(self.root, self.spec, "series", self.save, files)

    def test_links_and_retries(self):
        links = self.series(self.files("X.S04E01.mkv", "X.S04E01.hu.srt", "X.S04E02.mkv"))
        publish(links)
        publish(links)
        self.assertEqual(len(links), 3)
        self.assertTrue(all(dst.samefile(src) for dst, src in links.items()))
        self.assertTrue((self.root/"series/Example/Season 04/Example S04E01.hu.srt").exists())

    def test_movie_and_conflict(self):
        files = self.files("X.mkv")
        spec = dict(title="Example", year="2020")
        links = plan(self.root, spec, "movies", self.save, files)
        dst = self.root/"movies/Example (2020)/Example (2020).mkv"
        self.assertIn(dst, links)
        dst.parent.mkdir(parents=True)
        dst.write_bytes(b"existing")
        with self.assertRaises(FileExistsError):
            publish(links)
        self.assertEqual(dst.read_bytes(), b"existing")

    def test_unsafe_incomplete_and_wrong_season(self):
        for item in (dict(name="../x"), dict(name="/tmp/x"),
                     self.files("X.S03E01.mkv")[0], dict(self.files("X.S04E01.mkv")[0], progress=.5)):
            with self.assertRaises(ValueError):
                self.series([item])

    def test_duplicate_episode(self):
        with self.assertRaises(FileExistsError):
            self.series(self.files("a.S04E01.mkv", "b.S04E01.mkv"))
