import unittest
from unittest.mock import Mock, patch
from ssh_transfers import dispatch


class Transfers(unittest.TestCase):
    def test_allowed_routes(self):
        jobs = Mock()
        dispatch(jobs, "media/uploads/series", b"raw")
        jobs.upload.assert_called_once_with("series", b"raw")
        dispatch(jobs, "media/transfers", b"")
        jobs.transfers.assert_called_once_with()
        dispatch(jobs, "media/transfers/control", b'{"action":"stop"}')
        jobs.transfer_control.assert_called_once_with({"action": "stop"})

    def test_jobs_use_the_same_enriched_transfer(self):
        from paired import listing
        jobs = Mock()
        jobs.transfers.return_value = {"items":[{"hash":"ab","flow":{"stage":"scanning"}}]}
        jobs.listing.return_value = {"jobs":[{"id":"ab","stage":"ready"},{"id":"cd","stage":"pending"}]}
        with patch("transfer_status.enrich", side_effect=lambda _,reply:reply):
            items = listing(jobs)["jobs"]
        self.assertEqual([j["stage"] for j in items],["scanning","pending"])
        jobs.submit.assert_not_called()

    def test_invalid_routes(self):
        for route in ["media/uploads/../", "media/transfers", "admin", "media/downloads"]:
            with self.assertRaises(ValueError):
                dispatch(Mock(), route, b"extra")
