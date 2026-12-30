"""Rehydrate pinned Wasm inputs from verified psinet packages and Rust Tickets."""
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import zipfile
import zlib

def digest(data):
    return sha256(data).hexdigest()

def stage_tickets(kit, tickets, source_cid):
    """Check the maintainer-selected release source against a separate provider CID."""
    helper = Path(__file__).resolve().parents[1] / 'handles.mjs'
    source = tickets / 'source'
    actual = subprocess.check_output(['node',helper,'--folder',source],text=True).strip()
    if not actual or actual != source_cid:
        raise ValueError('Tickets source CID differs from the reviewed fixture: ' + actual)

    for script in ('chain.json', 'branch.chain.json'):
        (kit / script).write_bytes((source / 'tests' / script).read_bytes())
    # The package loader expects an envelope around the release's raw schema.
    # The services manifest below checks its exact bytes before compilation.
    schema = (tickets / 'server/tickets.schema.json').read_bytes()
    (kit / 'tickets.json').write_bytes(b'{"flags":[],"server":"tickets+1","schema":' + schema + b'}')

def stage(kit, mirror, tickets, header, source_cid):
    stage_tickets(kit,tickets,source_cid)
    compressed = json.loads((kit/'streams.json').read_bytes())
    for manifest in ('services.json','live.json'):
        for item in json.loads((kit/manifest).read_bytes())['services']:
            name = item['account']
            if item['package'] == 'Tickets':
                path = item['source']
                if path not in ('server/tickets.wasm','server/tickets-query.wasm','server/tickets-validate.wasm'):
                    raise ValueError('Unknown Tickets slot')
                module = (tickets/path).read_bytes()
            else:
                package = mirror / (item['package']+'.psi')
                if digest(package.read_bytes()) != item['archive']:
                    raise ValueError(f'Check pinned {package.name}')
                with zipfile.ZipFile(package) as z:
                    module = z.read('service/'+name.replace('+','/')+'.wasm')
            if digest(module) != item['sha256'] or len(module) != item['size']:
                raise ValueError(f'Code for {name} is from another revision')
            if 'schema' in item and digest((kit/(name+'.json')).read_bytes()) != item['schema']:
                raise ValueError(f'Check schema for {name}')
            stream = zlib.compress(module,9)
            if digest(stream) != compressed[name]:
                raise ValueError(f'{name} compression changed. Check the zlib implementation.')
            (kit/(name+'.z')).write_bytes(stream)
    if digest(sha256((kit/'services.json').read_bytes()).digest() + sha256((kit/'native.json').read_bytes()).digest()) != json.loads((kit/'chain.json').read_bytes())['kit']:
        raise ValueError('Scenario does not match its locked native replay')
    recorded = json.loads((kit/'native.json').read_bytes())
    summary = int(recorded["accounts"]["transact"]).to_bytes(8,"big").hex()+"000200"
    rows = {(db,key):value for db,key,value in recorded['seed']}
    header.write_text(json.dumps([rows[2,"000100"],rows[0,summary]]))

if __name__ == '__main__':
    stage(*(Path(path) for path in sys.argv[1:5]), sys.argv[5])
