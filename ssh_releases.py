"""Short-lived offers shared by the paired Media API and publisher."""
import json
import os
import time
import xml.etree.ElementTree as ET
from pathlib import Path

from adapters import Failure, QBittorrent, Services, call, opener, category_labels
from jobs import Jobs


class LocalSearch(QBittorrent):
    selection_root = "/data/downloads/home-control"
    pro = Services.pro
    search = Services.search
    fetch = Services.fetch

    def configure(self):
        try:
            path = Path.home() / "hc-downloads/state/prowlarr/config.xml"
            self.pro_key = ET.parse(path).findtext("ApiKey")
            rows = call(opener(), self.pro + "/api/v1/indexer", "Prowlarr",
                        {"X-Api-Key": self.pro_key})
            indexer = next(r for r in rows if r.get("enable") and
                           r.get("definitionName") == "ncore")
            self.indexer = indexer["id"]
            self.ncore_categories = category_labels(indexer)
        except (OSError, ET.ParseError, StopIteration):
            raise Failure("Nem elérhető az nCore a Prowlarrban.") from None


def releases(service, route, payload):
    if route == "media/targets":
        jobs = Jobs(":memory:", service)
        try:
            return {"targets": jobs.targets()}
        finally:
            jobs.db.close()
    if route not in ("media/releases/search", "media/downloads") or not payload:
        raise ValueError()
    body = json.loads(payload)
    os.umask(0o077)
    jobs = Jobs(Path(__file__).with_name("selections.sqlite3"), service)
    try:
        return select(jobs, service, route, body)
    finally:
        jobs.db.close()


def select(jobs, service, route, body):
    service.configure()
    now = int(time.time())
    with jobs.db:
        jobs.db.execute("CREATE TABLE IF NOT EXISTS offers (id TEXT PRIMARY KEY, expires INTEGER, data TEXT)")
        jobs.db.execute("DELETE FROM offers WHERE expires <= ?", (now,))
    if route == "media/releases/search":
        reply = jobs.search(body)
        with jobs.db:
            jobs.db.executemany("INSERT INTO offers VALUES (?,?,?)", [
                (key, now + 600, json.dumps([spec, name, digest, size]))
                for key, (_, spec, name, _, digest, size) in jobs.results.items()])
        return reply
    key = body["releaseId"]
    row = jobs.db.execute("SELECT data FROM offers WHERE id=?", (key,)).fetchone()
    if not row:
        raise Failure("Lejárt a találat. Keress újra.")
    spec, name, digest, size = json.loads(row[0])
    # Never persist tracker links or accept one from the desktop.
    matches = [r for r in service.search(spec) if r.get("title") == name and
               r.get("size") == size and str(r.get("infoHash") or "").lower() == digest]
    if len(matches) != 1:
        raise Failure("Megváltozott a találat. Keress újra.")
    jobs.results[key] = (time.monotonic()+60, spec, name, matches[0]["downloadUrl"], digest, size)
    return jobs.add(body)
