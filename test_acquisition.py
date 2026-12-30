import unittest
from unittest.mock import Mock
from acquisition import process, state
from adapters import Failure


class AcquisitionTest(unittest.TestCase):
    def setUp(self):
        self.item = dict(id="tv:42", season=3, owner="a"*32, confirmed=True)
        self.detail = dict(id=42, seasons=[dict(seasonNumber=3)])
        self.api = Mock(side_effect=lambda path, *args: {
            "auth/me": {"jellyfinUserId": "a"*32}, "tv/42": self.detail,
            "movie/42": self.detail, "request": dict(id=12, status=2)}[path])

    def send(self, submit=True, manual=False):
        return process(self.item, submit, None, self.api, lambda *args: manual)["acquisition"]

    def test_preview(self):
        self.assertEqual(self.send(False), "new")
        self.assertEqual(self.api.call_count, 2)

    def test_exact_season(self):
        self.assertEqual(self.send(), "requested")
        self.api.assert_called_with("request", {"mediaType":"tv","mediaId":42,"seasons":[3],"is4k":False})

    def test_movie(self):
        self.item.update(id="movie:42", season=None)
        self.assertEqual(self.send(), "requested")
        self.api.assert_called_with("request", {"mediaType":"movie","mediaId":42,"is4k":False})

    def test_no_duplicates(self):
        self.assertEqual(self.send(manual=True), "manual")
        self.detail["mediaInfo"] = {"seasons":[dict(seasonNumber=3,status=5)]}
        self.assertEqual(self.send(), "available")
        self.detail["mediaInfo"] = {"requests":[dict(status=1,seasons=[dict(seasonNumber=3)])]}
        self.assertEqual(self.send(), "pending")
        self.assertEqual(self.api.call_count, 6)

    def test_reject_invalid(self):
        for bad in [dict(owner="b"*32), dict(season=True), dict(episode=1), dict(confirmed=False),dict(season=9)]:
            with self.assertRaises(Failure):
                process({**self.item,**bad}, True, None, self.api, lambda *a: False)
        self.assertFalse(any(c.args[0]=="request" for c in self.api.call_args_list))
