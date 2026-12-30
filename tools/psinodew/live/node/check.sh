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
bash tools/get.sh state-delta/2 >run/proof/00000002.delta
bash tools/get.sh state-checksum >run/proof/checksum.json
bash tools/get.sh status >run/proof/status.json
cd run/proof
"$base/scratch/target/debug/psinodew-check" >trust.tmp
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
