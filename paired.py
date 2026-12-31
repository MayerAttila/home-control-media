import json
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


def listing(jobs):
    from transfer_status import enrich
    items = enrich(jobs, jobs.transfers())["items"]
    jobs.live = {item["hash"].lower():item for item in items}
    rows = jobs.listing()["jobs"]
    for row in rows:
        item = jobs.live.get(row["id"])
        if item:
            row["stage"] = item.get("flow", {}).get("stage", "accepted")
        elif row["stage"] != "pending":
            row.update(stage="removed", state="removed")
    return {"jobs": rows}


def execute(route, payload):
    if len(payload) > 10485760:
        raise ValueError()
    password = (Path.home() / ".config/home-control/qb-password").read_text().strip()
    from ssh_releases import LocalSearch, releases
    db = Path(__file__).with_name("selections.sqlite3")
    stored = route in ("media/transfers", "media/control", "media/downloads")
    jobs = Jobs(db if stored else ":memory:", LocalSearch("admin", password))
    try:
        if route == "media/downloads" and not payload:
            return listing(jobs)
        if route in ("media/acquisition/status", "media/acquisition/request"):
            from acquisition import handle
            return handle(payload, route.endswith("/request"), jobs.s)
        if route in ("media/releases/search", "media/targets", "media/downloads"):
            return releases(jobs.s, route, payload)
        if route == "media/control":
            from transfer_status import retry
            body = json.loads(payload)
            if body.get("action") in ("start", "stop"):
                return jobs.transfer_control(body)
            return retry(jobs, body)
        reply = dispatch(jobs, route, payload)
        if route == "media/transfers":
            from transfer_status import enrich
            return enrich(jobs, reply)
        return reply
    finally:
        jobs.db.close()
        if jobs.s.connected:
            try:
                jobs.s.q("auth/logout", {"logout": "1"})
            except Failure:
                pass
