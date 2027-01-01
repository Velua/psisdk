#!/usr/bin/env python3
"""Export static files for Home and its isolated sibling origins.

No live sockets. The signed capture and public site archive bytes are supplied
at build time. Revision checks and CID verification still run in the browser.
"""
import argparse
import json
import os
import re
import tempfile
from pathlib import Path
from zipfile import ZipFile

import bundle
from files import SiteChunks


# A private fork signs as these two accounts (src/sandbox.rs). Each has an
# address from the start, so a site one of them publishes in the fork opens.
TEST_ACCOUNTS = ('alicebob', 'carolbob')


def discover_apps(packages):
    """Find candidate origins. Only a verified on-chain deployment can serve a site."""
    names = set()

    def add(name, *, service=False):
        if not isinstance(name, str):
            raise ValueError("Invalid package account")
        base, sep, sub = name.partition('+')
        # A numbered query service is reached through its primary account.
        if sep and not (service and re.fullmatch('[1-9][0-9]{0,2}', sub) and int(sub) <= 255):
            raise ValueError(f"Invalid service subaccount {name!r}")
        if len(base) > 24 or not re.fullmatch('[a-z0-9]+(?:-[a-z0-9]+)*', base):
            raise ValueError(f"Invalid app origin {name!r}")
        names.add(base)

    for path in sorted(Path(packages).glob('*.psi')):
        with ZipFile(path) as package:
            files = package.namelist()
            sites = [f for f in files if f.startswith('site/') and not f.endswith('/')]
            if 'meta.json' in files:
                meta = json.loads(package.read('meta.json'))
                if not isinstance(meta, dict) or meta.get('scope') not in ('network', 'local'):
                    raise ValueError(f"Invalid package scope in {path.name}")
                if meta['scope'] == 'local':
                    if sites:
                        raise ValueError(f"Node-local package {path.name} cannot publish a Files site")
                    continue
                # accounts also contains reservations. Only expose actual
                # providers, using the target service rather than its alias.
                services, exports = meta.get('services', []), meta.get('exports', [])
                if not isinstance(services, list) or not isinstance(exports, list):
                    raise ValueError(f"Invalid package providers in {path.name}")
                for account in services:
                    add(account, service=True)
                for item in exports:
                    if not isinstance(item, dict) or 'service' not in item:
                        raise ValueError(f"Invalid package export in {path.name}")
                    add(item['service'], service=True)
            for site in sites:
                account, _, name = site.partition('/')[2].partition('/')
                # Entries must contain a file path beneath the account root.
                if not account or not name:
                    raise ValueError(f"Missing site path in {path.name}")
                add(account)
    return sorted(names)


def frames(data, expected):
    """Validate framing only. Psibase validates the signed payload in Wasm."""
    out = []
    pos = 0
    while pos < len(data):
        n = int.from_bytes(data[pos:pos+4], 'little') + 4
        if n <= 4 or pos + n > len(data) or len(out) >= expected:
            raise ValueError("Invalid capture frame")
        out.append(data[pos:pos+n])
        pos += n
    if len(out) != expected:
        raise ValueError("Missing capture frames")
    return out


def sync_files(capture):
    """Materialize the exact framed GET requests used by live/worker.js."""
    height = json.loads((capture/'native.json').read_text())['height']
    through = json.loads((capture/'files.json').read_text())['attested']['through']
    hint = height + 1
    if not (1 < through < height < 2**32-1 and height - through <= 2048):
        raise ValueError("Use one checkpoint with a signed delta tail of 1–2048 blocks")
    out = {
        'status': json.dumps({'height':hint}, separators=(',',':')).encode(),
        f'proof/{hint}': (capture/'proof.bin').read_bytes(),
        f'stream/{through}': (capture/'stream.bin').read_bytes(),
    }
    for kind, count in [('headers',hint-through), ('delta',height-through)]:
        series = frames((capture/f'{kind}.bin').read_bytes(), count)
        first = through+1
        if kind == 'headers':
            out[f'headers/{first}/1'] = series.pop(0)
            first += 1
        for offset in range(0,len(series),256):
            part = series[offset:offset+256]
            out[f'{kind}/{first+offset}/{len(part)}'] = b''.join(part)
    return out


def policy(kind, network):
    frames = f'https://*.{network}' if kind == 'home' else "'none'"
    parents = "'none'" if kind == 'home' else f'https://home.{network}'
    return (f"default-src 'none'; frame-ancestors {parents}; script-src 'self'; "
            f"worker-src 'self'; img-src 'self' data:; manifest-src 'self'; style-src 'self'; connect-src 'self'; "
            f"frame-src {frames}; base-uri 'none'; form-action 'none'")


