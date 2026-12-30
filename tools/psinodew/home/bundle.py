"""Build a Home shell and isolated frame workers without opening a node or network."""
import hashlib
import json
import re
from pathlib import Path

HERE=Path(__file__).resolve().parent

# Only these origins can install a frame host. An entry here never authorizes a
# session or a query. The active revision selects all app and plugin bytes.
APPS = ('home supervisor vault common-api tokens accounts auth-sig auth-dyn auth-delg auth-multi '
        'auth-none transact key-roots credential perms roles invite appstore nft ipfs fuel registry '
        'packages producers config profiles branding clientdata aes base64 kdf verify-384 vserver '
        'staged-tx setcode docs explorer verify-sig platform keys').split()
CORE = ['home','supervisor','vault','common-api','tokens']
SHELL = (HERE/"shell.html").read_text()
FRAME='<!doctype html><meta charset="utf-8"><script src="/_node/frame.js"></script>'

def sha(b):
    return hashlib.sha256(b).hexdigest()

TEST_HOST='/_node/test-host.js'
FRAME_PATHS=('/_node/link','/_node/frame.js')


def paths(entries,kind):
    if kind=='home':
        return [path for path in entries if path!=TEST_HOST]
    if kind=='supervisor':
        return (*FRAME_PATHS,TEST_HOST)
    if kind=='frame':
        return FRAME_PATHS
    raise ValueError('Unknown bootstrap kind')


def build(site,pin,checkpoint):
    pin=json.loads(pin.read_text())
    if not all(re.fullmatch('[a-f0-9]{64}',pin[x]) for x in ('policy','chainId')):
        raise ValueError('Invalid trust pin')
    config={k:pin[k] for k in ('policy','chainId')}
    if not re.fullmatch('[a-f0-9]{64}',checkpoint['id']) or not isinstance(checkpoint['height'],int):
        raise ValueError("Invalid test network checkpoint")
    config.update(apps=APPS,core=CORE,baseId=checkpoint['id'],height=checkpoint['height'])
    prelude='const PIN='+json.dumps(config,separators=(',',':'))+';\n'
    worker=(site/'worker.js').read_text()
    assets=(site/'assets.mjs').read_text()
    prefix,separator,tail=assets.rpartition('export {')
    if not separator or 'serveSite' not in tail or not tail.strip().endswith(';'):
        raise ValueError("Expected bundled asset helper")
    session=(HERE/'session.js').read_text()
    wallet=(HERE/'test-wallet.mjs').read_text()
    wallet=re.sub(r"^export (?=async function (?:newActor|signAction)\()", "", wallet, flags=re.M)
    if 'export ' in wallet:
        raise ValueError("Unexpected test-wallet export")
    session=('function createTestWallet(){\n'+wallet+
             '\nreturn {newActor,signAction};\n}\n'+session)
    worker+='\n'+prelude+'\n{\n'+prefix+'\n'+session+'\n'+(HERE/'node.js').read_text()+'\n}'
    entries={
        '/_node/start.js':(prelude+(HERE/'start.js').read_text()).encode(),
        '/_node/start.css':(HERE/'start.css').read_bytes(),
        '/_node/frame.js':(HERE/'frame.js').read_bytes(),
        '/_node/link':FRAME.encode(),
        '/_node/worker.js':worker.encode(),
        '/_node/psinodew.wasm':(site/'psinodew.wasm').read_bytes(),
        '/_node/install':SHELL.encode(),
    }
    manifest = dict(id='/', name='PsiDE Test Network', short_name='PsiDE Test', lang='en',
                    scope='/', start_url='/_node/install', display='standalone', theme_color='#4a47c7',
                    background_color='#f5f7fa', icons=[],
                    description='Run a private test copy of Psinet on this device.')
    for size in (192,512):
        name = f'icon-{size}.png'
        path = f'/_node/{name}'
        entries[path] = (site/'pwa'/name).read_bytes()
        manifest['icons'].append(dict(src=path,sizes=f'{size}x{size}',type='image/png',purpose='any maskable'))
    entries['/_node/manifest.webmanifest'] = json.dumps(manifest,separators=(',',':')).encode()
    workers={}
    kinds=['home','frame','supervisor']
    entries[TEST_HOST]=(site/'test-host.js').read_bytes()
    for kind in kinds:
        bundle={k:sha(entries[k]) for k in paths(entries,kind)}
        version=sha(json.dumps(bundle,sort_keys=True).encode()+(HERE/'sw.js').read_bytes())
        workers[kind]=(prelude+'const BUILD='+json.dumps(dict(files=bundle,version=version))+';\n'+(HERE/'sw.js').read_text()).encode()
    return entries,workers
