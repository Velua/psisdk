#!/bin/sh
# Maintainer recipe. Inputs are a prepared psinet source pin, a prebuilt
# Rust Tickets deployment folder and an empty private output directory.
# No writes to the supplied SDK, chain or source checkout.
set -eu
if [ "$#" != 4 ]; then
    echo "usage: $0 PIN_SOURCE TICKETS_DEPLOYMENT PSIBASE_DATA_DIR SCRATCH" >&2; exit 2
fi
src=$(cd "$1" && pwd -P)
app=$(cd "$2" && pwd -P)
here=$(cd "$(dirname "$0")" && pwd -P)
export PSIBASE_DATADIR=$(cd "$3" && pwd -P)
mkdir "$4"
root=$(cd "$4" && pwd -P)
cd "$root"
user=trial/demo/packages/user
host="$user/PsiDE/test-chain"
tickets="$user/Tickets"
mkdir -p "$host/src" "$tickets" trial/demo/external stage/ide/sdk stage/ide/examples/tickets/tests
cp -R "$src/rust" trial/demo/
cp -R "$src/external/psio" trial/demo/external/
cp -R "$src/packages/system" trial/demo/packages/
cp -R "$src/packages/user/Ipfs" "$user/"
cp "$here/Cargo.toml" "$here/Cargo.lock" "$user/"
cp "$here/src/Cargo.toml" "$host/"
cp "$here/src/"*.rs "$host/src/"
cp -R "$here/kit" "$host/"
python3 "$here/prepare.py" "$host/kit" "$PSIBASE_DATADIR/packages" "$app" "$root/header.json"
cp -R "$app/source/core" "$app/source/shared" "$app/source/client" "$tickets/"
sed '/^psibase-user-workspace-hack.workspace/d' "$tickets/core/Cargo.toml" > core.toml
mv core.toml "$tickets/core/Cargo.toml"
mkdir -p "$tickets/service" "$tickets/services" "$tickets/tests/input"
cp "$here/native/service.toml" "$tickets/service/Cargo.toml"
cp -R "$app/source/services/" "$tickets/services/"
cp "$here/native/generate.rs" "$tickets/tests/"
cp "$app/server/"*.wasm "$tickets/tests/input/"
sed '/^fn ask(/,$d' "$app/source/tests/tickets.rs" > "$tickets/tests/tickets.rs"
cat >>"$tickets/tests/tickets.rs" <<'RS'
#[path="../client/tickets_pass.rs"]
mod pass;
#[path="generate.rs"]
mod scenario;
RS
# Local diagnostics should contain only virtual paths. Match the original
# workspace layout because Rust messages include source locations.
export CARGO_TARGET_DIR="$root/trial/target"
export RUSTFLAGS="--remap-path-prefix=$HOME/.cargo=/cargo --remap-path-prefix=$HOME/.rustup=/rustup --remap-path-prefix=$HOME=/local --remap-path-prefix=$root=/src"
export RUSTC_WRAPPER="$here/rustc-id.py"
cd "$user"
out="$root/stage/ide"
run="$CARGO_TARGET_DIR/wasm32-wasip1/release"
cargo build --locked --target wasm32-wasip1 --release -p pside-test-chain --features live --lib
cp "$run/pside_test_chain.wasm" "$out/sdk/test-chain.wasm"
cargo build --locked --target wasm32-wasip1 --release -p pside-test-chain --features debug-hooks --lib
cp "$run/pside_test_chain.wasm" "$out/sdk/debug-service.wasm"
cp PsiDE/test-chain/kit/chain.json PsiDE/test-chain/kit/branch.chain.json "$out/examples/tickets/tests"
unset RUSTC_WRAPPER
if [ -n "${PSITEST:-}" ]; then
    : "${PSIBASE_DATADIR:?need the pinned package registry}"
    cargo test --no-run --locked --target wasm32-wasip1 --release -p tickets --lib
    wasm-merge "$run"/build/tickets/*/out/tickets-*.wasm env --all-features --disable-compact-imports -o "$root/replay.wasm"
    PSIDE_TEST_HEADER="$root/header.json" "$PSITEST" "$root/replay.wasm" pside_scenario --nocapture > "$root/psitest.log" 2>&1
    python3 "$here/native/check.py" "$root/psitest.log" "$here/kit"
fi
