import hmac
import json
import re
import sys
import os
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from adapters import Failure, Services
from jobs import Jobs


class Handler(BaseHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if isinstance(code, int) and (code >= 400 or os.getenv("HC_LOG_REQUESTS") == "1"):
            value = getattr(self, "headers", {}).get("X-Request-ID", "")
            print(json.dumps(dict(service="media", status=code,
                                  request_id=value if re.fullmatch("[a-f0-9]{24}", value) else None)),
                  file=sys.stderr, flush=True)

    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def log_message(self, *args):
        pass

    def reply(self, status, result):
        payload = json.dumps(result, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type","application/json")
        self.send_header("Cache-Control","no-store")
        self.send_header("Content-Length",str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def paired_request(self):
        from paired import execute
        route = self.path.removeprefix("/")
        if self.command == "GET" and route in ("media/targets", "media/transfers", "media/downloads"):
            return execute(route, b"")
        if self.command != "POST":
            raise ValueError()
        if route in ("media/uploads/series", "media/uploads/movies"):
            content, limit = "application/octet-stream", 10485760
        elif route in ("media/releases/search", "media/downloads", "media/control",
                       "media/transfers/control", "media/acquisition/status", "media/acquisition/request"):
            content, limit = "application/json", 4096
        else:
            raise ValueError()
        size = int(self.headers.get("Content-Length", "0"))
        if self.headers.get_content_type() != content or not 0 < size <= limit:
            raise ValueError()
        payload = self.rfile.read(size)
        if len(payload) != size:
            raise ValueError()
        return execute(route, payload)

    def dispatch(self):
        if self.headers.get("Origin") or not hmac.compare_digest(
                self.headers.get("Authorization", "").encode(), self.server.auth):
            return self.reply(401, {"error":"A Home Control hitelesítése sikertelen."})
        if self.server.targets_only and (self.command, self.path) != ("GET", "/media/targets"):
            return self.reply(403, {"error":"Csak a célmappák kérdezhetők le."})
        try:
            if self.server.paired:
                return self.reply(200, self.paired_request())
            jobs = self.server.jobs
            run = self.server.run
            if self.command == "GET":
                if self.path == "/media/transfers":
                    return self.reply(200, run(jobs.transfers))
                if self.path == "/media/targets":
                    return self.reply(200, {"targets":jobs.targets()})
                if self.path == "/media/downloads":
                    return self.reply(200, run(jobs.listing))
            elif self.headers.get_content_type() == "application/octet-stream":
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 10485760 or self.path not in ("/media/uploads/movies", "/media/uploads/series"):
                    raise ValueError()
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError()
                return self.reply(200, run(jobs.upload, self.path.split("/")[-1], raw))
            elif self.headers.get_content_type() == "application/json":
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    raise ValueError()
                body = json.loads(self.rfile.read(length))
                if not isinstance(body,dict):
                    raise ValueError()
                if self.path == "/media/releases/search":
                    return self.reply(200, self.server.search(body))
                if self.path == "/media/downloads":
                    return self.reply(200, run(jobs.add, body))
                if self.path == "/media/transfers/control":
                    return self.reply(200, run(jobs.transfer_control, body))
                if self.path == "/media/control":
                    return self.reply(200, run(jobs.control, body))
            self.reply(404, {"error":"Ismeretlen művelet."})
        except Failure as e:
            self.reply(409, {"error":str(e)})
        except (TypeError, KeyError, ValueError):
            self.reply(400, {"error":"Érvénytelen adatok."})
        except Exception:
            self.reply(503, {"error":"A szolgáltatás átmenetileg nem elérhető."})

    do_GET = do_POST = dispatch


class Server(ThreadingHTTPServer):
    # All SQLite and mutable job state stays on one worker. Disk probes need neither.
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.worker = ThreadPoolExecutor(max_workers=1)
        self.searcher = ThreadPoolExecutor(max_workers=1)
        self.catalog = None
        self.targets_only = False
        self.paired = False

    def configure(self, path, factory=Services, **kwargs):
        self.jobs = self.run(Jobs, path, factory(), **kwargs)
        self.catalog = self.searcher.submit(Jobs, ":memory:", factory(), **kwargs).result()

    def run(self, fn, *args, **kwargs):
        return self.worker.submit(fn, *args, **kwargs).result()

    def search(self, body):
        def lookup():
            result = self.catalog.search(body)
            return result, {r["id"]: self.catalog.results[r["id"]] for r in result["releases"]}

        result, offers = self.searcher.submit(lookup).result()
        self.run(self.jobs.remember, offers)
        return result

    def server_close(self):
        super().server_close()
        if hasattr(self, "worker"):
            if self.catalog is not None:
                self.searcher.submit(self.catalog.db.close).result()
                self.run(self.jobs.db.close)
                self.catalog = None
            self.searcher.shutdown()
            self.worker.shutdown()

    def handle_error(self, *args):
        pass


def main():
    os.umask(0o077)
    token = os.environ["HC_MEDIA_TOKEN"]
    if len(token)<32:
        raise SystemExit("Legalább 32 karakteres API-kulcs szükséges.")
    with Server(("127.0.0.1",8787),Handler) as server:
        server.auth = ("Bearer "+token).encode()
        if os.getenv("HC_ACCESS") == "paired-media":
            from pathlib import Path
            if not Path(__file__).with_name("selections.sqlite3").is_file():
                raise SystemExit("Hiányzik a párosított feladat-adatbázis.")
            server.paired = True
            server.serve_forever()
            return
        if os.getenv("HC_ACCESS") == "monitor-targets":
            server.targets_only = True
            server.jobs = Jobs(":memory:", None)
            try:
                server.serve_forever()
            finally:
                server.jobs.db.close()
            return
        server.configure("jobs.sqlite3")
        server.timeout = 1
        update = None
        check = 0
        while True:
            if update and update.done():
                if update.exception():
                    print("Az állapotfrissítés sikertelen, újrapróbálás később.",flush=True)
                check = time.monotonic()+12
                update = None
            if update is None and time.monotonic() >= check:
                update = server.worker.submit(server.jobs.update)
            server.handle_request()


if __name__ == "__main__":
    main()
