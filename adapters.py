"""Local-only adapters. Never include request URLs or response bodies in errors."""
import hashlib
import http.cookiejar
import json
import os
import re
import secrets
from urllib import request, parse, error


class Failure(Exception):
    pass


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def call(client, url, service, headers=None, body=None, raw=False):
    try:
        req = request.Request(url, data=body, headers=headers or {})
        with client.open(req, timeout=15) as response:
            data = response.read(10_485_761)
            if len(data) > 10_485_760:
                raise Failure("Túl nagy válasz.")
            return data if raw else json.loads(data)
    except error.HTTPError as e:
        reason = {401: "Hibás hitelesítés.", 403: "Hozzáférés megtagadva.",
                  429: "Lekérdezési korlát, próbáld később."}.get(e.code, "HTTP " + str(e.code))
        raise Failure(service + " · " + reason) from None
    except (OSError, ValueError):
        raise Failure(service + " nem válaszol vagy hibás választ küldött.") from None


def opener():
    return request.build_opener(request.ProxyHandler({}), NoRedirect(),
                                request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def torrent_info(data):
    # Hash the original v1 info slice, without re-encoding tracker metadata.
    pos = 0
    count = 0
    info = None

    def read(depth=0):
        nonlocal pos, info, count
        count += 1
        if depth > 24 or count > 150000:
            raise ValueError()
        c = data[pos:pos+1]
        if c in (b'd', b'l'):
            pos += 1
            obj = {} if c == b'd' else []
            while data[pos:pos+1] != b'e':
                if c == b'l':
                    obj.append(read(depth+1))
                else:
                    key = read(depth+1)
                    if not isinstance(key, bytes) or key in obj:
                        raise ValueError()
                    start = pos
                    obj[key] = read(depth+1)
                    if depth == 0 and key == b'info':
                        info = data[start:pos]
            pos += 1
            return obj
        if c == b'i':
            end = data.index(b'e', pos+1, pos+24)
            value = int(data[pos+1:end])
            pos = end+1
            return value
        if not c.isdigit():
            raise ValueError()
        end = data.index(b':', pos, pos+10)
        size = int(data[pos:end])
        pos = end+1+size
        if size < 0 or pos > len(data):
            raise ValueError()
        return data[end+1:pos]

    try:
        meta = read()[b'info']
        if not info or pos != len(data):
            raise ValueError()
        if meta.get(b'meta version') == 2 and b'pieces' not in meta:
            def tree_size(tree):
                if not isinstance(tree, dict) or not tree:
                    raise ValueError()
                if b'' in tree:
                    length = tree[b''][b'length']
                    if len(tree) != 1 or type(length) is not int or length < 0:
                        raise ValueError()
                    return length
                return sum(tree_size(child) for child in tree.values())
            size = tree_size(meta[b'file tree'])
            if not size:
                raise ValueError()
            return hashlib.sha256(info).hexdigest(), size
        if not meta[b'pieces']:
            raise ValueError()
        files = meta.get(b'files', [meta])
        sizes = [f[b'length'] for f in files]
        if any(type(n) is not int or n < 0 for n in sizes) or not sum(sizes):
            raise ValueError()
        return hashlib.sha1(info).hexdigest(), sum(sizes)
    except (KeyError, ValueError, TypeError, IndexError, AttributeError):
        raise Failure("Érvénytelen vagy nem támogatott torrent.") from None


def query(spec):
    title = spec.get("title")
    if not isinstance(title, str) or not 1 <= len(title.strip()) <= 180 or re.search(r'://|[\x00-\x1f]', title):
        raise Failure("Érvénytelen cím.")
    if not re.fullmatch(r'(movie|tv):[1-9]\d{0,9}', str(spec.get("id"))):
        raise Failure("Hiányzó TMDB-azonosító.")
    if spec["id"].startswith("movie:"):
        year = str(spec.get("year", ""))
        if not re.fullmatch(r'\d{4}', year):
            raise Failure("Hiányzó évszám.")
        return title + " " + year
    season, episode = spec.get("season"), spec.get("episode")
    if type(season) != int or not 0 <= season <= 9999 or (episode is not None and
            (type(episode) != int or not 1 <= episode <= 9999)):
        raise Failure("Hibás évad vagy epizód.")
    return title + f" S{season:02d}" + (f"E{episode:02d}" if episode else "")


def kind(spec, title):
    if spec["id"].startswith("movie:"):
        return "film"
    match = re.search(r'(?i)(?:^|[ ._-])S(\d{1,4})(?:[ ._-]?E(\d{1,4}))?(?!\d)', title)
    if not match or int(match[1]) != spec["season"]:
        return None
    episode = int(match[2]) if match[2] else None
    if episode != spec.get("episode"):
        return None
    return "epizód" if episode else "évadcsomag"


class QBittorrent:
    qb = "http://127.0.0.1:8080"

    def __init__(self, username, password):
        self.login = dict(username=username, password=password)
        self.client = opener()
        self.connected = False

    def q(self, route, fields=None, torrent=None):
        headers = {"Origin": self.qb, "Referer": self.qb + "/"}
        if not self.connected:
            result = call(self.client, self.qb + "/api/v2/auth/login", "qBittorrent", headers,
                          parse.urlencode(self.login).encode(), True)
            if result.strip() not in (b"", b"Ok."):
                raise Failure("qBittorrent · Hibás bejelentkezés.")
            self.connected = True
        body = None
        if torrent:
            boundary = secrets.token_hex(18)
            headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
            body = b"".join((f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n').encode()
                            for k, v in fields.items())
            body += (f'--{boundary}\r\nContent-Disposition: form-data; name="torrents"; filename="media.torrent"\r\n'
                     'Content-Type: application/x-bittorrent\r\n\r\n').encode() + torrent + f'\r\n--{boundary}--\r\n'.encode()
        elif fields:
            body = parse.urlencode(fields).encode()
        try:
            return call(self.client, self.qb + "/api/v2/" + route, "qBittorrent", headers, body, body is not None)
        except Failure:
            self.connected = False
            raise


def category_labels(indexer):
    if indexer.get("definitionName") != "ncore":
        return {}
    return {c["id"]: c.get("name") or ""
            for c in indexer.get("capabilities", {}).get("categories", [])}


class Services(QBittorrent):
    pro = "http://127.0.0.1:9696"
    jf = "http://127.0.0.1:8096"

    def __init__(self):
        self.indexer = int(os.environ["INDEXER_ID"])
        self.pro_key = os.environ["PROWLARR_KEY"]
        self.jf_key = os.environ["JELLYFIN_KEY"]
        super().__init__(os.environ["QB_USER"], os.environ["QB_PASSWORD"])

    def search(self, spec):
        if not hasattr(self, "ncore_categories"):
            try:
                indexer = call(opener(), self.pro + "/api/v1/indexer/" + str(self.indexer),
                               "Prowlarr", {"X-Api-Key": self.pro_key})
                self.ncore_categories = category_labels(indexer)
            except Failure:
                pass  # Title-based detection remains available.
        params = dict(query=query(spec), indexerIds=self.indexer, type="search",
                      categories=2000 if spec["id"].startswith("movie:") else 5000)
        rows = call(opener(), self.pro + "/api/v1/search?" + parse.urlencode(params),
                    "Prowlarr", {"X-Api-Key": self.pro_key})
        return [r for r in rows if r.get("indexerId") == self.indexer and
                r.get("downloadUrl") and r.get("protocol") in ("torrent", 2)]

    def fetch(self, link):
        url = parse.urlsplit(link)
        if (url.scheme, url.netloc, url.path) != ("http", "127.0.0.1:9696", f"/{self.indexer}/download"):
            raise Failure("A Prowlarr helyi letöltési hivatkozása szükséges.")
        return call(opener(), link, "Prowlarr", raw=True)

    def jelly(self, route, params=None, post=False):
        return call(opener(), self.jf + route + "?" + parse.urlencode(params or {}),
                    "Jellyfin", {"X-Emby-Token": self.jf_key}, b"" if post else None, post)

    def playable(self, spec, path, selected=None):
        if not path or not path.startswith("/data/"):
            return False
        movie = spec["id"].startswith("movie:")
        pack = not movie and not spec.get("episode")
        if pack and not selected:
            return False
        missing = set(selected or ())
        rows = self.jelly("/Items", dict(recursive="true", includeItemTypes="Movie" if movie else "Series",
                                       anyProviderIdEquals="Tmdb."+spec["id"].split(":")[1],
                                       fields="ProviderIds,Path"))["Items"]
        def inside(row):
            file = row.get("Path", "")
            return file == path or file.startswith(path.rstrip("/")+"/")
        for row in rows:
            if row.get("ProviderIds", {}).get("Tmdb") != spec["id"].split(":")[1]:
                continue
            if movie and inside(row):
                return True
            if not movie:
                eps = self.jelly("/Shows/"+row["Id"]+"/Episodes", dict(season=spec["season"],
                                 fields="Path", isMissing="false"))["Items"]
                for ep in eps:
                    if inside(ep) and ep.get("ParentIndexNumber") == spec["season"] and (
                        not spec.get("episode") or ep.get("IndexNumber") == spec["episode"]):
                        if not pack:
                            return True
                        missing.discard(ep["Path"])
                        if not missing:
                            return True
        return False
