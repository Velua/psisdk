#!/bin/sh
# Maintenance only. Application builds use the precompiled module.
set -eu
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="$PWD/target"
export CARGO_ENCODED_RUSTFLAGS="$(printf '%s\037%s' "--remap-path-prefix=$PWD=/reader" "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo")"
cargo +1.100.0 build --frozen --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/app_reader_preview.wasm ../../ide/reader.wasm
chmod 644 ../../ide/reader.wasm
shasum -a 256 ../../ide/reader.wasm
