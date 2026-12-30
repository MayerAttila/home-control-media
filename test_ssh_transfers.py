import unittest
from unittest.mock import Mock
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

    def test_invalid_routes(self):
        for route in ["media/uploads/../", "media/transfers", "admin", "media/downloads"]:
            with self.assertRaises(ValueError):
                dispatch(Mock(), route, b"extra")
