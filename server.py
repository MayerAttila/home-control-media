import hmac
import json
import re
import sys
import os
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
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

    def dispatch(self):
        if self.headers.get("Origin") or not hmac.compare_digest(
                self.headers.get("Authorization", "").encode(), self.server.auth):
            return self.reply(401, {"error":"A Home Control hitelesítése sikertelen."})
        jobs = self.server.jobs
        try:
            if self.command == "GET":
                if self.path == "/media/transfers":
                    return self.reply(200, jobs.transfers())
                if self.path == "/media/targets":
                    return self.reply(200, {"targets":jobs.targets()})
                if self.path == "/media/downloads":
                    return self.reply(200, jobs.listing())
            elif self.headers.get_content_type() == "application/octet-stream":
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 10485760 or self.path not in ("/media/uploads/movies", "/media/uploads/series"):
                    raise ValueError()
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError()
                return self.reply(200, jobs.upload(self.path.split("/")[-1], raw))
            elif self.headers.get_content_type() == "application/json":
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    raise ValueError()
                body = json.loads(self.rfile.read(length))
                if not isinstance(body,dict):
                    raise ValueError()
                if self.path == "/media/releases/search":
                    return self.reply(200, jobs.search(body))
                if self.path == "/media/downloads":
                    return self.reply(200, jobs.add(body))
                if self.path == "/media/transfers/control":
                    return self.reply(200, jobs.transfer_control(body))
                if self.path == "/media/control":
                    return self.reply(200, jobs.control(body))
            self.reply(404, {"error":"Ismeretlen művelet."})
        except Failure as e:
            self.reply(409, {"error":str(e)})
        except (TypeError, KeyError, ValueError):
            self.reply(400, {"error":"Érvénytelen adatok."})
        except Exception:
            self.reply(503, {"error":"A szolgáltatás átmenetileg nem elérhető."})

    do_GET = do_POST = dispatch


class Server(HTTPServer):
    def handle_error(self, *args):
        pass


def main():
    os.umask(0o077)
    token = os.environ["HC_MEDIA_TOKEN"]
    if len(token)<32:
        raise SystemExit("Legalább 32 karakteres API-kulcs szükséges.")
    with Server(("127.0.0.1",8787),Handler) as server:
        server.auth = ("Bearer "+token).encode()
        server.jobs = Jobs("jobs.sqlite3", Services())
        server.timeout = 1
        check = 0
        while True:
            if time.monotonic() >= check:
                try:
                    server.jobs.update()
                except Exception:
                    print("Az állapotfrissítés sikertelen, újrapróbálás később.",flush=True)
                check = time.monotonic()+12
            server.handle_request()


if __name__ == "__main__":
    main()
