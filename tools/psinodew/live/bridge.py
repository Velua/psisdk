#!/usr/bin/env python3
"""Loopback-only adapter from a private psinode socket to the installed web client."""
import argparse
import hashlib
from http.client import HTTPConnection, HTTPException
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import re
import socket
import struct
import sys
import threading
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pwa.serve import App, TYPES

ADMIN = "/native/admin/rs/"
LIMIT = 32 << 20
MAX_HEIGHT = 0xFFFFFFFF
ROUTE = re.compile(r"/sync/(headers|delta|blocks)/([1-9][0-9]{0,9})/([1-9][0-9]{0,2})")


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
    if response.status == 404 and re.fullmatch(r"state-delta/[0-9]+", path):
        raise DeltaUnavailable()
    if response.status != 200:
        raise ValueError("Unavailable native record")
    size = response.length
    if size is not None and not 0 < size <= limit:
        raise ValueError("Invalid native record size")
    data = response.read(limit + 1)
    if not 0 < len(data) <= limit or (size is not None and len(data) != size):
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
        if self.path!="/sync/status" and not route:
            return self.send_error(404)
        if not self.server.slots.acquire(False):
            return self.send_error(503)
        try:
            if route:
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
