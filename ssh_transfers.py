"""Compatibility entry point for older clients."""
import json
import os
import sys
from pathlib import Path
from adapters import Failure
from paired import dispatch, execute


def main():
    for line in Path("/etc/home-control-media.env").read_text().splitlines():
        key, _, value = line.partition("=")
        if key in ("MEDIA_MOUNT", "MEDIA_UUID"):
            os.environ[key] = value
    os.umask(0o077)
    route = sys.stdin.buffer.readline(64).decode().strip()
    return execute(route, sys.stdin.buffer.read(10485761))


if __name__ == "__main__":
    try:
        print(json.dumps(main()))
    except Failure as exc:
        print(json.dumps({"error": str(exc)}))
    except (KeyError, ValueError, TypeError):
        print(json.dumps({"error": "Hibás letöltési kérés."}))
