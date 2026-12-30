#!/usr/bin/env python3
"""Create a self-contained file that can run directly in an offline browser."""
import base64
import json
import sys
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
out = Path(sys.argv[1])

def encoded(path):
    return base64.b64encode(path.read_bytes()).decode('ascii')

def dataset(name):
    folder = HERE / 'corpus' / name
    return {'reference': json.loads((folder/'index.json').read_text()),
            'files': {f.name: encoded(f) for f in sorted(folder.iterdir())
                      if f.suffix in ('.pssz', '.delta', '.header')}}

def safe(obj):
    return json.dumps(obj, separators=(',', ':')).replace('<', '\\u003c')

html = (HERE/'index.html').read_text()
payload = {'wasm': encoded(out/'psinodew.wasm'), 'worker': (HERE/'worker.js').read_text(),
           'samples': {key:dataset(key) for key in ('proofs','signed','vectors')}}
html = html.replace('/*replay-data*/',safe(payload))
for asset in ['psinodew.mjs','worker.js']:
    shutil.copyfile(HERE/asset, out/asset)
# Inline the same browser client in the no-install demo, without its ESM export.
client = (HERE/'psinodew.mjs').read_text().split('export {plan,createReplayer};')[0]
html = html.replace('/*client*/',client)
for name in ['replay.js' , 'view.js']:
    html = html.replace(f'/*{name}*/', (HERE/name).read_text())
(out/'psinodew.html').write_text(html)
