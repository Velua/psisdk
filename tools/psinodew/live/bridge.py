#!/usr/bin/env python3
"""Loopback-only adapter from a private psinode socket to the installed web client."""
import argparse
import base64
import hashlib
from http.client import HTTPConnection, HTTPException
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import socket
import struct
import sys
import threading
import time
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pwa.serve import App, TYPES

ADMIN = "/native/admin/rs/"
LIMIT = 32 << 20
MAX_HEIGHT = 0xFFFFFFFF
ROUTE = re.compile(r"/sync/(headers|delta|blocks)/([1-9][0-9]{0,9})/([1-9][0-9]{0,2})")
CHECKPOINT = re.compile(r"/sync/(proof|set)/([1-9][0-9]{0,9})")


class NoProof(Exception):
    pass


class SetUnavailable(Exception):
    pass


class TooLarge(ValueError):
    pass


class DeltaUnavailable(Exception):
    """Older native deltas may have been pruned while blocks remain available."""


class Local(HTTPConnection):
    def __init__(self, node):
        super().__init__(node.host, timeout=12)
        self.path = node.socket

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def read_record(conn, path, limit):
    response = conn.getresponse()
    if response.status == 404 and path.startswith("delta-set-proof/before/"):
        raise NoProof()
    if response.status == 404 and re.fullmatch(r"state-delta/[0-9]+", path):
        raise DeltaUnavailable()
    if response.status != 200:
        raise ValueError("Unavailable native record")
    size = response.length
    if size is not None and size > limit:
        raise TooLarge()
    if size is not None and size <= 0:
        raise ValueError("Invalid native record size")
    data = response.read(limit + 1)
    if len(data) > limit:
        raise TooLarge()
    if not data or (size is not None and len(data) != size):
        raise ValueError("Invalid native record size")
    return data


def get(node, path, limit=LIMIT):
    conn = Local(node)
    try:
        conn.request("GET", ADMIN + path, headers={"Connection":"close","Accept-Encoding":"identity"})
        return read_record(conn, path, limit)
    finally:
        conn.close()


def height(node):
    n = json.loads(get(node,"status",1<<20))["head"]["blockNum"]
    if type(n) is not int or not 2 <= n <= MAX_HEIGHT:
        raise ValueError("Invalid height")
    return n


def inspect(node):
    if node.header:
        n = node.header
        if not 2 <= n <= MAX_HEIGHT:
            raise ValueError("Invalid height")
        data = get(node, f"state-delta/{n-1}/next-header")
        digest = n.to_bytes(4, "big") + hashlib.sha256(data).digest()[4:]
        return dict(height=n, id=digest.hex())
    row = json.loads(get(node,"state-checksum",16384))
    block = row["blockId"].lower()
    return dict(height=int(block[:8],16),id=block,serviceRoot=row["serviceRoot"].lower(),
                nativeRoot=row["nativeRoot"].lower())


def batch(node,kind,first,count):
    if first<2 or first+count-1>MAX_HEIGHT or not 1<=count<=256:
        raise ValueError("Invalid range")
    if kind=="headers":
        return get(node,f"state-delta/{first}/signed-headers/{count}")
    # Keep one request ahead on a second local connection. Read each
    # response in order so the next record never needs its own body buffer.
    # The sockets are private to this batch, even on a short response.
    suffix = "/signed-block" if kind=="blocks" else ""
    data = bytearray()
    lanes = [Local(node) for _ in range(min(2, count))]

    def send(i):
        path = f"state-delta/{first+i}{suffix}"
        lanes[i % len(lanes)].request("GET", ADMIN + path, headers={"Accept-Encoding":"identity"})

    try:
        for i in range(len(lanes)):
            send(i)
        for i in range(count):
            conn = lanes[i % len(lanes)]
            part = read_record(conn, f"state-delta/{first+i}{suffix}", LIMIT-4)
            if len(data)+4+len(part)>LIMIT:
                break
            data.extend(struct.pack("<I",len(part)))
            data.extend(part)
            del part
            if len(data)>=8<<20:
                break
            if i + len(lanes) < count:
                send(i + len(lanes))
        return data
    finally:
        for conn in lanes:
            conn.close()


