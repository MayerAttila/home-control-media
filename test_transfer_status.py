import sqlite3
from contextlib import closing
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import transfer_status as status


class TransferStatus(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "home-control"
        self.save = self.root / "downloads/home-control/series"
        self.save.mkdir(parents=True)
        self.row = dict(hash="a"*40, progress=1, amount_left=0, state="stalledUP",
                        save_path=status.PREFIX+"series", added_on=1)
        self.job = (dict(title="Example", season=1), "series")
        self.files = []
        for n in (1, 2):
            name = f"X.S01E0{n}.mkv"
            (self.save/name).write_bytes(b"test")
            self.files.append(dict(name=name, priority=1, progress=1, size=4))
        self.links = status.plan(self.root, *self.job, self.save, self.files)

    def check_flow(self, index, done=False):
        return status.inspect(self.row, self.files, self.root, index, self.job, done)

    def test_pipeline(self):
        self.assertEqual(self.check_flow({})["stage"], "processing")
        self.assertEqual(self.check_flow({}, True)["stage"], "missing")
        status.publish(self.links)
        self.assertEqual(self.check_flow(None)["stage"], "offline")
        first, second = self.links
        index = {second: dict(id="b", season=1, episode=2)}
        self.assertEqual(self.check_flow(index)["stage"], "scanning")
        index[first] = dict(id="a", season=1, episode=1)
        flow = self.check_flow(index)
        self.assertEqual(flow["stage"], "ready")
        self.assertEqual([v["id"] for v in flow["playable"]], ["a","b"])

    def test_trackers_do_not_expose_credentials(self):
        data = status.trackers([dict(url="http://token@tracker.test:80/private?key=secret",
                                    status=4, msg="Host not found (secret)"),
                                dict(url="** [DHT] **", status=2)])
        self.assertEqual(data, [dict(host="tracker.test", status=4, dns=True)])

    def test_retry_rejects_unfinished_and_unmanaged(self):
        jobs = Mock()
        jobs.find.return_value = dict(self.row, progress=.5)
        body = dict(id=self.row["hash"], action="refresh")
        with self.assertRaises(status.Failure):
            status.retry(jobs, body)
        jobs.find.return_value = self.row
        with patch.object(status,"volume",return_value=1), patch.object(status,"selected",return_value=None):
            with self.assertRaises(status.Failure):
                status.retry(jobs, body)
        jobs.s.q.assert_not_called()

    def test_retry_only_publishes_requested_selection(self):
        jobs = Mock()
        jobs.find.return_value = self.row
        jobs.s.q.return_value = self.files
        with closing(sqlite3.connect(self.root/"published.sqlite3")) as db, db:
            db.execute("CREATE TABLE published(hash TEXT PRIMARY KEY, added INTEGER)")
        with patch.object(status,"volume",return_value=1), patch.object(status,"selected",return_value=self.job), \
                patch.object(status,"BASE",self.root), patch.dict(status.os.environ, MEDIA_MOUNT=str(self.root.parent)):
            body = dict(id=self.row["hash"],action="refresh")
            self.assertTrue(status.retry(jobs,body)["ok"])
            self.assertTrue(status.retry(jobs,body)["ok"])
            self.assertTrue(all(dst.samefile(src) for dst,src in self.links.items()))
            self.assertIn((self.row["hash"],1),status.history())

