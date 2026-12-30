"""Standalone desktop transport. One validated transfer request per SSH session."""
import json
import os
import sys
from pathlib import Path

from adapters import Failure
from jobs import Jobs


def dispatch(jobs, route, payload):
    if route == "media/transfers" and not payload:
        return jobs.transfers()
    if route == "media/transfers/control":
        return jobs.transfer_control(json.loads(payload))
    if route in ("media/uploads/series", "media/uploads/movies"):
        return jobs.upload(route.split("/")[-1], payload)
    raise ValueError()


def main():
    for line in Path("/etc/home-control-media.env").read_text().splitlines():
        key, _, value = line.partition("=")
        if key in ("MEDIA_MOUNT", "MEDIA_UUID"):
            os.environ[key] = value
    password = (Path.home() / ".config/home-control/qb-password").read_text().strip()
    from ssh_releases import LocalSearch, releases
    os.umask(0o077)
    route = sys.stdin.buffer.readline(64).decode().strip()
    db = Path(__file__).with_name("selections.sqlite3")
    jobs = Jobs(db if route in ("media/transfers", "media/control") else ":memory:", LocalSearch("admin", password))
    payload = sys.stdin.buffer.read(10485761)
    if len(payload) > 10485760:
        raise ValueError()
    try:
        if route in ("media/acquisition/status", "media/acquisition/request"):
            from acquisition import handle
            return handle(payload, route.endswith("/request"), jobs.s)
        if route in ("media/releases/search", "media/targets", "media/downloads"):
            return releases(jobs.s, route, payload)
        if route == "media/control":
            from transfer_status import retry
            return retry(jobs, json.loads(payload))
        reply = dispatch(jobs, route, payload)
        if route == "media/transfers":
            from transfer_status import enrich
            return enrich(jobs, reply)
        return reply
    finally:
        if jobs.s.connected:
            try:
                jobs.s.q("auth/logout", {"logout": "1"})
            except Failure:
                pass


if __name__ == "__main__":
    try:
        print(json.dumps(main()))
    except Failure as exc:
        print(json.dumps({"error": str(exc)}))
    except (KeyError, ValueError, TypeError):
        print(json.dumps({"error": "Hibás letöltési kérés."}))
