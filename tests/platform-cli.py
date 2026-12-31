"""Exercise a split psidk installation against an independently prepared guest."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

kit, project, pool = (Path(p).resolve() for p in sys.argv[1:])
original = (project / 'platform.lock').read_bytes()
pin = json.loads(original)
cid = pin['handle']
assert len(cid) == 59 and cid.isalnum()
results = []

with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    lock = work / 'platform.lock'
    store = work / 'cache'
    env = dict(os.environ, PSIDK_HOME=str(kit), PSIDK_DEPENDENCY_CACHE=str(store))
    def run(install=False, *, error=None):
        args = ['install', work, '--source', pool] if install else ['check', work]
        p = subprocess.run([kit/'psidk', 'platform', *args], text=True, capture_output=True, env=env)
        if error:
            assert p.returncode != 0 and error in p.stderr, (error, p.stderr)
        else:
            assert p.returncode == 0 and p.stdout.strip() == cid, (p.stdout,p.stderr)
        results.append(error or args[0])
    lock.write_bytes(original)
    run(error="Missing platform")
    lock.write_text(json.dumps({**pin,'abi':'f'*64}))
    run(True,error='compiler ABI')
    lock.write_text(json.dumps({**pin,'handle':'../'+cid}))
    run(True,error='format 1')
    lock.write_bytes(original)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as e:
        list(e.map(run,[True,True]))
    run()
    folder = store / 'platforms-v1' / cid
    assert list(folder.parent.iterdir()) == [folder]
    extra = folder / 'unknown'
    extra.write_bytes(b'unexpected')
    run(error="Unexpected file")
    extra.unlink()
    abi = folder / 'abi.json'
    abi.unlink()
    abi.symlink_to(pool / cid / 'abi.json')
    run(error="link")
    abi.unlink()
    abi.write_bytes((pool / cid / 'abi.json').read_bytes())
    library = next(p for p in sorted(folder.iterdir()) if p.name.startswith('libpsibase-') or p.name == 'libpsibase.rlib')
    with library.open('r+b') as f:
        first = f.read(1)
        f.seek(0)
        f.write(bytes([first[0]^1]))
    run(error="CID mismatch")
    with library.open('r+b') as f:
        f.write(first)
    run()
    print(json.dumps({'checks':len(results),'outcomes':results,'platform':cid}))
