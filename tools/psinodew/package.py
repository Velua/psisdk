#!/usr/bin/env python3
"""Create a self-contained file that can run directly in an offline browser."""
import base64
import json
import sys
import shutil
import subprocess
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
html = html.replace('<!--live-panel-->', (HERE/'live/panel.html').read_text())
html = html.replace('/*live-view*/', (HERE/'live/view.js').read_text())
def inline(name, export, prelude=''):
    text = (HERE / name).read_text()
    if not text.startswith(prelude) or not text.rstrip().endswith(export):
        raise ValueError(f"Unexpected module boundary in {name}")
    return text[len(prelude):text.rindex(export)]

store = inline('store.mjs', 'export { NodeStore };')
shutil.copyfile(HERE/'store.mjs',out/'store.mjs')
pager = inline('opfs.mjs', 'export { openPager, openDurablePager, noPager };')
worker = '"use strict";\n' + store + pager + (HERE/'worker.js').read_text() + '\n' + (HERE/'live/worker.js').read_text()
(out/'worker.js').write_text(worker)
payload = {'wasm': encoded(out/'psinodew.wasm'), 'worker': worker,
           'samples': {key:dataset(key) for key in ('proofs','signed','vectors')}}
html = html.replace('/*replay-data*/',safe(payload))
shutil.copyfile(HERE/'psinodew.mjs',out/'psinodew.mjs')
# Inline the same browser client in the no-install demo, without its ESM export.
client = inline('psinodew.mjs', 'export {plan,createReplayer};',
                'import { NodeStore } from "./store.mjs";\n')
html = html.replace('/*client*/',store+client)
for name in ['replay.js' , 'view.js']:
    html = html.replace(f'/*{name}*/', (HERE/name).read_text())
(out/'psinodew.html').write_text(html)

subprocess.run([sys.executable, str(HERE/'pwa/package.py'), str(out/'psinodew.html'), str(out/'pwa')],check=True)
