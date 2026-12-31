from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import hashlib
import threading
import urllib.request
from urllib.error import HTTPError

from server import Handler, Server
from adapters import Failure, Services, torrent_info, kind
from jobs import Jobs

# Synthetic public-domain text fixture. No tracker or real torrent files.
PAYLOAD = b"Home Control test"
INFO = b"d6:lengthi17e4:name8:test.txt12:piece lengthi16384e6:pieces20:" + hashlib.sha1(PAYLOAD).digest() + b"e"
TORRENT = b"d4:info" + INFO + b"e"
HASH = hashlib.sha1(INFO).hexdigest()
MOVIE = dict(id="movie:42", title="Example", year="2020")


class Fake:
    def __init__(self):
        self.rows = []
        self.adds = 0
        self.scans = 0
        self.matched = False
        self.fail = False

    def search(self, spec):
        return [dict(title="Example.2020.1080p", size=17, downloadUrl="internal-only")]

    def fetch(self, link):
        return TORRENT

    def q(self, route, fields=None, raw=None):
        if route == "app/preferences":
            return {"temp_path_enabled": True, "temp_path": "/data/incomplete"}
        if route.startswith("torrents/info"):
            return self.rows
        if route == "torrents/add":
            self.adds += 1
            assert raw == TORRENT and fields["savepath"] == "/data/movies"
            self.rows = [dict(hash=HASH, name="Example", size=17, dlspeed=0, upspeed=0, save_path=fields["savepath"], state="downloading", progress=0)]
            if self.fail:
                raise Failure("timeout")
        elif route in ("torrents/start", "torrents/stop"):
            self.rows[0]["state"] = route

    def jelly(self, route, post=False):
        assert post and route == "/Library/Refresh"
        self.scans += 1

    def playable(self, spec, path):
        return self.matched


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)/"jobs.db"
        self.fake = Fake()
        self.jobs = Jobs(self.path, self.fake, lambda: 1024)
        self.addCleanup(self.jobs.db.close)
        result = self.jobs.search(MOVIE)
        self.assertNotIn("internal-only", str(result))
        self.body = dict(releaseId=result["releases"][0]["id"], targetId="movies")

    def test_hash_and_reject_bad_metadata(self):
        self.assertEqual(torrent_info(TORRENT), (HASH,17))
        for bad in [b"invalid", b"de", TORRENT[:-1], TORRENT+b"bad"]:
            with self.assertRaises(Failure):
                torrent_info(bad)

    def test_ncore_categories(self):
        from adapters import category_labels
        from jobs import release_metadata
        source = dict(definitionName="ncore", capabilities=dict(categories=[
            dict(id=1, name="Film/HD/Eng"), dict(id=2, name="Sorozat/SD/Hun"),
            dict(id=3, name="Movies/HD"), dict(id=4, name="E-book/Hun")]))
        labels = category_labels(source)
        def meta(*ids):
            return release_metadata(dict(categories=[dict(id=i) for i in ids]), labels)
        self.assertEqual(meta(3, 1), {"categoryLanguage":"eng"})
        self.assertEqual(meta(2), {"categoryLanguage":"hun"})
        self.assertEqual(meta(1, 2), {})
        self.assertEqual(meta(3, 4), {})
        self.assertFalse(category_labels(dict(source, definitionName="other")))

    def test_episode_not_pack(self):
        s = dict(id="tv:42",season=1)
        self.assertEqual(kind(s,"Show.S01.1080p"),"évadcsomag")
        self.assertIsNone(kind(s,"Show.S01E02.1080p"))
        self.assertEqual(kind(dict(s,episode=2),"Show.S01E02.720p"),"epizód")

    def test_duplicate_timeout_and_restart(self):
        self.fake.fail = True
        self.assertTrue(self.jobs.add(self.body)["accepted"])
        self.assertEqual(self.jobs.add(self.body)["id"],HASH)
        self.jobs.db.close()
        jobs = Jobs(self.path,self.fake,lambda:1024)
        self.addCleanup(jobs.db.close)
        jobs.update()
        self.assertEqual(jobs.listing()["jobs"][0]["stage"],"accepted")
        new = jobs.search(MOVIE)["releases"][0]
        jobs.add(dict(releaseId=new["id"], targetId="movies"))
        self.assertEqual(self.fake.adds,1)
        self.assertNotIn(b"internal-only", self.path.read_bytes())

    def test_offline_disk_and_capacity(self):
        for free in [None, 5]:
            self.jobs.disk = lambda: free
            with self.assertRaises(Failure):
                self.jobs.add(self.body)
        self.assertEqual(self.fake.adds,0)

    def test_invalid_target_and_expired(self):
        with self.assertRaises(Failure):
            self.jobs.add(dict(self.body,targetId="../"))
        with patch("jobs.time.monotonic",return_value=10**14):
            with self.assertRaises(Failure):
                self.jobs.add(self.body)
        self.assertEqual(self.fake.adds,0)

    @patch("jobs.time.sleep")
    def test_removed_selection_requires_explicit_new_request(self, sleep):
        self.jobs.add(self.body)
        self.fake.rows[0].update(progress=1, state="uploading", content_path="/data/movies/Example")
        self.fake.matched = True
        self.jobs.update()
        self.fake.rows.clear()
        self.jobs.update()
        self.assertEqual(self.fake.adds, 1)
        self.assertEqual(self.jobs.listing()["jobs"][0]["state"], "removed")
        self.assertEqual(self.jobs.listing()["jobs"][0]["stage"], "ready")
        self.fake.matched = False
        self.jobs.update()
        self.assertNotEqual(self.jobs.listing()["jobs"][0]["stage"], "ready")
        new = dict(self.body, releaseId=self.jobs.search(MOVIE)["releases"][0]["id"])
        with patch.object(self.fake, "q", side_effect=Failure("offline")):
            with self.assertRaises(Failure):
                self.jobs.add(new)
        self.assertEqual(self.fake.adds, 1)
        self.jobs.add(new)
        self.jobs.add(new)
        self.assertEqual(self.fake.adds, 2)

    def test_concurrent_readd_only_submits_once(self):
        from concurrent.futures import ThreadPoolExecutor
        self.jobs.add(self.body)
        self.fake.rows.clear()
        barrier = threading.Barrier(2)
        def attempt():
            jobs = Jobs(self.path, self.fake, lambda: 1024)
            try:
                key = jobs.search(MOVIE)["releases"][0]["id"]
                prepare = jobs.prepare_transfer
                def simultaneous(*args):
                    current = prepare(*args)
                    barrier.wait(timeout=3)
                    return current
                jobs.prepare_transfer = simultaneous
                return jobs.add(dict(releaseId=key, targetId="movies"))["accepted"]
            except Failure as exc:
                self.assertIn("megváltozott", str(exc))
                return False
            finally:
                jobs.db.close()
        with ThreadPoolExecutor(max_workers=2) as pool:
            attempts = [pool.submit(attempt) for _ in range(2)]
            self.assertEqual(sum(f.result() for f in attempts), 1)
        self.assertEqual(self.fake.adds, 2)

    def test_pack_selection_survives_torrent_removal(self):
        import json
        self.jobs.add(self.body)
        spec = dict(id="tv:42", season=1)
        self.jobs.db.execute("UPDATE jobs SET target='series',spec=?", (json.dumps(spec),))
        self.fake.rows[0].update(progress=1, state="uploading", save_path="/data/series",
                                 content_path="/data/series/Example")
        files = [dict(name="Example/"+name, priority=int(name!="3.mkv"))
                 for name in ("1.mkv","2.mkv","3.mkv","sample.mkv","1.srt")]
        def query(route):
            if route.startswith("torrents/files"):
                return files
            return Fake.q(self.fake,route)
        def playable(spec, path, selected):
            self.assertEqual(selected, [path+"/1.mkv", path+"/2.mkv"])
            return True
        with patch.object(self.fake, "q", side_effect=query), patch.object(self.fake,"playable",side_effect=playable):
            self.jobs.update()
            self.fake.rows.clear()
            self.jobs.update()
            row = self.jobs.listing()["jobs"][0]
            self.assertEqual((row["state"], row["stage"]), ("removed", "ready"))

    def test_pack_requires_every_selected_video(self):
        service = object.__new__(Services)
        spec = dict(id="tv:42", season=1)
        path = "/data/series/Example"
        eps = [dict(Path=path+"/1.mkv", ParentIndexNumber=1, IndexNumber=1)]
        service.jelly = lambda route, params: {"Items": [
            dict(Id="show", ProviderIds={"Tmdb":"42"})] if route == "/Items" else eps}
        self.assertFalse(service.playable(spec, path))
        files = [path+"/1.mkv", path+"/2.mkv"]
        self.assertFalse(service.playable(spec, path, files))
        eps.append(dict(Path=files[1], ParentIndexNumber=1, IndexNumber=2))
        self.assertTrue(service.playable(spec, path, files))
        self.assertFalse(service.playable(spec, path, []))

    def test_scan_and_seed(self):
        self.jobs.add(self.body)
        self.fake.rows[0].update(progress=1,state="uploading",content_path="/data/incomplete/Example")
        self.jobs.update()
        self.assertEqual(self.fake.scans,0)
        self.fake.rows[0]["content_path"]="/data/movies/Example"
        self.jobs.update()
        self.assertEqual(self.fake.scans,1)
        self.assertEqual(self.jobs.listing()["jobs"][0]["stage"],"scanning")
        self.jobs.control({"id":HASH,"action":"refresh"})
        self.fake.matched=True
        self.jobs.update()
        j=self.jobs.listing()["jobs"][0]
        self.assertEqual((j["stage"],j["state"]),("ready","uploading"))
        self.assertEqual(self.fake.adds,1)

    @patch("jobs.time.sleep")
    def test_late_publication(self, sleep):
        def delayed(route, *args):
            if route.startswith("torrents/info") and self.fake.adds and sleep.call_count < 2:
                return []
            return Fake.q(self.fake, route, *args)
        with patch.object(self.fake, "q", side_effect=delayed):
            self.assertTrue(self.jobs.add(self.body)["accepted"])
        self.assertEqual(self.fake.adds, 1)
        self.assertEqual(sleep.call_count, 2)

    @patch("jobs.time.sleep")
    def test_late_list_confirmation_checks_target(self, sleep):
        with patch.object(self.jobs, "find", return_value=None):
            with self.assertRaisesRegex(Failure, "Nincs visszaigazolás"):
                self.jobs.add(self.body)
        self.fake.rows[0]["save_path"] = "/data/series"
        self.jobs.transfers()
        self.assertEqual(self.jobs.listing()["jobs"][0]["stage"], "pending")
        self.fake.rows[0]["save_path"] = "/data/movies/"
        self.jobs.transfers()
        self.assertEqual(self.jobs.listing()["jobs"][0]["stage"], "accepted")
        self.assertEqual(self.fake.adds, 1)

    @patch("jobs.time.sleep")
    def test_retry_after_unconfirmed_add(self, sleep):
        with patch.object(self.fake, "q", wraps=self.fake.q) as mock:
            mock.side_effect = lambda route,*args: None if route=="torrents/add" else Fake.q(self.fake,route,*args)
            with self.assertRaises(Failure):
                self.jobs.add(self.body)
        with self.assertRaises(Failure):
            self.jobs.add(self.body)
        self.assertEqual(self.fake.adds,0)
        self.jobs.db.execute("UPDATE jobs SET requested=0")
        self.assertTrue(self.jobs.add(self.body)["accepted"])
        self.assertEqual(self.fake.adds,1)

    def test_manual(self):
        for _ in range(2):
            self.assertEqual(self.jobs.upload("movies", TORRENT)["id"], HASH)
        self.assertEqual(self.fake.adds, 1)
        self.assertEqual(self.jobs.listing()["jobs"], [])
        self.jobs.transfer_control(dict(action="stop", id=HASH))
        self.assertEqual(self.fake.rows[0]["state"], "torrents/stop")
        with self.assertRaises(ValueError):
            self.jobs.transfer_control(dict(action="delete", id=HASH))
        with self.assertRaises(Failure):
            self.jobs.upload("series", TORRENT)

    def test_v2_metadata(self):
        info = b"d9:file treed1:xd0:d6:lengthi12eeee12:meta versioni2ee"
        self.assertEqual(torrent_info(b"d4:info"+info+b"e"), (hashlib.sha256(info).hexdigest(), 12))

    def test_proxy_only(self):
        s=object.__new__(Services)
        s.indexer=1
        with self.assertRaises(Failure):
            s.fetch("https://example.invalid/anything")

    def test_targets_while_search_is_blocked(self):
        started, release = threading.Event(), threading.Event()

        def slow(spec):
            started.set()
            release.wait(5)
            return []

        with Server(("127.0.0.1",0),Handler) as server:
            server.configure(":memory:", Fake, disk=lambda: 1024)
            server.auth = b"Bearer test"
            url = "http://127.0.0.1:%s/media/" % server.server_port
            headers = {"Authorization":"Bearer test", "Content-Type":"application/json"}
            def search():
                req = urllib.request.Request(url+"releases/search", b'{"id":"movie:42","title":"Example","year":"2020"}', headers)
                with urllib.request.urlopen(req, timeout=6) as r:
                    r.read()
            server.catalog.s.search = slow
            listener = threading.Thread(target=server.serve_forever, daemon=True)
            listener.start()
            worker = threading.Thread(target=search)
            worker.start()
            try:
                self.assertTrue(started.wait(2))
                req = urllib.request.Request(url+"targets", headers=headers)
                with urllib.request.urlopen(req, timeout=2) as r:
                    self.assertIn(b"movies", r.read())
                req = urllib.request.Request(url+"downloads", headers=headers)
                with urllib.request.urlopen(req, timeout=2) as r:
                    self.assertIn(b"jobs", r.read())
                self.assertTrue(worker.is_alive())
            finally:
                release.set()
                worker.join(6)
                server.shutdown()
                listener.join()

    def test_targets_only(self):
        with Server(("127.0.0.1",0),Handler) as server:
            server.jobs = self.jobs
            server.targets_only = True
            server.auth = b"Bearer test"
            url = "http://127.0.0.1:%s/media/downloads" % server.server_port
            thread = threading.Thread(target=server.handle_request, daemon=True)
            thread.start()
            req = urllib.request.Request(url, headers={"Authorization":"Bearer test"})
            with self.assertRaises(HTTPError) as err:
                urllib.request.urlopen(req,timeout=3)
            self.assertEqual(err.exception.code, 403)
            thread.join(3)

    def test_authenticated_http(self):
        with Server(("127.0.0.1",0),Handler) as server:
            server.jobs=self.jobs
            server.auth=b"Bearer test"
            url="http://127.0.0.1:%s/media/targets"%server.server_port
            for token in ["wrong","test"]:
                thread=threading.Thread(target=server.handle_request,daemon=True)
                thread.start()
                req=urllib.request.Request(url,headers={"Authorization":"Bearer "+token})
                try:
                    with urllib.request.urlopen(req,timeout=3) as r:
                        self.assertEqual(token,"test")
                        self.assertIn(b"movies",r.read())
                except HTTPError as e:
                    self.assertEqual((e.code, token),(401,"wrong"))
                thread.join(3)

if __name__=="__main__":
    unittest.main()
