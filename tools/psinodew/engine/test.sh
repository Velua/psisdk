#!/usr/bin/env bash
set -euo pipefail
pin=$(cd "${1:?usage: test.sh /path/to/psibase}" && pwd)
src=$(cd "$(dirname "$0")" && pwd)
trial=$(mktemp -d "$src/.engine-test.XXXXXXXX")
trap 'rm -rf "$trial"' EXIT
mkdir -p "$trial/psizam/src"
cp -R "$pin/rust/node/psizam/src"/{admission,lib.rs} "$trial/psizam/src/"
cat > "$trial/psizam/Cargo.toml" <<'TOML'
[package]
name = "psizam"
edition = "2021"
version = "0.29.0"

[features]
default = ["engine"]
engine = []
testing = []

[dependencies]

[dev-dependencies]
wat = "=1.263.0"
serde_json = "1"
TOML
python3 "$src/prepare.py" "$pin" "$trial"
cp "$src/protocol_tests.rs" "$trial/psizam/src/engine/"
printf '\n#[cfg(test)] mod protocol_tests { include!("protocol_tests.rs"); }\n' >> "$trial/psizam/src/engine/runtime.rs"
cd "$trial/psizam"
export PSINODEW_PIN="$pin" CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$trial/target}"
cargo check --offline --target wasm32-unknown-unknown
cargo test --offline --lib engine::runtime::protocol_tests -- --nocapture
