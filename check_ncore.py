"""Run python check_ncore.py with Prowlarr on localhost:9696. Search only."""
from getpass import getpass
from adapters import Failure, Services, call, opener


class SearchOnly(Services):
    def __init__(self, key):
        self.pro_key = key
        self.ncore_categories = {}  # The connectivity probe only counts results.

    def api(self, route):
        return call(opener(), self.pro + "/api/v1/" + route, "Prowlarr",
                    {"X-Api-Key": self.pro_key})

    def check(self):
        print("Prowlarr", self.api("system/status")["version"])
        ids = [row["id"] for row in self.api("indexer") if row.get("enable")
               and str(row.get("definitionName") or row.get("name")).lower() == "ncore"]
        if len(ids) != 1:
            raise Failure("Pontosan egy engedélyezett nCore indexelő szükséges.")
        self.indexer = ids[0]
        rows = self.search(dict(title="Big Buck Bunny", year="2008", id="movie:10378"))
        if any(row.get("indexerId") == self.indexer for row in self.api("indexerstatus")
               if row.get("disabledTill")):
            raise Failure("Az indexelő átmenetileg letiltva. Ellenőrizd a Prowlarr állapotát.")
        return len(rows)


if __name__ == "__main__":
    try:
        key = getpass("Helyi Prowlarr API-kulcs (Settings > General): ").strip()
        if not key or not key.isascii():
            raise Failure("Hiányzó vagy hibás kulcs.")
        count = SearchOnly(key).check()
        print("Big Buck Bunny (2008) · átadható találatok száma", count)
        if not count:
            raise SystemExit("Üres eredmény. A fiók jogosultsága ebből nem állapítható meg.")
    except Failure as exc:
        raise SystemExit(str(exc)) from None
