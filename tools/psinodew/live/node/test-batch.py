"""Ordered native reads without real network, keys or chain state."""
from pathlib import Path
import struct
import sys
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


def frame(data):
    return struct.pack("<I", len(data)) + data


class Batch(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.lanes = []
        self.responses = {}
        case = self

        class Native:
            def __init__(self, _):
                self.path = None
                self.closed = False
                case.lanes.append(self)

            def request(self, method, uri, headers):
                case.assertFalse(self.closed)
                case.assertIsNone(self.path)
                case.assertEqual(method, "GET")
                case.assertTrue(uri.startswith(bridge.ADMIN))
                self.path = uri[len(bridge.ADMIN):]
                case.calls.append(self.path)

            def getresponse(self):
                case.assertIsNotNone(self.path)
                self.status, self.data, self.length = case.responses[self.path]
                self.path = None
                return self

            def read(self, size):
                return self.data[:size]

            def close(self):
                self.closed = True

        mock = patch.object(bridge, "Local", Native)
        mock.start()
        self.addCleanup(mock.stop)

    def tearDown(self):
        self.assertTrue(all(conn.closed for conn in self.lanes))

    def test_ordered_odd_batch(self):
        for i in range(7, 12):
            self.responses[f"state-delta/{i}"] = 200, bytes([i]), 1
        result = bridge.batch(None, "delta", 7, 5)
        self.assertEqual(result, b"".join(frame(bytes([i])) for i in range(7, 12)))
        self.assertEqual(self.calls, list(self.responses))
        self.assertEqual(len(self.lanes), 2)

    def test_single_block(self):
        self.responses["state-delta/4/signed-block"] = 200, b"one", 3
        self.assertEqual(bridge.batch(None, "blocks", 4, 1), frame(b"one"))
        self.assertEqual(len(self.lanes), 1)

    def test_short_response(self):
        part = bytes((8 << 20) - 4)
        self.responses["state-delta/2"] = 200, part, len(part)
        self.responses["state-delta/3"] = 404, None, None
        self.assertEqual(bridge.batch(None, "delta", 2, 256), frame(part))
        self.assertEqual(self.calls, ["state-delta/2", "state-delta/3"])

    def test_real_gap(self):
        self.responses["state-delta/4"] = 200, b"x", 1
        self.responses["state-delta/5"] = 404, None, None
        with self.assertRaises(bridge.DeltaUnavailable):
            bridge.batch(None, "delta", 4, 9)
        self.assertEqual(len(self.calls), 3)

    @patch.object(bridge, "LIMIT", 16)
    def test_no_partial_frame(self):
        self.responses["state-delta/5"] = 200, b"aaaa", 4
        self.responses["state-delta/6"] = 200, b"bbbbb", 5
        self.assertEqual(bridge.batch(None, "delta", 5, 2), frame(b"aaaa"))

    def test_missing_block_is_not_delta_gap(self):
        self.responses["state-delta/5/signed-block"] = 404, None, None
        with self.assertRaises(ValueError):
            bridge.batch(None, "blocks", 5, 2)

    def test_invalid_lengths(self):
        for size in (0, 3, bridge.LIMIT - 3):
            self.responses["state-delta/5"] = 200, b"aa", size
            with self.assertRaises(ValueError):
                bridge.batch(None, "delta", 5, 2)


if __name__=="__main__":
    unittest.main(verbosity=2)
