import json, os, subprocess, time, re
from pathlib import Path
C = Path(__file__).resolve().parent
os.umask(0o077)
P = Path(os.environ['PSINET'])
pin = 'becb3265e6d1c9854b3ae8d80a005c6088356b3d'
B = P / 'psibase'
D = P / 'out/cache' / pin
cli = D / 'rust/release/psibase'
run = os.environ['run']
assert re.fullmatch('[a-z]{2}', run)
R = C / run
host = 'psidk-' + run + '.localhost'
s = R / 's'
assert s.is_socket() and (R / 'ready').is_file()
os.environ['HOME'] = str(C / 'home')
os.environ['TMPDIR'] = str(C / 'tmp')
for k in ['PSIBASE_TOKEN', 'PSIBASE_CA', 'PSINODE_URL']:
    os.environ.pop(k, None)


def get(account, path='/', data=None, expect=200):
    cmd = ['curl', '--noproxy', '*', '-sS', '--max-time', '20', '--unix-socket', s, '-w', '%{http_code}', f'http://{account}.{host}{path}']
    if data != None:
        cmd += ['-H', 'Content-Type: application/octet-stream', '--data-binary', '@-']
    value = subprocess.check_output(cmd, input=data)
    status = int(value[-3:])
    body = value[:-3]
    assert status == expect, (status, body[:220])
    return body


def call(signer, *args, data=None, deny=None):
    cmd = [cli, *args, '-a', 'http://' + host + '/', '--proxy', 'unix:' + str(s), '--sign', R / 'keys' / signer]
    p = subprocess.run(cmd, text=True, capture_output=True, input=data)
    if deny is not None:
        assert p.returncode != 0 and deny.lower() in (p.stdout + p.stderr).lower(), (p.returncode, p.stdout[-480:], p.stderr[-480:])
        print('  signed negative control:', deny, flush=True)
    elif p.returncode != 0:
        raise RuntimeError(p.stdout[-1500:] + p.stderr[-1500:])
    return p.stdout


def push(signer, *actions, deny=None):
    data = [dict(sender=signer, service=a, method=b, data=c) for a, b, c in actions]
    print(signer, *(f'{a}.{b}' for a, b, c in actions), flush=True)
    tx = call(signer, 'push', '--trace', 'json', '-', data=json.dumps(data), deny=deny)
    if deny:
        return
    return json.loads(tx)


def register(app, folder):
    schema = json.loads((folder / f'server/{app}.schema.json').read_bytes())
    assert schema['service'] == app
    push(app, ('packages', 'setSchema', dict(schema=schema)))
    for _ in range(40):
        try:
            stored = json.loads(get('packages', '/schema?service=' + app))
            if stored == schema:
                return
        except AssertionError:
            pass
        time.sleep(0.1)
    raise RuntimeError('schema mismatch')


def checksite(name, folder):
    for url in ['/', '/client/client-plugin.wasm']:
        file = folder / ('site/index.html' if url == '/' else url[1:])
        if file.is_file():
            actual = get(name, url)
            assert actual == file.read_bytes(), (url, len(actual), file.stat().st_size)
            print('HTTP 200 byte match', name, url, len(actual), flush=True)


def query(app, request, target):
    value = get(app, '/pql', request)
    target.write_bytes(value)
    print('POST /pql', len(request), 'bytes HTTP 200', len(value), 'bytes', flush=True)
    return value
