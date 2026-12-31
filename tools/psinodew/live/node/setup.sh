#!/usr/bin/env bash
# Prepare a throwaway network in a new directory. Neither key authorizes
# anything outside this test chain. Neither leaves this instance.
set -euo pipefail
umask 077
base=$(pwd -P)
mkdir -m 700 run run/chain
mkdir -p run/{home,proof,tmp}
chmod 700 run
cli="$base/kit/psibase"
for role in producer account; do
  env -i PATH="$PATH" HOME="$base/run/home" TMPDIR="$base/run/tmp" "$cli" key generate --type k1 -o "run/$role.key" >/dev/null
  env -i PATH="$PATH" HOME="$base/run/home" TMPDIR="$base/run/tmp" "$cli" key show "run/$role.key" >"run/$role.pub"
done
# Avoid putting a secret on the command line. Both files are owner-only.
{ printf 'key = '; cat run/producer.key; printf '\n'; } >run/chain/config
python3 - <<'PY'
import base64,json,hashlib,os,pathlib,zipfile
d=pathlib.Path('kit/share/psibase/packages')
digest=lambda data:hashlib.sha256(data).hexdigest()
entries=(d/'index.json').read_bytes()
# The set is named by its index digest: the recorded development inventory, or
# the one the caller states in PSINODEW_INDEX_SHA256 (for a set Psinet's own
# build assembled: `setIndexSha256` of its out/playground-build.json).
named=os.environ.get('PSINODEW_INDEX_SHA256') or '7901ea41fe78bae412f09e7872f337bc972c3be9c7264a60cded076a9995bdc6'
if digest(entries)!=named:
 raise SystemExit("The package index is not the one named ("+named[:12]+")")
for item in json.loads(entries):
 f=d/item['file']
 if f.is_symlink() or digest(f.read_bytes())!=item['sha256'] or item['name']=='AuthAny':
  raise SystemExit('Unexpected boot package')
proof=pathlib.Path('run/proof')
proof.joinpath('checker.wasm').write_bytes(zipfile.ZipFile(d/'VerifyK1.psi').read('service/verify-k1.wasm'))
public=pathlib.Path('run/producer.pub').read_bytes().splitlines()
if public[0]!=b'-----BEGIN PUBLIC KEY-----':
 raise SystemExit('Expected producer public key')
proof.joinpath('producer.spki').write_bytes(base64.b64decode(b''.join(public[1:-1]),validate=True))
PY
