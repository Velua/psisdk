#!/usr/bin/env python3
"""Exercise the loopback adapter on a private, running psinodew test node."""
import argparse
import hashlib
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import struct
import sys
import threading
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--bridge", type=Path, default=Path(__file__).resolve().parents[1]/"bridge.py")
parser.add_argument("--socket", default="run/sock")
parser.add_argument("--host", default="x-admin.psinodew.localhost")
parser.add_argument("--proof", type=Path, default=Path("run/proof"))
args = parser.parse_args()
sys.path.insert(0, str(args.bridge.resolve(strict=True).parent))
import bridge


class Live(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), bridge.Follower)
        cls.server.root = args.proof  # Contains zero PWA files, only oracle outputs.
        cls.server.node = args
        cls.server.slots = threading.BoundedSemaphore(6)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def byte_get(self, path, method="GET", headers=None):
        c = HTTPConnection("127.0.0.1", self.server.server_port, timeout=20)
        try:
            c.request(method, path, headers=headers or {})
            response = c.getresponse()
            data = response.read()
            if response.status == 200:
                self.assertEqual(response.getheader("Cache-Control"), "no-store")
                self.assertEqual(response.getheader("Cross-Origin-Resource-Policy"), "same-origin")
                self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
                self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
                self.assertEqual(int(response.getheader("Content-Length")), len(data))
            return response.status, data
        finally:
            c.close()

    def test_inspect(self):
        trust = json.loads((args.proof/"trust.json").read_text())
        args.header = 2
        self.assertEqual(bridge.inspect(args), dict(height=2, id=trust["chainId"]))
        args.header = None
        latest = bridge.inspect(args)
        self.assertEqual(len(bytes.fromhex(latest["nativeRoot"])), 32)
        self.assertEqual(len(bytes.fromhex(latest["serviceRoot"])), 32)
        args.header = latest["height"]
        self.assertEqual(bridge.inspect(args)["id"], latest["id"])

    def test_minimal_status(self):
        status, raw = self.byte_get("/sync/status")
        self.assertEqual(status, 200)
        obj = json.loads(raw)
        self.assertEqual(set(obj), {"height"})
        self.assertGreaterEqual(obj["height"], 6)

    def test_binary_framing(self):
        for stream, suffix, last in [
            ("headers", "signed-header", 6), ("blocks", "pssz", 3), ("delta", "delta", 2)
        ]:
            with self.subTest(stream=stream):
                status, raw = self.byte_get(f"/sync/{stream}/2/{last-1}")
                if stream == "delta" and status == 410:
                    # A long-running producer may have compacted the genesis
                    # delta. Confirm that directly and compare a retained tail.
                    with self.assertRaises(bridge.DeltaUnavailable):
                        bridge.get(args, "state-delta/2")
                    first = bridge.height(args) - 3
                    status, raw = self.byte_get(f"/sync/delta/{first}/2")
                    self.assertEqual(status, 200)
                    expected = bytearray()
                    for height in range(first, first + 2):
                        part = bridge.get(args, f"state-delta/{height}")
                        expected.extend(struct.pack("<I", len(part)))
                        expected.extend(part)
                    self.assertEqual(raw, expected)
                    continue
                self.assertEqual(status, 200)
                offset = 0
                for i in range(2, last+1):
                    expected = (args.proof/f"{i:08}.{suffix}").read_bytes()
                    length, = struct.unpack_from("<I", raw, offset)
                    self.assertEqual(length, len(expected))
                    offset += 4
                    self.assertEqual(hashlib.sha256(raw[offset:offset+length]).digest(),
                                     hashlib.sha256(expected).digest())
                    offset += length
                self.assertEqual(offset, len(raw))

    def test_distinguishes_missing_deltas(self):
        with patch.object(bridge, "Local") as local:
            response = local.return_value.getresponse.return_value
            response.status = 404
            self.assertEqual(self.byte_get("/sync/delta/2/1")[0], 410)
            for stream in ("headers", "blocks"):
                self.assertEqual(self.byte_get(f"/sync/{stream}/2/1")[0], 502)
            response.status = 503
            self.assertEqual(self.byte_get("/sync/delta/2/1")[0], 502)

    def test_rejected_without_request_to_node(self):
        with patch.object(bridge, "get", side_effect=AssertionError("unexpected native request")) as native:
            for path, method, headers in [
                ("/native/admin/rs/status", "GET", {}),
                ("/sync/state-checksum", "GET", {}),
                ("/sync/unknown/2/3", "GET", {}),
                ("/sync/status?unrecognized=1", "GET", {}),
                ("/sync/headers/2/0", "GET", {}),
                ("/sync/headers/2/257", "GET", {}),
                ("/sync/blocks/1/1", "GET", {}),
                ("/sync/delta/4294967295/2", "GET", {}),
                ("/sync/status", "HEAD", {}),
                ("/sync/status", "POST", {}),
                ("/sync/status", "GET", {"Host": "other.invalid"}),
                ("/sync/status", "GET", {"Sec-Fetch-Site": "cross-site"}),
                ("/sync/status", "GET", {"Sec-Fetch-Site": "same-site"}),
                ("/trust.json", "GET", {}),
            ]:
                with self.subTest(path=path, method=method, headers=headers):
                    status, _ = self.byte_get(path, method, headers)
                    self.assertGreaterEqual(status, 400)
            native.assert_not_called()


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=2)