# The native /state-delta-stream is a WebSocket over the private Unix
# socket. This endpoint issues exactly one short request, never taking a
# URL, arbitrary message, or path from the browser. The pinned native
# server sends one unfragmented binary message per frame.
def start_stream(conn):
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected = base64.b64encode(hashlib.sha1(
        (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")
    ).digest()).decode("ascii")
    conn.request("GET", ADMIN + "state-delta-stream", headers={
        "Connection": "Upgrade", "Upgrade": "websocket",
        "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13"})
    reply = conn.getresponse()
    if (reply.status != 101 or reply.getheader("Upgrade", "").lower() != "websocket" or
            reply.getheader("Connection", "").lower() != "upgrade" or
            reply.getheader("Sec-WebSocket-Accept") != expected):
        reply.close()
        raise ValueError("Invalid stream handshake")
    return reply


def read_frame(fp):
    def read(n):
        data = fp.read(n)
        if len(data) != n:
            raise ValueError("Truncated stream frame")
        return data
    opcode, n = read(2)
    if opcode != 0x82 or n >= 128:
        raise ValueError("Expected a complete binary frame")
    if n in (126, 127):
        width, minimum = (2, 126) if n == 126 else (8, 65536)
        n = int.from_bytes(read(width), "big")
        if n < minimum or n >= (1 << 63):
            raise ValueError("Bad frame length")
    if n > LIMIT:
        raise TooLarge()
    if not n:
        raise ValueError("Empty stream frame")
    data = read(n)
    # No native paths, error strings or other admin data cross the bridge.
    if data[0] == 2:
        if data[1:].startswith((b"this node has no delta set below block ",
                               b"this node's delta sets below block ",
                               b"the delta set at block ",
                               b"this node does not have the state delta of block ")):
            raise SetUnavailable()
        raise ValueError("Failed native stream")
    return data


def assemble_set(fp, checkpoint):
    # Wire format in psinode/src/delta_stream.rs. Return only length-prefixed
    # directory, checkpoint delta and merged files. Authentication against
    # the separately fetched proof belongs to the browser's Rust verifier.
    meta = read_frame(fp)
    if meta == b"\0\1\0\0\0" or (meta[0] == 1 and len(meta) >= 49):
        # A node with no sets starts straight from genesis, or ends at 1.
        raise SetUnavailable()
    if meta[0] != 3 or len(meta) < 41:
        raise ValueError("Missing set descriptor")
    n, identifier, length = struct.unpack_from("<I32sI", meta, 1)
    if not 2 <= n <= checkpoint or not 0 < length <= len(meta)-41:
        raise ValueError("Malformed set descriptor")
    directory = meta[41:41+length]
    if hashlib.sha256(directory).digest() != identifier:
        raise ValueError("Directory identifier mismatch")
    if n < checkpoint:
        raise SetUnavailable()
    del meta
    files = bytearray()
    entry, index, last = -1, 0, 0
    deadline = time.monotonic() + 12
    while True:
        if time.monotonic() > deadline:
            raise TimeoutError("Checkpoint transfer timed out")
        raw = read_frame(fp)
        if raw[0] == 1:
            break
        if raw[0] != 4 or not 9 <= len(raw) <= 9 + (1 << 20):
            raise ValueError("Invalid set chunk")
        i, j = struct.unpack_from("<II", raw, 1)
        if i == entry + 1:
            entry, index = i, 0
            offset = len(files)
            files.extend(bytes(4))
        elif i != entry or last != 1 << 20:
            raise ValueError("Invalid file order")
        if j != index:
            raise ValueError("Invalid chunk order")
        index += 1
        last = len(raw)-9
        if 8 + length + len(files) + last > LIMIT:
            raise TooLarge()
        files.extend(memoryview(raw)[9:])
        struct.pack_into("<I", files, offset, len(files)-offset-4)
    if entry < 0 or len(raw) < 49:
        raise ValueError("Incomplete checkpoint")
    n, size, header = struct.unpack_from("<I32xQI", raw, 1)
    if n != checkpoint or not header or not size or 49 + header + size != len(raw):
        raise ValueError("Invalid checkpoint delta")
    if 8 + length + size + len(files) > LIMIT:
        raise TooLarge()
    return b"".join((struct.pack("<I", length), directory, struct.pack("<I", size),
                     memoryview(raw)[49+header:], files))


def delta_set(node, checkpoint):
    conn = Local(node)
    try:
        with start_stream(conn) as reply:
            request = json.dumps({"after": 1, "set": True, "before": checkpoint+1}).encode("ascii")
            mask = os.urandom(4)
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(request))
            conn.send(bytes([0x81, 0x80 | len(data)]) + mask + data)
            return assemble_set(reply.fp, checkpoint)
    finally:
        conn.close()


