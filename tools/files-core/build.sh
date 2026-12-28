#!/bin/sh
# Maintainer preparation only. App builds never invoke this.
set -eu
base=$(cd "$1" && pwd)
cd "$(dirname "$0")"
src=$base/packages/user/Ipfs/core
printf '%s\n' 'f02d87bc8b6934301ac0e422fd85672333be39a450c9a6358d35f85b5e730495  '"$src/src/lib.rs" | shasum -a 256 -c -
stage=$(mktemp -d "${TMPDIR:-/tmp}/files-core.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
cp lib.rs "$stage/"
sed "s#@CORE@#$src#g" Cargo.toml.in > "$stage/Cargo.toml"
if [ -f Cargo.lock ]; then
    cp Cargo.lock "$stage/"
else
    cp "$base/packages/user/Cargo.lock" "$stage/"
    cargo tree --manifest-path "$stage/Cargo.toml" --offline --target wasm32-unknown-unknown >/dev/null
    cp "$stage/Cargo.lock" .
fi
export RUSTFLAGS="--remap-path-prefix=$base=/source/psibase --remap-path-prefix=$stage=/source/handle --remap-path-prefix=$HOME/.cargo=/cargo"
cargo build --release --target wasm32-unknown-unknown --offline --locked --manifest-path "$stage/Cargo.toml"
cp "$stage/target/wasm32-unknown-unknown/release/files_handle.wasm" ../files-handle.wasm
shasum -a 256 ../files-handle.wasm