def header_file(kind, network):
    """A convenience for static hosts that process _headers files."""
    docs = ['/','/index.html','/_node/install','/@*'] if kind == 'home' else ['/_node/link']
    return ('''/*
  X-Content-Type-Options: nosniff
  Permissions-Policy: publickey-credentials-get=(), publickey-credentials-create=()
  Cache-Control: no-cache, no-transform
/sw.js
  Service-Worker-Allowed: /
  Content-Type: text/javascript
/_node/manifest.webmanifest
  Content-Type: application/manifest+json
/sync/*
  Content-Type: application/octet-stream
''' + ''.join(f'{path}\n  Content-Type: text/html; charset=utf-8\n'
              f'  Content-Security-Policy: {policy(kind,network)}\n' for path in docs)).encode()


def save(target, entries):
    """Replace changed files atomically, remove only prior generated paths."""
    target.mkdir(exist_ok=True,parents=True)
    receipt = target/'.psinodew-export.json'
    if receipt.is_symlink():
        raise ValueError("Invalid export receipt")
    if receipt.exists():
        previous = json.loads(receipt.read_text())
        if previous.get('format') != 'psinodew-static-v1':
            raise ValueError("Unknown prior export")
        previous = previous['files']
    elif any(target.iterdir()):
        raise ValueError("Choose an empty export directory")
    else:
        previous = {}

    def output(name):
        path = target/name
        if (not re.fullmatch(r'(home|frame|supervisor)/[a-zA-Z0-9._/-]+',name)
                or '..' in path.parts or path.resolve()!=path):
            raise ValueError("Invalid export path")
        return path

    def replace(path, data):
        path.parent.mkdir(parents=True,exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
            f.write(data)
        os.chmod(f.name,0o644)
        os.replace(f.name,path)

    files = {name:bundle.sha(data) for name,data in entries.items()}
    changed=0
    # Publish the lifecycle scripts after everything their digests name.
    for name in sorted(entries,key=lambda x:x.endswith('/sw.js')):
        data = entries[name]
        path = output(name)
        if path.is_file():
            if path.read_bytes()==data:
                continue
            if name not in previous:
                raise ValueError(f"Refusing to overwrite unrelated file {name}")
        replace(path,data)
        changed+=1
    for name in previous.keys()-files.keys():
        path=output(name)
        if path.is_file() and bundle.sha(path.read_bytes())==previous[name]:
            path.unlink()
    replace(receipt,(json.dumps({'format':'psinodew-static-v1','files':files},indent=2,sort_keys=True)+'\n').encode())
    return changed


def export(site,packages,capture,target,network,pin,folders=()):
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+',network):
        raise ValueError("Use the shared DNS suffix without protocol, wildcard or port")
    apps = sorted({*discover_apps(packages), *TEST_ACCOUNTS})
    shell, workers = bundle.build(site,pin,json.loads((capture/"native.json").read_text()),
                                  apps=apps,test=TEST_ACCOUNTS)
    entries = {'home/index.html': shell['/_node/install']}
    for kind,worker in workers.items():
        for path in bundle.paths(shell,kind):
            entries[kind+path] = shell[path]
        entries[kind+'/sw.js']=worker
        entries[kind+'/_headers']=header_file(kind,network)
    entries['home/_redirects']=b'/@* /index.html 200\n'
    entries.update({'home/sync/'+name:data for name,data in sync_files(capture).items()})
    blocks = SiteChunks(packages,folders)
    raw = {'home/sync/cid/'+cid:data for cid,data in blocks.items()}
    if not raw:
        raise ValueError("No public site files in the supplied packages")
    entries.update(raw)
    changed=save(target.resolve(),entries)
    return dict(files=len(entries),bytes=sum(map(len,entries.values())),changed=changed,
                chunks=len(raw),height=json.loads(entries['home/sync/status'])['height']-1,
                version=bundle.sha(workers['home']))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--site',type=Path,required=True,help="Built worker.js, psinodew.wasm, assets.mjs and pwa/ icons")
    parser.add_argument('--capture',type=Path,required=True,help="Signed merged BFT checkpoint and state frames")
    parser.add_argument('--packages',type=Path,required=True,help="Public *.psi site archives matching the checkpoint")
    parser.add_argument('--pin',type=Path,help="Trusted pin, defaults to the operator supplied capture's pin.json")
    parser.add_argument('--files',type=Path,action='append',default=[],metavar='FOLDER',
                        help="A plain folder whose files the captured chain holds besides its packages' sites (repeatable)")
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--network',default='psinodew.example.org',help='Shared DNS suffix for the static hosting headers')
    args=parser.parse_args()
    print(json.dumps(export(args.site,args.packages,args.capture,args.output,args.network,
                            args.pin or args.capture/'pin.json',args.files)))
