#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(pwd -P)
for n in {1..120}; do
    if bash tools/get.sh state-delta/6/signed-header >/dev/null 2>&1; then break; fi
    sleep 1
done
for n in {2..6}; do
    printf -v name '%08d' "$n"
    bash tools/get.sh "state-delta/$n/signed-block" > "run/proof/$name.pssz"
    bash tools/get.sh "state-delta/$n/signed-header" > "run/proof/$name.signed-header"
done
bash tools/get.sh state-delta/2/signed-headers/5 >run/proof/range.pssz
# Block 2's own delta is kept for the native replay check (verify-native.mjs).
# A long boot under the large capture's merge setting has already folded it
# into a merged file, and the node then answers 404: the large capture does
# not read it, so its absence is said and is not a failure.
if ! bash tools/get.sh state-delta/2 >run/proof/00000002.delta; then
    rm run/proof/00000002.delta
    echo 'block 2 has no delta file of its own any more (merged)' >&2
fi
bash tools/get.sh state-checksum >run/proof/checksum.json
bash tools/get.sh status >run/proof/status.json
cd run/proof
"$base/scratch/bin/psinodew-check" >trust.tmp
if [[ -e trust.json ]]; then
    cmp trust.json trust.tmp
    rm trust.tmp
else
    mv trust.tmp trust.json
fi
cat trust.json
python3 - <<'PY'
import json
with open("trust.json") as f:
    row=json.load(f)
with open("pin.json","w") as f:
    print(json.dumps({k:row[k] for k in ("chainId","policy")}),file=f)
PY
