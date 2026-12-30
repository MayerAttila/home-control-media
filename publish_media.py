"""Publish completed Home Control selections without modifying torrent data."""
import json
import os
import re
import sqlite3
import sys
from pathlib import Path

from jobs import volume
from ssh_releases import LocalSearch

BASE = Path(__file__).resolve().parent
VIDEO = {".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".mov", ".mpg", ".m2ts"}
SUB = {".srt", ".ass", ".ssa", ".vtt", ".idx", ".sub", ".sup"}


def safe(root, path):
    if not path.is_relative_to(root) or path.resolve() != path or path.is_symlink():
        raise ValueError("unsafe path")
    return path


def plan(root, spec, target, save, files):
    title = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", spec["title"]).strip(" .")
    if not title or target not in ("series", "movies"):
        raise ValueError("invalid title or target")
    videos, subs, links = [], [], {}
    for item in files:
        name = Path(item["name"])
        if name.is_absolute() or ".." in name.parts:
            raise ValueError("invalid torrent path")
        if not item["priority"] or re.search(r"(?i)(^|[ ./_-])sample([ ./_-]|$)", str(name)):
            continue
        ext = name.suffix.lower()
        if ext not in VIDEO | SUB:
            continue
        src = safe(root, save / name)
        if item["progress"] != 1 or not src.is_file() or src.stat().st_size != item["size"]:
            raise ValueError("incomplete file")
        (videos if ext in VIDEO else subs).append(src)
    if not videos or (target == "movies" and len(videos) != 1):
        raise ValueError("ambiguous video set")

    def add(src, dst):
        safe(root, dst)
        if dst in links or (dst.exists() and not dst.samefile(src)):
            raise FileExistsError("destination conflict")
        links[dst] = src

    for src in videos:
        if target == "series":
            match = re.search(r"(?i)(?<![a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})(?!\d)", src.stem)
            if not match:
                raise ValueError("missing episode number")
            season, ep = map(int, match.groups())
            if any(spec.get(k) is not None and int(spec[k]) != n for k, n in
                   (("season", season), ("episode", ep))):
                raise ValueError("episode mismatch")
            directory = root / target / title / f"Season {season:02}"
            stem = f"{title} S{season:02}E{ep:02}"
        else:
            year = str(spec.get("year", ""))
            stem = f"{title} ({year})" if re.fullmatch(r"\d{4}", year) else title
            directory = root / target / stem
        add(src, directory / (stem + src.suffix))
        for sub in subs:
            if sub.parent == src.parent and sub.name.startswith(src.stem + "."):
                add(sub, directory / (stem + sub.name[len(src.stem):]))
    return links


def publish(links):
    for dst, src in links.items():
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(src, dst, follow_symlinks=False)
        except FileExistsError:
            if not dst.samefile(src):
                raise


def main():
    os.umask(0o027)
    for line in Path("/etc/home-control-media.env").read_text().splitlines():
        key, _, value = line.partition("=")
        if key in ("MEDIA_MOUNT", "MEDIA_UUID"):
            os.environ[key] = value
    if volume() is None:
        raise RuntimeError("media volume unavailable")
    root = Path(os.environ["MEDIA_MOUNT"]) / "home-control"
    db = sqlite3.connect((BASE / "selections.sqlite3").as_uri() + "?mode=ro", uri=True)
    jobs = {h: (json.loads(s), t) for h, s, t in db.execute("SELECT hash,spec,target FROM jobs")}
    q = LocalSearch("admin", (Path.home()/".config/home-control/qb-password").read_text().strip()).q
    history = sqlite3.connect(BASE / "published.sqlite3")
    history.execute("CREATE TABLE IF NOT EXISTS published (hash TEXT PRIMARY KEY, added INTEGER)")
    done = set(history.execute("SELECT hash,added FROM published"))
    failed = False
    for row in q("torrents/info"):
        digest = row["hash"].lower()
        if (digest, row["added_on"]) in done or digest not in jobs or row["progress"] != 1 or row["amount_left"] != 0:
            continue
        if row["state"] not in ("uploading", "stalledUP", "forcedUP", "pausedUP", "stoppedUP", "queuedUP"):
            continue
        spec, target = jobs[digest]
        seed = "/data/downloads/home-control/" + target
        if row["save_path"].rstrip("/") != seed:
            continue
        try:
            files = q("torrents/files?hash=" + digest)
            publish(plan(root, spec, target, root / seed.removeprefix("/data/"), files))
            with history:
                history.execute("INSERT OR REPLACE INTO published VALUES (?,?)", (digest, row["added_on"]))
        except (OSError, ValueError, KeyError) as err:
            print("Import failed", spec.get("id"), type(err).__name__, file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())