class Follower(App):
    # Avoid writing sensitive operator paths, or a busy access log.
    def log_request(self,*args,**kwargs):
        pass

    def do_GET(self,head=False):
        if not self.path.startswith("/sync/"):
            return super().do_GET(head=head)
        host=f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host")!=host or self.headers.get("Sec-Fetch-Site","same-origin") not in ("same-origin","none"):
            return self.send_error(403)
        if head or urlsplit(self.path).query:
            return self.send_error(404)
        route=ROUTE.fullmatch(self.path)
        checkpoint=CHECKPOINT.fullmatch(self.path)
        if checkpoint:
            operation,number=checkpoint.groups()
            number=int(number)
            if not 2 <= number <= MAX_HEIGHT or (operation=="set" and number==MAX_HEIGHT):
                return self.send_error(404)
        if self.path!="/sync/status" and not route and not checkpoint:
            return self.send_error(404)
        if not self.server.slots.acquire(False):
            return self.send_error(503)
        try:
            if checkpoint:
                if operation=="proof":
                    body=get(self.server.node,f"delta-set-proof/before/{number}")
                else:
                    body=delta_set(self.server.node,number)
                mime="application/octet-stream"
            elif route:
                kind,n,count=route.groups()
                body=batch(self.server.node,kind,int(n),int(count))
                mime="application/octet-stream"
            else:
                body=json.dumps(dict(height=height(self.server.node))).encode()
                mime="application/json"
            self.send_response(200)
            self.send_header("Content-Type",mime)
            self.send_header("Content-Length",str(len(body)))
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("Cross-Origin-Resource-Policy","same-origin")
            self.send_header("Cache-Control","no-store")
            self.end_headers()
            self.wfile.write(body)
        except NoProof:
            self.send_error(404,"No attested checkpoint")
        except SetUnavailable:
            self.send_error(410,"Checkpoint unavailable")
        except TooLarge:
            self.send_error(413,"Response exceeds size limit")
        except DeltaUnavailable:
            self.send_error(410,"Try signed block replay")
        except (BrokenPipeError,ConnectionResetError):
            pass
        except (OSError,HTTPException,ValueError,KeyError,TypeError):
            self.send_error(502,"Native record unavailable")
        finally:
            self.server.slots.release()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("command",choices=["serve","inspect"])
    p.add_argument("--socket",required=True)
    p.add_argument("--host",default="x-admin.psinodew.localhost")
    p.add_argument("--port",type=int,default=8774)
    p.add_argument("--site",type=Path)
    p.add_argument("--header",type=int)
    args=p.parse_args()
    if args.command=="inspect":
        print(json.dumps(inspect(args)))
    else:
        if not args.site or not all((args.site/key).is_file() and not (args.site/key).is_symlink() for key in TYPES):
            p.error("Expected --site pointing at the generated PWA")
        with ThreadingHTTPServer(("127.0.0.1",args.port),Follower) as server:
            server.root=args.site.resolve()
            server.slots=threading.BoundedSemaphore(6)
            server.node=args
            print(f"http://127.0.0.1:{server.server_port}/",flush=True)
            server.serve_forever()
