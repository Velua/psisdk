#!/usr/bin/env bash
# Use a NEW private instance. Never launch against a pre-existing chain or keys.
set -euo pipefail
umask 077
if [[ $# != 4 ]]; then
    echo 'usage: run.sh <psinodew tools dir> <psibase git> <psinet packages> <new absolute instance path>' >&2
    exit 2
fi
here=$(cd "$(dirname "$0")" && pwd -P)
sdk=$(cd "$1" && pwd -P)
command -v wat2wasm >/dev/null
[[ $4 = /* && ! -e $4 && ! -L $4 ]]
PSINODEW_MESH=0 bash "$sdk/live/node/prepare.sh" "$2" "$3" "$4"
cd "$4"
cp "$here/fill.json" run/fill.json
wat2wasm "$here/fill.wat" -o run/fill.wasm
# The stock launcher clears its environment. Pass the stock test option
# explicitly in the private copy, leaving the source runner unchanged.
python3 - <<'PY'
from pathlib import Path
launcher = Path('tools/start.sh').read_text()
marker = "PSINODE_RS_STATE_DELTA_SLOWEST_RATE='1'"
if launcher.count(marker) != 1:
    raise SystemExit("Unexpected launcher")
Path("tools/start-large.sh").write_text(launcher.replace(
    marker, marker + ", PSINODE_RS_STATE_DELTA_MERGE='64,1,100000000'"))
PY
bash tools/start-large.sh
trap 'bash tools/stop.sh' ERR
bash tools/boot.sh >run/boot.status
bash tools/check.sh >run/check.log
python3 -Bu "$here/populate.py"
python3 -Bu "$here/capture.py" "$sdk" capture
trap - ERR
echo "Run (cd '$4' && bash tools/stop.sh) to stop this private node"
