#!/usr/bin/env python3
"""Serve an exported psinodew directory on loopback only for integration tests."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
from urllib.parse import urlsplit


class Static(BaseHTTPRequestHandler):
    def do_GET(self):
        host=self.headers.get('Host','')
        port=self.server.server_port
        pattern=rf'([a-z0-9][a-z0-9-]*)\.psinodew\.localhost:{port}'
        match=re.fullmatch(pattern,host)
        if not match:
            return self.send_error(421)
        app=match.group(1)
        is_home=app=='home'
        editor=app=='pside' and self.server.editor is not None
        try:
            url=urlsplit(self.path)
        except ValueError:
            return self.send_error(400)
        path=url.path
        if url.scheme or url.netloc or url.fragment or not path.startswith('/'):
            return self.send_error(400)
        if (editor and path=='/') or (is_home and (path=='/' or path.startswith('/@'))):
            path='/index.html'
        if not re.fullmatch(r'/[a-zA-Z0-9._/-]+',path) or '..' in path or '//' in path:
            return self.send_error(404)
        if any(p.startswith('.') for p in path.split('/')) or path in ('/_headers','/_redirects'):
            return self.send_error(404)
        supervisor=app=='supervisor' and (self.server.root/'supervisor/sw.js').is_file()
        kind='home' if is_home else ('supervisor' if supervisor else 'frame')
        base=self.server.editor if editor else self.server.root/kind
        file=base/path[1:]
        if file.resolve()!=file or not file.is_file():
            return self.send_error(404)
        kind={'.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm','.css':'text/css',
              '.html':'text/html; charset=utf-8','.json':'application/json',
              '.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png'
              }.get(file.suffix,'application/octet-stream')
        if path in ('/_node/link','/_node/install'):
            kind='text/html; charset=utf-8'
        data=file.read_bytes()
        self.send_response(200)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Content-Type',kind)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cache-Control','no-cache, no-transform')
        if path=='/sw.js':
            self.send_header('Service-Worker-Allowed','/')
        if not editor:
            self.send_header('Permissions-Policy','publickey-credentials-get=(), publickey-credentials-create=()')
        if editor:
            self.send_header('X-Frame-Options','DENY')
        elif kind.startswith('text/html'):
            frames=f'http://*.psinodew.localhost:{port}' if is_home else "'none'"
            parents="'none'" if is_home else f'http://home.psinodew.localhost:{port}'
            self.send_header('Content-Security-Policy',
                f"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; "
                f"worker-src 'self'; img-src 'self' data:; manifest-src 'self'; frame-ancestors {parents}; frame-src {frames}; "
                "base-uri 'none'; form-action 'none'")
        self.end_headers()
        if self.command!='HEAD':
            try:
                self.wfile.write(data)
            except (BrokenPipeError,ConnectionResetError):
                pass

    do_HEAD=do_GET

    def log_message(self,*args):
        if self.server.verbose:
            super().log_message(*args)


class Server(ThreadingHTTPServer):
    request_queue_size=100
    daemon_threads=True


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root',type=Path,required=True)
    parser.add_argument('--port',type=int,default=8786)
    parser.add_argument('--editor',type=Path,help='Optional static PsiDE root from tools/stage-pages.mjs')
    parser.add_argument('--verbose',action='store_true')
    args=parser.parse_args()
    root=args.root.resolve()
    if not (root/'.psinodew-export.json').is_file():
        parser.error('Expected the parent directory of an exported home/ and frame/')
    with Server(('127.0.0.1',args.port),Static) as server:
        server.root=root
        server.editor=args.editor.resolve() if args.editor else None
        server.verbose=args.verbose
        print(f'http://home.psinodew.localhost:{server.server_port}/',flush=True)
        server.serve_forever()
