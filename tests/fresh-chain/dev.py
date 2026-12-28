from chain import C, R, checksite, push, query, register
import json, os, shutil, subprocess, sys
from pathlib import Path
folder = Path(sys.argv[1]).resolve()
lab = R / 'dev'
lab.mkdir(exist_ok=True)
os.chdir(lab)
checksite('devstore', folder)
shutil.copy(folder / 'source/ui/catalog.ts', 'catalog.ts')
subprocess.run(['node', C / 'catalog.mjs', 'encode'], check=True)
request = Path('query.bin').read_bytes()


def page(tag):
    return query('devstore', request, Path('answer-' + tag + '.bin'))
register('devstore', folder)
initial = page('initial')
data = dict(project='devstore', version='0.1', title='Test catalog', summary='Local fixture', license='MIT', cid='', repository='gofractally/devstore', revision='09' * 20, digest='07' * 32)
tx = push('alice', ('devstore', 'publish', data))
Path('receipt.json').write_text(json.dumps(tx, indent=2))
pub = page('published')
assert pub != initial
push('other', ('devstore', 'withdraw', dict(id=1)), deny='Only the publisher or catalog owner')
assert page('denied') == pub
push('alice', ('devstore', 'withdraw', dict(id=1)))
assert page('removed') == initial
subprocess.run(['node', C / 'catalog.mjs', 'read'], check=True)
