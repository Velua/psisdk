#!/usr/bin/env python3
"""Check the proof and checkpoint transport without a network or node."""
import base64
import hashlib
from contextlib import contextmanager
from http.client import HTTPConnection, IncompleteRead
from http.server import ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
import struct
import sys
import threading
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


def frame(b):
    return struct.pack("<I", len(b)) + b


def websocket(b):
    n = len(b)
    if n < 126:
        return bytes([0x82, n]) + b
    return (struct.pack(">BBH", 0x82, 126, n) if n < 65536
            else struct.pack(">BBQ", 0x82, 127, n)) + b


def descriptor(n=511):
    block = b"directory"
    return websocket(b"\3" + struct.pack("<I", n) + hashlib.sha256(block).digest()
                     + frame(block) + b"private schedule")


def chunk(i=0, j=0, b=b"file"):
    return websocket(struct.pack("<BII", 4, i, j) + b)


def delta(n=511, size=3):
    return websocket(struct.pack("<BI32xQ", 1, n, size) + frame(b"header") + b"own")


class Incremental:
    """Feed the bridge without constructing an entire set or large file."""
    def __init__(self, segments):
        self.pending = bytearray()
        self.segments = iter(segments)
        self.count = 0

    def read(self, n):
        if n > 65536:
            raise AssertionError("Expected a bounded body read")
        while len(self.pending) < n:
            segment = next(self.segments, None)
            if segment is None:
                break
            self.pending.extend(segment)
        part = bytes(self.pending[:n])
        del self.pending[:n]
        self.count += len(part)
        return part


