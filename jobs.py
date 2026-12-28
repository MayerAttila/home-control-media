import json
import os
import re
import secrets
import shutil
import sqlite3
import time
from pathlib import Path
from adapters import Failure, kind, query, torrent_info


def volume():
    mount = Path(os.environ["MEDIA_MOUNT"])
    uuid = os.environ["MEDIA_UUID"]
    data = mount / "home-control"
    try:
        if (not mount.is_absolute() or not mount.is_mount() or mount.resolve() != mount
                or mount.stat().st_dev == Path("/").stat().st_dev
                or (data/".home-control-volume").read_text().strip() != uuid):
            return None
        for path in [data, data/"movies", data/"series", data/"incomplete"]:
            if (not path.is_dir() or path.is_symlink() or path.stat().st_dev != mount.stat().st_dev):
                return None
        return shutil.disk_usage(data).free
    except OSError:
        return None


def folder(spec):
    return "movies" if spec["id"].startswith("movie:") else "series"


class Jobs:
    def __init__(self, path, services, disk=volume):
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS jobs (
            hash TEXT PRIMARY KEY, release TEXT UNIQUE, spec TEXT, name TEXT, target TEXT,
            stage TEXT, requested INTEGER, refresh INTEGER DEFAULT 0, path TEXT DEFAULT '')""")
        self.s = services
        self.disk = disk
        self.results = {}
        self.live = {}

    def targets(self):
        space = self.disk()
        return [dict(id=k, label="HDD 1 › "+v, free=space, mounted=space is not None)
                for k, v in (("movies", "Filmek"), ("series", "Sorozatok"))]

    def expire(self):
        self.results = {k:v for k,v in self.results.items() if v[0] > time.monotonic()}

    def search(self, body):
        spec = {k: body[k] for k in ("id", "title", "year", "season", "episode") if k in body}
        query(spec)
        self.expire()
        rows = self.s.search(spec)
        try:
            active = {r["hash"].lower() for r in self.s.q("torrents/info")}
        except Failure:
            active = None
        out = []
        for r in rows[:100]:
            name = r.get("title", "")
            if not name or re.search(r'(?i)://|passkey=|apikey=|magnet:|[\r\n]', name):
                continue
            category = kind(spec, name)
            if not category:
                continue
            key = secrets.token_urlsafe(24)
            digest = str(r.get("infoHash") or "").lower()
            size = r.get("size")
            self.results[key] = (time.monotonic()+600, spec, name, r["downloadUrl"], digest, size)
            out.append(dict(id=key, name=name, size=size, seeders=r.get("seeders"), kind=category,
                            running=(digest in active) if digest and active is not None else None))
        while len(self.results) > 2000:
            self.results.pop(next(iter(self.results)))
        return {"releases": out}

    def check(self, size):
        free = self.disk()
        if free is None:
            raise Failure("A médialemez nincs csatolva.")
        if size and size > free:
            raise Failure("Kevés a szabad hely.")

    @staticmethod
    def retryable(row):
        return row["stage"] == "pending" and time.time() - row["requested"] >= 90

    def add(self, body):
        key, target = body["releaseId"], body["targetId"]
        row = self.db.execute("SELECT * FROM jobs WHERE release=?", (key,)).fetchone()
        if row and not self.retryable(row):
            return self.confirm(row["hash"])
        self.expire()
        if key not in self.results:
            raise Failure("Lejárt a találat. Keress újra.")
        _, spec, name, link, expected, size = self.results[key]
        if target != folder(spec):
            raise Failure("Hibás célmappa.")
        self.check(size)
        raw = self.s.fetch(link)
        digest, actual = torrent_info(raw)
        if expected and expected != digest:
            raise Failure("Eltérő torrentazonosító.")
        self.check(actual)
        path = "/data/"+target
        old = self.db.execute("SELECT * FROM jobs WHERE hash=?", (digest,)).fetchone()
        if old and not self.retryable(old):
            return self.confirm(digest)
        current = self.prepare_transfer(digest, path, actual)
        with self.db:
            if old:
                self.db.execute("DELETE FROM jobs WHERE hash=? AND stage='pending'", (digest,))
            self.db.execute("INSERT INTO jobs(hash,release,spec,name,target,stage,requested) VALUES(?,?,?,?,?,?,?)",
                            (digest, key, json.dumps(spec), name, target, "pending", int(time.time())))
        self.submit(current, digest, path, raw)
        return self.confirm(digest)

    def prepare_transfer(self, digest, path, actual):
        current = self.find(digest)
        if current and current.get("save_path","").rstrip("/") != path:
            raise Failure("Ez a torrent már másik célmappában van.")
        prefs = self.s.q("app/preferences")
        if not prefs.get("temp_path_enabled") or prefs.get("temp_path","").rstrip("/") != "/data/incomplete":
            raise Failure("Állítsd be a qBittorrent félkész mappáját.")
        self.check(actual)
        return current

    def submit(self, current, digest, path, raw):
        if not current:
            try:
                self.s.q("torrents/add", dict(savepath=path, autoTMM="false"), raw)
            except Failure:
                if not self.find(digest):
                    raise

    def upload(self, target, raw):
        if target not in ("movies", "series"):
            raise ValueError()
        digest, actual = torrent_info(raw)
        self.check(actual)
        path = "/data/" + target
        current = self.prepare_transfer(digest, path, actual)
        self.submit(current, digest, path, raw)
        record = self.find(digest)
        if not record or record.get("save_path", "").rstrip("/") != path:
            raise Failure("Az átvétel még nem igazolt. Ellenőrizd a letöltéseket.")
        return {"accepted": True, "id": digest}

    def transfers(self):
        fields = ("hash", "name", "state", "progress", "size", "dlspeed", "upspeed", "save_path")
        return {"items": [{key: row[key] for key in fields} for row in self.s.q("torrents/info")]}

    def transfer_control(self, body):
        action, digest = body["action"], body["id"]
        if action not in ("start", "stop") or not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", digest):
            raise ValueError()
        if not self.find(digest):
            raise Failure("Ismeretlen letöltés.")
        if action == "start":
            self.check(0)
        self.s.q("torrents/" + action, {"hashes": digest})
        return {"ok": True}


    def find(self, digest):
        return next((r for r in self.s.q("torrents/info?hashes="+digest) if r["hash"].lower()==digest), None)

    def confirm(self, digest):
        record = self.find(digest)
        if not record:
            raise Failure("Az átvétel még nem igazolt. Ellenőrizd a Letöltések oldalt.")
        with self.db:
            self.db.execute("UPDATE jobs SET stage='accepted' WHERE hash=? AND stage='pending'", (digest,))
        self.live[digest] = record
        return {"accepted": True, "id": digest}

    def update(self):
        self.expire()
        jobs = self.db.execute("SELECT * FROM jobs").fetchall()
        if not jobs:
            return
        try:
            self.live = {r["hash"].lower():r for r in self.s.q("torrents/info")}
        except Failure:
            self.live = {}
            raise
        scan = False
        for row in jobs:
            digest = row["hash"]
            r = self.live.get(digest)
            if not r:
                continue
            stage, refresh = row["stage"], row["refresh"]
            path = r.get("content_path","")
            if r["progress"] < 1 or r["state"] in ("moving","error","missingFiles") or not path.startswith("/data/"+row["target"]+"/"):
                stage = "accepted"
            elif stage != "ready" or path != row["path"]:
                try:
                    if self.s.playable(json.loads(row["spec"]), path):
                        stage = "ready"
                    elif not refresh:
                        if not scan:
                            self.s.jelly("/Library/Refresh", post=True)
                            scan = True
                        refresh = int(time.time())
                        stage = "scanning"
                    elif time.time()-refresh > 600:
                        stage = "unmatched"
                except Failure:
                    stage = "failed"
            with self.db:
                self.db.execute("UPDATE jobs SET stage=?,refresh=?,path=? WHERE hash=?", (stage,refresh,path,digest))

    def listing(self):
        rows = []
        for job in self.db.execute("SELECT * FROM jobs ORDER BY requested DESC"):
            r = self.live.get(job["hash"], {})
            row = {k:r.get(k) for k in ("progress","state","dlspeed","upspeed","eta","uploaded","ratio","seeding_time","size")}
            row.update(id=job["hash"], name=job["name"], media=json.loads(job["spec"]), target=job["target"], stage=job["stage"])
            rows.append(row)
        return {"jobs": rows}

    def control(self, body):
        digest, action = body["id"], body["action"]
        row = self.db.execute("SELECT * FROM jobs WHERE hash=?", (digest,)).fetchone()
        if not row:
            raise Failure("Ismeretlen letöltés.")
        if action in ("stop","start"):
            if action == "start":
                self.check(0)
            self.s.q("torrents/"+action, {"hashes": digest})
        elif action == "refresh":
            self.check(0)
            self.s.jelly("/Library/Refresh", post=True)
            with self.db:
                self.db.execute("UPDATE jobs SET stage='scanning',refresh=? WHERE hash=?", (int(time.time()),digest))
        else:
            raise Failure("Hibás művelet.")
        return {"ok": True}
