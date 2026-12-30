#!/usr/bin/env bash
# Build-time tools only. The resulting local file requires a browser.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source=$(cd "${1:?path to psibase}" && pwd)
out=${2:?use a new output directory}
mkdir -p "$out"
out=$(cd "$out" && pwd)
stage="$out/stage"
python3 "$here/prepare.py" "$source" "$stage"
cd "$stage"
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$stage=/psinodew"$'\x1f'"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
cargo +1.100.0 build --locked --offline --release --target wasm32-unknown-unknown -p psinodew -j "${JOBS:-4}"
BINARYEN_CORES=2 python3 "$here/link.py" target/wasm32-unknown-unknown/release/psinodew.wasm "$out/psinodew.wasm"
python3 "$here/package.py" "$out"
