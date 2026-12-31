#!/bin/sh
# Builds Psibase's reader of app.toml as the module this SDK carries, and says
# whether ide/reader.wasm is those bytes.
#
#     module.sh <psibase checkout> <folder for what is built> [--write]
#
# The build is Psibase's own (rust/app-reader/module.sh): it fetches nothing,
# holds the module to no import and the five exports, and prints its sha256.
# With --write the module that was built replaces ide/reader.wasm.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
psibase=${1:?usage: module.sh <psibase checkout> <folder for what is built> [--write]}
built=${2:?usage: module.sh <psibase checkout> <folder for what is built> [--write]}
carried="$here/../../ide/reader.wasm"
RUSTUP_TOOLCHAIN=1.100.0 sh "$psibase/rust/app-reader/module.sh" "$built"
module="$built/wasm32-unknown-unknown/release/app_reader.wasm"
echo "psibase: $(git -C "$psibase" rev-parse HEAD)"
if cmp -s "$module" "$carried"; then
    echo "ide/reader.wasm is the module that was built"
elif [ "${3:-}" = --write ]; then
    cp "$module" "$carried"
    chmod 644 "$carried"
    echo "ide/reader.wasm is replaced by the module that was built"
else
    echo "ide/reader.wasm is NOT the module that was built (--write replaces it)"
    exit 1
fi
