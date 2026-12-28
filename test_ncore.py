import unittest
from unittest.mock import patch
from adapters import Failure
from check_ncore import SearchOnly


class ProbeTest(unittest.TestCase):
    def run_probe(self, indexers, rows, status=None):
        replies = [{"version":"test"}, indexers, rows, status or []]
        with patch("adapters.call", side_effect=replies) as api, patch("check_ncore.call", new=api):
            count = SearchOnly("fake").check()
            url = api.call_args_list[2].args[1]
            self.assertIn("indexerIds=7", url)
            self.assertIn("Big+Buck+Bunny+2008", url)
            self.assertEqual(api.call_count, 4)
            return count

    source = [{"enable":True, "definitionName":"nCore", "id":7}]

    def test_scoped_search(self):
        rows = [dict(indexerId=i, protocol="torrent", downloadUrl="local") for i in [3,7]]
        self.assertEqual(self.run_probe(self.source, rows), 1)
        self.assertEqual(self.run_probe(self.source, []), 0)

    def test_unavailable(self):
        with self.assertRaises(Failure):
            self.run_probe([], [])
        with self.assertRaises(Failure):
            self.run_probe(self.source, [], [dict(indexerId=7, disabledTill="later")])
