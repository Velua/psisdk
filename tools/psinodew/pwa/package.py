#!/usr/bin/env python3
"""Wrap a self-contained psinodew HTML build for installation at a dedicated origin."""
from hashlib import sha256
from pathlib import Path
from struct import pack
from zlib import compress, crc32
import argparse
import json
import math
import re

HERE = Path(__file__).resolve().parent
THEME = '#4a47c7'


def icon(size):
    """Rasterize the Psi mark from the page on a mask-safe, full-bleed background."""
    def chunk(kind, data):
        return pack('>I', len(data)) + kind + data + pack('>I', crc32(kind + data))

    def distance(x, y):
        dx = abs(x)
        stem = math.hypot(dx, max(0, abs(y) - 10))
        if y <= -4:
            arm = math.hypot(dx - 9, max(0, -8 - y))
        else:
            arm = abs(math.hypot(dx / 9, (y + 4) / 8) - 1) * 8.5
        return min(stem, arm)

    scale = size / 32
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        for x in range(size):
            d = distance((x + 0.5) / scale - 16, (y + 0.5) / scale - 16)
            alpha = max(0, min(1, 0.5 + (1.4 - d) * scale))
            raw.extend(round(c + alpha * (255 - c)) for c in (74, 71, 199))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', compress(bytes(raw), 9)) + chunk(b'IEND', b''))


def page(original, network=None):
    html = original.decode('utf-8')
    for marker in ['</head>', '</body>']:
        if html.count(marker) != 1:
            raise ValueError('Expected exactly one ' + marker + ' in psinodew.html')
    csp = re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)">', html)
    if not csp:
        raise ValueError('Expected a Content-Security-Policy in psinodew.html')
    policy = {}
    for value in csp.group(1).split(';'):
        if value.strip():
            key, *sources = value.split()
            policy[key] = sources
    for key in ('default-src', 'connect-src', 'base-uri', 'form-action'):
        if policy.get(key) != ["'none'"]:
            raise ValueError('Expected a network-isolated page with ' + key + " 'none'")
    if network:
        policy['connect-src'] = ["'self'"]
    policy['manifest-src'] = ["'self'"]
    policy['img-src'] = ["'self'"]
    policy['worker-src'] = ["'self'", 'blob:']
    html = html[:csp.start(1)] + '; '.join(' '.join([k] + v) for k, v in policy.items()) + html[csp.end(1):]
    if network:
        if html.count('/*NETWORK*/null') != 1:
            raise ValueError('Missing network configuration slot')
        html = html.replace('/*NETWORK*/null',json.dumps(network,sort_keys=True))
    head = '''<link rel="manifest" href="./manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="./icon-192.png">
<link rel="apple-touch-icon" href="./icon-192.png">
<meta name="theme-color" content="#4a47c7">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">'''
    html = html.replace('</head>', head + '\n</head>')
    return html.replace('</body>', (HERE / 'install.html').read_text() + '\n</body>').encode()


def build(source, out, network=None):
    if source.resolve() == (out / 'index.html').resolve():
        raise ValueError('Choose a separate output directory')
    assets = {'index.html': page(source.read_bytes(), network)}
    icons = []
    for size in (192, 512):
        name = f'icon-{size}.png'
        assets[name] = icon(size)
        icons.append(dict(src='./' + name, sizes=f'{size}x{size}', type='image/png', purpose='any maskable'))
    manifest = dict(id='./', scope='./', start_url='./', display='standalone', lang='en',
                    name='psinodew', short_name='psinodew', theme_color=THEME,
                    background_color='#f5f7fa', icons=icons,
                    description='Replay Psibase blocks and verify state changes offline.')
    assets['manifest.webmanifest'] = (json.dumps(manifest, indent=2) + '\n').encode()
    hashes = {name: sha256(data).hexdigest() for name, data in assets.items()}
    worker = (HERE / 'sw.js').read_text().replace('/*CONTENT*/', json.dumps(hashes, sort_keys=True))
    if network:
        worker = worker.replace('/*LIVE*/false','true')
    version = sha256(worker.encode()).hexdigest()
    assets['sw.js'] = worker.replace('/*VERSION*/', version).encode()
    out.mkdir(exist_ok=True, parents=True)
    for name, data in assets.items():
        (out / name).write_bytes(data)
    print(json.dumps(dict(version=version, files=len(assets), bytes=sum(map(len, assets.values())))))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('html', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--network',type=Path,help='Independently obtained trusted chainId and policy JSON')
    args = parser.parse_args()
    network = None
    if args.network:
        pins = json.loads(args.network.read_text())
        network = {key:pins[key] for key in ('chainId','policy')}
        if not all(re.fullmatch('[a-f0-9]{64}', v) for v in network.values()) or not (
                network['chainId'].startswith('00000002') and int(network['policy'],16)):
            parser.error('Expected a genesis block ID and nonzero producer policy hash')
    build(args.html, args.output, network)
