#!/usr/bin/env python3
"""Serve an installed-app bundle on a dedicated loopback origin, with no dependencies."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

TYPES = {
    "index.html": "text/html; charset=utf-8",
    "sw.js": "text/javascript; charset=utf-8",
    "manifest.webmanifest": "application/manifest+json",
    "icon-192.png": "image/png",
    "icon-512.png": "image/png",
}


class App(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.do_GET(head=True)

    def do_GET(self, head=False):
        host = f'127.0.0.1:{self.server.server_port}'
        if self.headers.get('Host') != host:
            self.send_error(421)
            return
        path = urlsplit(self.path).path
        name = "index.html" if path == "/" else path[1:]
        if name not in TYPES or not path.startswith('/'):
            self.send_error(404)
            return
        try:
            data = (self.server.root / name).read_bytes()
        except OSError:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", TYPES[name])
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if not head:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                # A closed tab can cancel a download during installation.
                pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--port", type=int, default=8773, help="Use the same port on subsequent launches.")
    args = parser.parse_args()
    root = args.directory.resolve(strict=True)
    for name in TYPES:
        path = root / name
        if path.is_symlink() or not path.is_file():
            parser.error(f"Missing packaged app asset {path.name}")
    with ThreadingHTTPServer(("127.0.0.1", args.port), App) as server:
        server.root = root
        print(f"http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