def large_stream():
    yield descriptor()
    for index in range(34):
        yield struct.pack(">BBQ", 0x82,127,9+(1<<20))
        yield struct.pack("<BII",4,0,index)
        for _ in range(16):
            yield bytes([index]) * 65536
    yield chunk(1,0,b"second")
    yield chunk(2,0,b"")
    size = 33 << 20
    yield struct.pack(">BBQ",0x82,127,49+6+size)
    yield struct.pack("<BI32xQI",1,511,size,6) + b"header"
    for _ in range(size//65536):
        yield b"d" * 65536


class Set(unittest.TestCase):
    def test_ordered_multichunk_set(self):
        first = bytes(1 << 20)
        tail = bytes(800)
        raw = descriptor() + chunk(0,0,first) + chunk(0,1,tail) + chunk(1) + delta()
        stream = BytesIO(raw + b"outside set")
        self.assertEqual(bridge.assemble_set(stream,511),
                         frame(b"directory") + frame(b"own") + frame(first+tail) + frame(b"file"))
        self.assertEqual(stream.read(), b"outside set")

    def test_absent(self):
        for data in (descriptor(255), websocket(b"\2this node has no delta set below block 512"),
                     websocket(b"\0\1\0\0\0"), delta(2)):
            with self.assertRaises(bridge.SetUnavailable):
                bridge.assemble_set(BytesIO(data),511)

    def test_corrupt(self):
        for data in (descriptor(513), descriptor().replace(b"directory", b"wrong-dir"),
                     descriptor() + delta(), descriptor() + chunk(1) + delta(),
                     descriptor() + chunk() + chunk(0,1) + delta(),
                     descriptor() + chunk() + chunk(2) + delta(),
                     descriptor() + chunk() + delta(512), descriptor() + chunk() + delta(size=2),
                     descriptor() + chunk() + delta()[:-1], websocket(b"\2other error"),
                     b"\x02\x01x", b"\x82\x81", b"\x82\x7e\x00\x01x"):
            with self.assertRaises(ValueError):
                bridge.assemble_set(BytesIO(data),511)

    def test_bounds(self):
        with self.assertRaises(bridge.TooLarge):
            bridge.frame_start(BytesIO(struct.pack(">BBQ", 0x82,127,bridge.LIMIT+1)), bridge.LIMIT)
        with patch.object(bridge,"LIMIT",128), self.assertRaises(bridge.TooLarge):
            bridge.assemble_set(BytesIO(descriptor()+chunk(0,0,bytes(110))+delta()),511)

    @patch.object(bridge,"Local")
    def test_native_request(self,local):
        c = local.return_value
        reply = c.getresponse.return_value
        reply.status = 101
        reply.__enter__.return_value.fp = BytesIO(descriptor()+chunk()+delta())
        def field(name,default=None):
            nonce = c.request.call_args.kwargs["headers"]["Sec-WebSocket-Key"]
            accept = nonce + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
            return {"Upgrade":"websocket", "Connection":"Upgrade",
                    "Sec-WebSocket-Accept":base64.b64encode(hashlib.sha1(accept.encode()).digest()).decode()}[name]
        reply.getheader.side_effect = field
        result = bridge.delta_set(None,511)
        self.assertEqual(c.request.call_args.args, ("GET", bridge.ADMIN + "state-delta-stream"))
        wire, = c.send.call_args.args
        self.assertEqual(wire[:2],bytes([0x81, 128 + len(wire)-6]))
        request = bytes(b ^ wire[2+i%4] for i,b in enumerate(wire[6:]))
        self.assertEqual(json.loads(request), dict(after=1,set=True,before=512))
        self.assertEqual(result,frame(b"directory")+frame(b"own")+frame(b"file"))
        c.close.assert_called_once()

    @patch.object(bridge,"Local")
    def test_bad_handshake(self,local):
        local.return_value.getresponse.return_value.status = 101
        with self.assertRaises(ValueError):
            bridge.delta_set(None,511)
        local.return_value.send.assert_not_called()
        local.return_value.close.assert_called_once()


class Endpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        class Quiet(bridge.Follower):
            def log_error(self, *args): pass
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
        cls.server.node = None
        cls.server.slots = threading.BoundedSemaphore(1)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    @contextmanager
    def stream(self, source):
        with patch.object(bridge, "set_stream") as mocked:
            mocked.return_value.__enter__.return_value = source
            c = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            try:
                c.request("GET","/sync/stream/511")
                with c.getresponse() as r:
                    self.assertEqual(r.status,200)
                    self.assertEqual(r.getheader("Transfer-Encoding"),"chunked")
                    self.assertIsNone(r.getheader("Content-Length"))
                    self.assertEqual(r.getheader("Cache-Control"),"no-store")
                    self.assertEqual(r.getheader("Cross-Origin-Resource-Policy"),"same-origin")
                    yield r
            finally:
                c.close()

    def test_large_stream(self):
        # Both a 34 MiB merged file and a 33 MiB own delta exceed the old
        # response ceiling. Read them in bounded pieces on both sides.
        with self.stream(Incremental(large_stream())) as r:
            self.assertEqual(r.read(14),frame(b"\3directory"))
            for index in range(34):
                self.assertEqual(r.read(13),struct.pack("<IBII",(1<<20)+9,4,0,index))
                for _ in range(16):
                    self.assertEqual(r.read(65536), bytes([index])*65536)
            for entry,body in ((1,b"second"), (2,b"")):
                self.assertEqual(r.read(13+len(body)),frame(struct.pack("<BII",4,entry,0)+body))
            self.assertEqual(r.read(5),struct.pack("<IB",(33<<20)+1,1))
            for _ in range(33*16):
                self.assertEqual(r.read(65536), b"d"*65536)
            self.assertEqual(r.read(1),b"")

    def test_checkpoint_eof(self):
        raw = descriptor()+chunk()+delta()
        fp = BytesIO(raw+delta(512))
        with self.stream(fp) as r:
            self.assertEqual(r.read(), frame(b"\3directory") + frame(struct.pack("<BII",4,0,0)+b"file")
                                      + frame(b"\1own"))
            self.assertEqual(fp.read(),delta(512))
        for bad in (raw[:-1], descriptor()+chunk()+delta(512), descriptor()+chunk(1),
                    descriptor()+chunk()+websocket(b"\2private error")):
            with self.stream(BytesIO(bad)) as r, self.assertRaises(IncompleteRead):
                r.read()

    def test_early_disconnect(self):
        closed = threading.Event()
        reader = Incremental(large_stream())
        @contextmanager
        def native(node, checkpoint):
            try:
                yield reader
            finally:
                closed.set()
        with patch.object(bridge, "set_stream", native):
            c=HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            try:
                c.request("GET","/sync/stream/511")
                with c.getresponse() as r:
                    self.assertEqual(r.read(14),frame(b"\3directory"))
            finally:
                c.close()
            self.assertTrue(closed.wait(3))
            self.assertLess(reader.count,32<<20)

    def test_stream_limits(self):
        with patch.object(bridge,"set_stream") as stream:
            stream.return_value.__enter__.return_value=BytesIO(descriptor(255))
            self.assertEqual(self.fetch("/sync/stream/511")[0],410)
            stream.return_value.__enter__.return_value=BytesIO(descriptor())
            with patch.object(bridge,"DIRECTORY_LIMIT",8):
                self.assertEqual(self.fetch("/sync/stream/511")[0],413)
        with patch.object(bridge,"OWN_DELTA_LIMIT",2):
            with self.stream(BytesIO(descriptor()+chunk()+delta())) as r, self.assertRaises(IncompleteRead):
                r.read()

    def fetch(self,path,**headers):
        c = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            c.request("GET",path,headers=headers)
            r=c.getresponse()
            if r.status == 200:
                self.assertEqual(r.getheader("Cache-Control"),"no-store")
                self.assertEqual(r.getheader("Cross-Origin-Resource-Policy"),"same-origin")
            return r.status,r.read()
        finally:
            c.close()

    @patch.object(bridge,"Local")
    def test_unrecognized(self,local):
        for path in ("/sync/proof/newest","/sync/proof/01","/sync/set/1",
                     "/sync/set/4294967295","/sync/proof/4294967296",
                     "/sync/stream/4294967295","/sync/stream/1","/sync/stream/02",
                     "/sync/set/2/3","/sync/proof/3?anything"):
            self.assertEqual(self.fetch(path)[0],404)
        for endpoint in ("set","stream","proof"):
            self.assertEqual(self.fetch(f"/sync/{endpoint}/3",**{"Sec-Fetch-Site":"cross-site"})[0],403)
        local.assert_not_called()

    @patch.object(bridge,"Local")
    def test_proof(self,local):
        c=local.return_value
        r=c.getresponse.return_value
        r.status=200
        r.length=5
        r.read.return_value=b"proof"
        self.assertEqual(self.fetch("/sync/proof/512"),(200,b"proof"))
        self.assertEqual(c.request.call_args.args,("GET",bridge.ADMIN+"delta-set-proof/before/512"))
        r.status=404
        self.assertEqual(self.fetch("/sync/proof/512")[0],404)
        r.status=200
        r.length=bridge.LIMIT+1
        self.assertEqual(self.fetch("/sync/proof/512")[0],413)

    @patch.object(bridge,"delta_set",return_value=b"frames")
    def test_set(self,fetch):
        self.assertEqual(self.fetch("/sync/set/511"),(200,b"frames"))
        fetch.assert_called_once_with(None,511)
        for exc,code in [(bridge.TooLarge,413),(bridge.SetUnavailable,410),(ValueError,502)]:
            fetch.side_effect=exc
            self.assertEqual(self.fetch("/sync/set/511")[0],code)


if __name__=="__main__":
    unittest.main(verbosity=2)
