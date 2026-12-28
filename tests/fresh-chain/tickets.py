from chain import C, R, checksite, get, host, push, query, register
from pathlib import Path
import json, os, re, subprocess, sys, time
folder = Path(sys.argv[1]).resolve()
tag = sys.argv[2]
lab = R / tag
lab.mkdir(exist_ok=True)
os.chdir(lab)
checksite('tickets', folder)
assert Path(os.environ['PQL_SDK']).is_dir()
register('tickets', folder)
push('tickets', ('tickets', 'init', {}))
steps = json.loads((folder / 'source/tests/chain.json').read_bytes())['steps']
eid = int(os.environ.get('EVENT', '1'))
nft_id = 98655462 + eid
if not (R / 'keys/holder').exists():
    (R / 'keys/holder').write_bytes(os.urandom(32))
binding = subprocess.check_output([C / 'consume', 'binding'], cwd=R, text=True).strip()
validator = [p for p, k in json.loads((folder / 'psibase.json').read_bytes())['code'].items() if k == '+255'][0]
(R / 'code-id').write_bytes(subprocess.check_output([C / 'consume', 'files-id', folder / validator]))
print('Validator code ID', (R / 'code-id').read_bytes().hex(), flush=True)
Path('schema.bin').write_bytes(get('tickets', '/pql-schema'))


def pql(label, qtext, user=None):
    Path('query.graphql').write_text('{' + qtext + '}')
    subprocess.run(['node', C / 'query.mjs'], check=True)
    request = Path('query.bin').read_bytes()
    target = Path(label + '.bin')
    if user:
        body = subprocess.check_output([C / 'consume', 'http://' + host + '/', 'query', user], cwd=R, input=request)
        target.write_bytes(body)
        print('POST /pql', user, len(request), 'bytes HTTP 200', len(body), 'bytes', flush=True)
    else:
        query('tickets', request, target)
    raw = subprocess.check_output(['node', C / 'query.mjs', 'read', target])
    Path(label + '.json').write_bytes(raw)
    return json.loads(raw)


def desk(label):
    q = pql(label, 'desk { events { id title venue issued capacity revision } listings { id revision } }')
    result = [e for e in q['desk']['events'] if int(e['id']) == eid]
    assert len(result) <= 1
    return result[0] if result else None


def scan(label, user='door'):
    return pql(label, f'scan(event:{eid},id:{nft_id}) {{ id revision key context eligible used }}', user)['scan']


def retval(obj, name):
    if isinstance(obj, list):
        for x in obj:
            yield from retval(x, name)
    if isinstance(obj, dict):
        if obj.get('action', {}).get('method') == name and obj.get('retval') != None:
            yield obj['retval']
        for x in obj.values():
            yield from retval(x, name)


def balance(name):
    tx = push(name, ('tokens', 'getBalance', dict(token_id=1, account=name)))
    return int(next(retval(tx, 'getBalance'))['value'])


def balances():
    return [balance(a) for a in ('alice', 'buyer', 'other')]


def checknft(owner):
    tx = push(owner, ('nft', 'getNft', dict(nftId=nft_id)))
    nft = next(retval(tx, 'getNft'))
    assert nft == dict(id=nft_id, issuer='tickets', owner=owner), nft
    print('NFT', nft_id, 'issued by tickets and owned by', owner, flush=True)


def holderkey(x):
    return bytes.fromhex(x) if isinstance(x, str) else bytes(map(int, x))


def prepared(label):
    row = scan(label)
    assert row and row['eligible'] and (holderkey(row['key']) == bytes.fromhex(binding)), row
    assert len(holderkey(row['context'])) == 32
    return holderkey(row['context'])


def adapt(original):
    a = json.loads(json.dumps(original).replace('"bob"', '"buyer"').replace('"carol"', '"other"'))
    for act in a['actions']:
        data = act['args']
        if 'event' in data:
            data['event'] = eid
        for k in ['id', 'nftId', 'nft_id']:
            if k in data:
                data[k] += eid - 1
        if act['method'] == 'bind':
            data['key'] = binding
        if act['method'] == 'create':
            now = int(time.time()) - 2
            data.update(starts=now, sale=now - 2, ends=now + 86400)
        if act['method'] == 'consume':
            data['issued'] = int(time.time())
    return a


def submit(index):
    st = adapt(steps[index])
    print('SCENARIO', index, st['run'], flush=True)
    actions = [(a['service'], a['method'], a['args']) for a in st['actions']]
    return push(st['as'], *actions, deny=None if st['expect'] == 'ok' else st['expect'])


def consume(scan_id, change='', deny=None):
    issued = int(time.time()) - (90 if change == 'expired' else 0)
    if scan_id == 7:
        Path('presented.at').write_text(str(issued))
    if scan_id == 8:
        issued = int(Path('presented.at').read_text())
    cmd = [C / 'consume', 'http://' + host + '/', str(eid), str(nft_id), str(scan_id), str(issued), change]
    done = subprocess.run(cmd, cwd=R, text=True, capture_output=True)
    out = done.stdout + done.stderr
    if deny:
        assert done.returncode != 0 and re.search(deny, out, re.I), out[-950:]
        print('Signed admission failed as expected', change, deny, flush=True)
    else:
        assert done.returncode == 0, out[-950:]
        print('Holder signature and signed usher transaction accepted', flush=True)
if eid == 2:
    previous = json.loads((R / 'tickets-1/receipt.json').read_bytes())
    assert pql('prior-receipt', 'receipt(event:1,id:98655463) { event id scan used block }', 'door') == previous
    print('Rust receipt still valid after C++ deployment', flush=True)
assert not desk('empty')
b = balances()
Path('balances.json').write_text(json.dumps(b))
created = submit(0)
assert int(next(retval(created, 'create'))) == eid
b = json.loads(Path('balances.json').read_bytes())
event = desk('event')
assert event and event['title'] == 'Winter market' and (event['issued'] == 0) and (event['capacity'] == 1), event
assert pql('brochure', f'brochure(id:{eid},revision:1)')['brochure'] == '# Main hall'
submit(1)
submit(2)
assert len(pql('roster', f'roster(event:{eid}) {{ event }}', 'alice')['roster']) == 1
submit(3)
submit(4)
assert balances() == b and desk('rejected')['issued'] == 0
submit(5)
checknft('buyer')
assert desk('purchased')['issued'] == 1
submit(6)
assert balances() == [b[0] + 100, b[1] - 100, b[2]]
assert scan('unauthorized', 'other') == None
(R / 'old-context').write_bytes(prepared('primary'))
submit(7)
submit(8)
submit(9)
checknft('other')
assert balances() == [b[0] + 100, b[1] - 100 + 173, b[2] - 173]
submit(10)
submit(11)
checknft('buyer')
submit(12)
submit(13)
submit(15)
(R / 'context').write_bytes(prepared('returned'))
consume(2, 'stale', 'invalid entry code')
consume(4, 'expired', 'expired')
consume(5, 'invalid', 'signature|proof|claim|invalid')
consume(6, 'time', 'invalid entry code')
assert prepared('before-consume') == (R / 'context').read_bytes()
consume(7)
receipt = pql('receipt', f'receipt(event:{eid},id:{nft_id}) {{ event id scan used block }}', 'door')['receipt']
assert receipt and int(receipt['scan']) == 7 and (receipt['used'] > 0), receipt
consume(8, 'replay', 'already used')
submit(21)
print('Accepted in block', receipt['block'], flush=True)
print('Ticket lifecycle complete', tag, flush=True)
