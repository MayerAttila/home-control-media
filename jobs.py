import json
import os
import re
import secrets
import shutil
import sqlite3
import time
from pathlib import Path
from adapters import Failure, kind, query, torrent_info


VIDEO = {".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".mov", ".mpg", ".m2ts"}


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


def release_metadata(row, categories):
    """Use only the language hint from nCore movie/TV categories."""
    labels = {categories.get(c.get("id"), "") for c in row.get("categories") or []}
    hints = {label.split("/")[-1].lower() for label in labels
             if re.fullmatch(r"(Film|Sorozat)/[^/]+/(Hun|Eng)", label, re.I)}
    return {"categoryLanguage": hints.pop()} if len(hints) == 1 else {}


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
        self.removed = set()
        self.db.execute("CREATE TABLE IF NOT EXISTS packs (hash TEXT PRIMARY KEY, files TEXT)")

    def targets(self):
        space = self.disk()
        return [dict(id=k, label="HDD 1 › "+v, free=space, mounted=space is not None)
                for k, v in (("movies", "Filmek"), ("series", "Sorozatok"))]

    def expire(self):
        self.results = {k:v for k,v in self.results.items() if v[0] > time.monotonic()}

    def remember(self, offers):
        self.expire()
        self.results.update(offers)
        while len(self.results) > 2000:
            self.results.pop(next(iter(self.results)))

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
        offers = {}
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
            offers[key] = (time.monotonic()+600, spec, name, r["downloadUrl"], digest, size)
            out.append(dict(id=key, name=name, size=size, seeders=r.get("seeders"), kind=category,
                            **release_metadata(r, getattr(self.s, "ncore_categories", {})),
                            running=(digest in active) if digest and active is not None else None))
        self.remember(offers)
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

    def selection_path(self, target):
        return getattr(self.s, "selection_root", "/data") + "/" + target

    def add(self, body):
        key, target = body["releaseId"], body["targetId"]
        row = self.db.execute("SELECT * FROM jobs WHERE release=?", (key,)).fetchone()
        if row and row["target"] != target:
            raise Failure("Hibás célmappa.")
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
        path = self.selection_path(target)
        old = self.db.execute("SELECT * FROM jobs WHERE hash=?", (digest,)).fetchone()
        if old and old["target"] != target:
            raise Failure("Hibás célmappa.")
        if old and old["stage"] == "pending" and not self.retryable(old):
            return self.confirm(digest)
        current = self.prepare_transfer(digest, path, actual)
        if current and old:
            return self.confirm(digest, current)
        # Compare the snapshot again under the write lock. Never hold it during network I/O.
        with self.db:
            if not self.db.in_transaction:
                self.db.execute("BEGIN IMMEDIATE")
            latest = self.db.execute("SELECT * FROM jobs WHERE hash=?", (digest,)).fetchone()
            if latest != old:
                raise Failure("A letöltés állapota megváltozott. Ellenőrizd a Letöltések oldalt.")
            if old:
                self.db.execute("DELETE FROM jobs WHERE hash=?", (digest,))
                self.db.execute("DELETE FROM packs WHERE hash=?", (digest,))
            self.db.execute("INSERT INTO jobs(hash,release,spec,name,target,stage,requested) VALUES(?,?,?,?,?,?,?)",
                            (digest, key, json.dumps(spec), name, target, "pending", int(time.time())))
        record = self.submit(current, digest, path, raw)
        return self.confirm(digest, record)

    def prepare_transfer(self, digest, path, actual):
        current = self.find(digest)
        if current and current.get("save_path","").rstrip("/") != path:
            raise Failure("Ez a torrent már másik célmappában van.")
        prefs = self.s.q("app/preferences")
        if not prefs.get("temp_path_enabled") or prefs.get("temp_path","").rstrip("/") != "/data/incomplete":
            raise Failure("Állítsd be a qBittorrent félkész mappáját.")
        self.check(actual)
        return current

    def wait_for_transfer(self, digest, path):
        # qBittorrent can accept an add before publishing its torrent record.
        # Retry only the read, never the submission.
        for delay in (0, 0.15, 0.35, 0.75, 1.25, 2.5):
            if delay:
                time.sleep(delay)
            try:
                record = self.find(digest)
            except Failure:
                break
            if record and record.get("save_path", "").rstrip("/") == path:
                return record
        raise Failure("Nincs visszaigazolás. Ellenőrizd a Letöltések oldalt, mielőtt újra próbálod.")

    def submit(self, current, digest, path, raw):
        if not current:
            try:
                self.s.q("torrents/add", dict(savepath=path, autoTMM="false"), raw)
            except Failure:
                # A lost response does not imply that qBittorrent rejected it.
                return self.wait_for_transfer(digest, path)
        return current or self.wait_for_transfer(digest, path)

    def upload(self, target, raw):
        if target not in ("movies", "series"):
            raise ValueError()
        digest, actual = torrent_info(raw)
        self.check(actual)
        path = "/data/" + target
        current = self.prepare_transfer(digest, path, actual)
        self.submit(current, digest, path, raw)
        return {"accepted": True, "id": digest}

    def transfers(self):
        fields = ("hash", "name", "state", "progress", "size", "dlspeed", "upspeed", "save_path")
        extra = ("uploaded", "ratio", "seeding_time", "eta", "added_on") if hasattr(self.s, "selection_root") else ()
        items = [{key: row[key] for key in fields + extra if key in row} for row in self.s.q("torrents/info")]
        pending = self.db.execute("SELECT hash, target FROM jobs WHERE stage='pending'").fetchall()
        if pending:
            paths = {r["hash"].lower(): r["save_path"].rstrip("/") for r in items}
            with self.db:
                self.db.executemany("UPDATE jobs SET stage='accepted' WHERE hash=? AND stage='pending'",
                                    [(h,) for h, target in pending if paths.get(h) == self.selection_path(target)])
        return {"items": items}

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

    def confirm(self, digest, record=None):
        if record is None:
            target = self.db.execute("SELECT target FROM jobs WHERE hash=?", (digest,)).fetchone()
            if not target:
                raise Failure("Ismeretlen letöltés.")
            record = self.wait_for_transfer(digest, self.selection_path(target[0]))
        with self.db:
            self.db.execute("UPDATE jobs SET stage='accepted' WHERE hash=? AND stage='pending'", (digest,))
        self.removed.discard(digest)
        self.live[digest] = record
        return {"accepted": True, "id": digest}

    def playable(self, row, path, record):
        spec = json.loads(row["spec"])
        if folder(spec) != "series" or spec.get("episode"):
            return self.s.playable(spec, path)
        digest = row["hash"]
        if record:
            save = record["save_path"].rstrip("/")
            files = self.s.q("torrents/files?hash=" + digest)
            selected = [save + "/" + f["name"] for f in files
                        if f.get("priority") and Path(f["name"]).suffix.lower() in VIDEO
                        and not re.search(r"(?i)(^|[ ./_-])sample([ ./_-]|$)", f["name"])]
            with self.db:
                self.db.execute("""INSERT INTO packs VALUES (?,?) ON CONFLICT(hash)
                    DO UPDATE SET files=excluded.files WHERE packs.files != excluded.files""",
                    (digest, json.dumps(selected)))
        else:
            saved = self.db.execute("SELECT files FROM packs WHERE hash=?", (digest,)).fetchone()
            selected = json.loads(saved[0]) if saved else []
        return self.s.playable(spec, path, selected)

    def update(self):
        self.expire()
        jobs = self.db.execute("SELECT * FROM jobs").fetchall()
        if not jobs:
            return
        try:
            self.live = {r["hash"].lower():r for r in self.s.q("torrents/info")}
        except Failure:
            self.live = {}
            self.removed.clear()
            raise
        self.removed = {row["hash"] for row in jobs if row["hash"] not in self.live and row["stage"] != "pending"}
        scan = False
        for row in jobs:
            digest = row["hash"]
            r = self.live.get(digest)
            if not r:
                if digest in self.removed:
                    try:
                        ready = row["path"] and self.playable(row, row["path"], None)
                        stage = "ready" if ready else "removed"
                    except Failure:
                        stage = "failed"
                    if stage != row["stage"]:
                        with self.db:
                            self.db.execute("UPDATE jobs SET stage=? WHERE hash=?", (stage, digest))
                continue
            stage, refresh = row["stage"], row["refresh"]
            path = r.get("content_path","")
            if r["progress"] < 1 or r["state"] in ("moving","error","missingFiles") or not path.startswith("/data/"+row["target"]+"/"):
                stage = "accepted"
            elif stage != "ready" or path != row["path"] or row["target"] == "series":
                try:
                    if self.playable(row, path, r):
                        stage = "ready"
                    elif not refresh:
                        if not scan:
                            self.s.jelly("/Library/Refresh", post=True)
                            scan = True
                        refresh = int(time.time())
                        stage = "scanning"
                    else:
                        stage = "unmatched" if time.time()-refresh > 600 else "scanning"
                except Failure:
                    stage = "failed"
            with self.db:
                self.db.execute("UPDATE jobs SET stage=?,refresh=?,path=? WHERE hash=?", (stage,refresh,path,digest))

    def listing(self):
        rows = []
        for job in self.db.execute("SELECT * FROM jobs ORDER BY requested DESC"):
            r = self.live.get(job["hash"], {})
            row = {k:r.get(k) for k in ("progress","state","dlspeed","upspeed","eta","uploaded","ratio","seeding_time","size")}
            if job["hash"] in self.removed:
                row["state"] = "removed"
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
