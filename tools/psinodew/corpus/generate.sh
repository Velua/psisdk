#!/usr/bin/env bash
# Build the native oracle against the pinned sources without editing their workspace.
set -euo pipefail
pin=$(cd "${1:?usage: generate.sh /path/to/psibase /new/vector/directory}" && pwd)
out=${2:?A new output directory is required}
here=$(cd "$(dirname "$0")" && pwd)
ref=7bcb9f233ad3e6ac648e6627c89936587731245c
psio_source=${PSIO_SOURCE:-"$pin/external/psio"}
psio=c9504032f069cdb49c6d6b7f6cf6a7add4a0413d
test "$(git -C "$pin" rev-parse --verify "$ref^{commit}")" = "$ref" || { echo "Expected Psibase $ref" >&2; exit 1; }
test "$(git -C "$psio_source" rev-parse HEAD)" = "$psio" || { echo "Expected psio $psio under external/psio" >&2; exit 1; }
mkdir "$out"
out=$(cd "$out" && pwd)
build=$(mktemp -d "$out/.oracle.XXXXXXXX")
trap 'rm -rf "$build"' EXIT
export TMPDIR="$build"
git -C "$pin" archive "$ref" | tar -xf - -C "$build"
mkdir -p "$build/external/psio"
git -C "$psio_source" archive "$psio" | tar -xf - -C "$build/external/psio"
cd "$build/rust/node"
test_dir=psinode-native/tests/psinodew_oracle
mkdir "$test_dir"
cp -R psinode-native/tests/common "$test_dir"
cp "$here/production.rs" "$test_dir"
export PSINODE_SERVICES="$PWD/psinode-native/tests/data"
# Only the shared setup and producer from the native state delta tests.
{
    echo '#![allow(dead_code, unused_imports)]'
    sed '/^#\[test\]/,$d' psinode-native/tests/state_deltas.rs
    cat "$here/oracle.rs"
} >"$test_dir/main.rs"
cat >>psinode-native/Cargo.toml <<'MANIFEST'

[[test]]
name = "psinodew_oracle"
path = "tests/psinodew_oracle/main.rs"
harness = false
MANIFEST
cargo test --locked --offline -p psinode-native --test psinodew_oracle -- "$out"
