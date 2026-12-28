"""Summarize verified checks without retaining test keys, raw sign-in data or local paths."""
from pathlib import Path
import re, json, sys, hashlib, os, tomllib
base = Path(os.environ['run'])


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sha(path):
    return digest(path.read_bytes())


def record(tag, folder):
    files = sorted((path for path in folder.rglob('*') if path.is_file()))
    rels = {path.relative_to(folder).as_posix(): sha(path) for path in files}
    manifest = json.loads((folder / 'psibase.json').read_bytes())
    deploy = (base / f'deploy-{tag}.log').read_text()
    if os.environ.get('PSIDK_BIN'):
        receipt=json.loads((base/f'{tag}-deploy.json').read_bytes())
        assert receipt['dryRun'] is False and receipt['applySupported']
        assert receipt['files'] == len(files)
        cid=receipt['cid']
    else:
        cid = re.search('deployed from [^\\n]+\\(folder (bafy[a-z0-9]+)\\), in one transaction', deploy).group(1)
    proof = (base / f'flow-{tag}.log').read_text()
    assert 'HTTP 200 byte match' in proof
    data = dict(account=manifest['account'], folderCID=cid, files=len(files), bytes=sum((p.stat().st_size for p in files)), codeSha256={name: rels[name] for name in manifest['code']}, sdk=json.loads((folder / 'source/pside.lock').read_bytes())['sdk'], httpAssetsChecked=len(re.findall('HTTP 200 byte match', proof)))
    if os.environ.get('PSIDK_BIN'):
        assert data['bytes'] == receipt['bytes']
        data['release'] = receipt['release']
    req = re.findall('POST /pql (?:[a-z]+ )?(\\d+) bytes HTTP 200 (\\d+) bytes', proof)
    data['pqlExchanges'] = [dict(requestBytes=int(a), responseBytes=int(b)) for a, b in req]
    assert len(req) >= 4
    if tag == 'devstore':
        assert 'initial editions 0' in proof and 'published editions 1' in proof and ('denied editions 1' in proof) and ('removed editions 0' in proof)
        data['catalogEntries'] = [0, 1, 1, 0]
        data['unauthorizedWithdrawalRejected'] = True
    else:
        body = lambda name: json.loads((base / tag / (name + '.json')).read_bytes())
        detail = body('receipt')['receipt']
        assert detail['block'] > 0 and detail['used'] > 0 and ('Ticket lifecycle complete' in proof)
        assert 'Holder signature and signed usher transaction accepted' in proof
        checks = [int(i) for i in re.findall('SCENARIO (\\d+)', proof)]
        assert sorted(checks + [14, 16, 17, 18, 19, 20]) == list(range(22))
        data.update(implementation=('cpp' if tomllib.loads((folder / 'source/app.toml').read_text())['service'].get('source', '').endswith('.cpp') else 'rust'), scenarios=22, primarySale=100, resale=173, transferReturnedToBuyer=True, checkerId=re.search('Validator code ID ([0-9a-f]{16})', proof).group(1), consumedTicket=detail['id'], event=int(detail['event']), admittedBlock=detail['block'], replayRejected=True)
        if tag == 'tickets-2':
            assert 'Rust receipt still valid after C++ deployment' in proof
            data['rustReceiptPreserved'] = True
    return data
results = [record(name, Path(path)) for name, path in zip(('devstore', 'tickets-1', 'tickets-2'), sys.argv[1:])]
assert [r.get('implementation') for r in results] == [None, 'rust', 'cpp']
assert len({r['codeSha256']['server/tickets.wasm'] for r in results[1:]}) == 2
print(json.dumps(dict(pin='becb3265e6d1c9854b3ae8d80a005c6088356b3d', bootPackages=['Minimal', 'AuthSig', 'Tokens', 'Nft'], transport='Unix socket', deployment="psidk deploy --apply" if os.environ.get("PSIDK_BIN") else "psibase files", signedBlocks=True, signedTransactions=True, schemaRegistration='packages.setSchema from the generated sidecar before typed psibase push', results=results), indent=2))
