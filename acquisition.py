"""Narrow Seerr integration for the paired Jellyfin owner's desktop."""
import json
import re
import sqlite3
from pathlib import Path

from adapters import Failure, call, opener

BASE = "http://127.0.0.1:5055/api/v1/"
HOME = Path(__file__).parent


def seerr(path, body=None):
    try:
        key = (Path.home() / ".config/home-control/seerr-api-key").read_text().strip()
    except OSError:
        raise Failure("A Jetsonon még nincs beállítva a Seerr-kapcsolat.") from None
    headers = {"X-Api-Key": key, "Content-Type": "application/json"}
    return call(opener(), BASE + path, "Seerr", headers,
                None if body is None else json.dumps(body).encode())


def manual_active(service, media_id, season):
    path = HOME / "selections.sqlite3"
    if not path.exists():
        return False
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    try:
        matches = set()
        for digest, raw in db.execute("SELECT hash, spec FROM jobs"):
            spec = json.loads(raw)
            if (spec.get("id") == media_id and spec.get("season") == season
                    and spec.get("episode") is None):
                matches.add(digest)
    finally:
        db.close()
    return bool(matches) and any(t["hash"].lower() in matches
                                 for t in service.q("torrents/info"))


def state(detail, season):
    info = detail.get("mediaInfo") or {}
    status = info.get("status")
    if season is not None:
        if not any(s.get("seasonNumber") == season for s in detail.get("seasons", [])):
            raise Failure("Ez az évad nem szerepel a Seerr adatlapján.")
        status = next((s.get("status") for s in info.get("seasons", [])
                       if s.get("seasonNumber") == season), None)
    if status == 5:
        return "available"
    for r in info.get("requests") or []:
        if r.get("is4k") or r.get("status") not in (1, 2):
            continue
        if season is None or any(s.get("seasonNumber") == season for s in r.get("seasons") or []):
            return "pending" if r["status"] == 1 else "requested"
    return {2: "pending", 3: "requested", 4: "partial"}.get(status, "new")


def process(data, submit, service, api=seerr, active=manual_active):
    media_id, season = data.get("id"), data.get("season")
    match = re.fullmatch(r"(movie|tv):([1-9][0-9]{0,9})", str(media_id))
    if not match or data.get("episode") is not None:
        raise Failure("Filmet vagy teljes évadot válassz.")
    kind, number = match.groups()
    if (kind == "tv" and (type(season) is not int or not 1 <= season <= 9999)
            or kind == "movie" and season is not None):
        raise Failure("Érvénytelen évad.")
    user = api("auth/me")
    owner = str(data.get("owner", "")).lower()
    if not re.fullmatch("[a-f0-9]{32}", owner) or owner != str(user.get("jellyfinUserId")).replace("-", "").lower():
        raise Failure("Az automatikus beszerzéshez válts a Seerrhez kapcsolt Jellyfin-profilra.")
    detail = api(kind + "/" + number)
    if str(detail.get("id")) != number:
        raise Failure("Nem egyezik a Seerr-adatlap azonosítója.")
    status = state(detail, season)
    if status in ("new", "partial") and active(service, media_id, season):
        status = "manual"
    if not submit or status != "new":
        return {"ok": True, "acquisition": status}
    if data.get("confirmed") is not True:
        raise Failure("A beszerzéshez megerősítés kell.")
    body = {"mediaType": kind, "mediaId": int(number), "is4k": False}
    if kind == "tv":
        body["seasons"] = [season]
    try:
        result = api("request", body)
    except Failure:
        raise Failure("Nincs visszaigazolás. Ellenőrizd az igény állapotát újraküldés előtt.") from None
    if not result.get("id") or result.get("status") not in (1, 2):
        raise Failure("A Seerr nem igazolta az igényt. Frissítsd az állapotot.")
    return {"ok": True, "acquisition": "pending" if result["status"] == 1 else "requested"}


def handle(payload, submit, service):
    import fcntl
    with (HOME / ".acquisition.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return process(json.loads(payload), submit, service)
