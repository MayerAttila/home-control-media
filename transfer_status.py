"""Read-only Jetson transfer observations, plus explicit single-selection retry."""
import json
import os
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen

from adapters import Failure
from jobs import volume
from publish_media import BASE, VIDEO, plan, publish, safe

LIBRARY = Path("/opt/home-control/jellyfin/config/data/data/jellyfin.db")
PREFIX = "/data/downloads/home-control/"
COMPLETE = {"uploading", "stalledUP", "forcedUP", "pausedUP", "stoppedUP", "queuedUP"}


def trackers(rows):
    result = []
    for row in rows:
        try:
            url = urlsplit(row["url"])
            if url.scheme not in ("http", "https", "udp") or not url.hostname:
                continue
            result.append(dict(host=url.hostname, status=row["status"],
                               dns="host not found" in row.get("msg", "").lower()))
        except (ValueError, KeyError):
            continue
    return result


def library(root, include_external):
    with urlopen("http://127.0.0.1:8096/health", timeout=2) as health:
        if health.status != 200:
            raise OSError("Jellyfin offline")
    # Open a short read-only snapshot. Never send paths or profile data to the client.
    db = sqlite3.connect(LIBRARY.as_uri() + "?mode=ro", uri=True, timeout=1)
    try:
        rows = db.execute("""SELECT Path,Id,ParentIndexNumber,IndexNumber FROM BaseItems
            WHERE (Path LIKE '/data/series/%' OR Path LIKE '/data/movies/%')
            AND IsVirtualItem=0 AND RunTimeTicks>0""").fetchall()
    finally:
        db.close()
    result = {}
    for path, uid, season, episode in rows:
        local = root / path.removeprefix("/data/")
        if local.suffix.lower() not in VIDEO:
            continue
        entry = dict(id=uid.replace("-", "").lower(), season=season, episode=episode)
        result[local] = entry
        if not include_external:
            continue
        try:
            stat = safe(root, local).stat()
            result[stat.st_dev, stat.st_ino] = entry
        except (OSError, ValueError):
            continue
    return result


def inspect(row, files, root, index, job, published):
    save = root / row["save_path"].removeprefix("/data/")
    if job:
        spec, target = job
        links = plan(root, spec, target, save, files)
        videos = [dst for dst in links if dst.suffix.lower() in VIDEO]
        if not all(dst.exists() for dst in links):
            return dict(stage="missing" if published else "processing", total=len(videos),
                        retry=True, linked=sum(dst.exists() for dst in videos))
    else:
        videos = []
        for f in files:
            if not f["priority"] or Path(f["name"]).suffix.lower() not in VIDEO:
                continue
            src = safe(root, save / f["name"])
            if not src.is_relative_to(save) or not src.is_file():
                return dict(stage="unknown")
            videos.append(src)
        if not videos:
            return dict(stage="unmanaged")
    if index is None:
        return dict(stage="offline")
    found = []
    for path in videos:
        stat = path.stat()
        item = index.get(path) or index.get((stat.st_dev, stat.st_ino))
        if item:
            found.append(item)
    found.sort(key=lambda i: (i["season"] or 0, i["episode"] or 0))
    return dict(stage="ready" if len(found) == len(videos) else "scanning",
                total=len(videos), playable=found)


def selected(db, row):
    record = db.execute("SELECT spec,target FROM jobs WHERE hash=?", (row["hash"],)).fetchone()
    if record and row["save_path"].rstrip("/") == PREFIX + record[1]:
        return json.loads(record[0]), record[1]


def history():
    with closing(sqlite3.connect((BASE / "published.sqlite3").as_uri() + "?mode=ro", uri=True)) as db:
        return set(db.execute("SELECT hash,added FROM published"))


def enrich(jobs, reply):
    root = Path(os.environ["MEDIA_MOUNT"]) / "home-control"
    mounted = volume() is not None
    try:
        done = history()
    except sqlite3.Error:
        done = set()
    index = None
    if mounted and any(r["progress"] == 1 for r in reply["items"]):
        try:
            index = library(root, any(r["progress"] == 1 and not r["save_path"].startswith(PREFIX)
                                      for r in reply["items"]))
        except (OSError, sqlite3.Error):
            pass
    for row in reply["items"]:
        digest = row["hash"]
        try:
            row["trackers"] = trackers(jobs.s.q("torrents/trackers?hash=" + digest))
        except Failure:
            row["trackers"] = None
        if not row["save_path"].startswith(("/data/series", "/data/movies", "/data/downloads/")):
            continue
        flow = row["flow"] = dict(stage="downloading")
        if row["state"] in ("missingFiles", "error"):
            flow.update(stage="error")
        elif row["progress"] == 1 and row["state"] in COMPLETE:
            if not mounted:
                flow.update(stage="disk")
                continue
            job = selected(jobs.db, row)
            try:
                files = jobs.s.q("torrents/files?hash=" + digest)
                flow.update(inspect(row, files, root, index, job, (digest, row["added_on"]) in done))
            except FileExistsError:
                flow.update(stage="conflict", retry=bool(job))
            except (ValueError, KeyError):
                flow.update(stage="invalid", retry=bool(job))
            except (OSError, Failure):
                flow.update(stage="unknown", retry=bool(job))
    return reply


def retry(jobs, body):
    digest = body.get("id", "")
    if body.get("action") != "refresh" or not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", digest):
        raise ValueError()
    row = jobs.find(digest)
    if not row or row["amount_left"] or row["progress"] != 1 or row["state"] not in COMPLETE or volume() is None:
        raise Failure("A letöltés még nem dolgozható fel.")
    job = selected(jobs.db, row)
    if not job:
        raise Failure("Ez a kiadás nem a Home Control feldolgozójához tartozik.")
    root = Path(os.environ["MEDIA_MOUNT"]) / "home-control"
    files = jobs.s.q("torrents/files?hash=" + digest)
    try:
        publish(plan(root, *job, root / row["save_path"].removeprefix("/data/"), files))
        with closing(sqlite3.connect(BASE / "published.sqlite3")) as db, db:
            db.execute("INSERT OR REPLACE INTO published VALUES (?,?)", (digest, row["added_on"]))
    except FileExistsError:
        raise Failure("A célban másik fájl van. Nem írtam felül.")
    except (ValueError, OSError, sqlite3.Error, KeyError):
        raise Failure("A kiadás nem rendezhető. Ellenőrizd a fájlokat és az epizódszámokat.")
    return {"ok": True}

