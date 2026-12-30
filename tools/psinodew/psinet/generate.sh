#!/usr/bin/env bash
# Build a native Psinet replay oracle outside the caller's Psibase checkout.
set -euo pipefail
if [[ $# != 4 ]]; then
    echo "usage: generate.sh <psibase-git> <packages-directory> <small|long|full|full-fresh> <new-output-folder>" >&2
    exit 2
fi
pin=$(cd "$1" && pwd -P)
PACKAGES=$(cd "$2" && pwd -P)
export PACKAGES
export CORPUS_KIND="$3"
out=$4
here=$(cd "$(dirname "$0")" && pwd -P)
ref=7bcb9f233ad3e6ac648e6627c89936587731245c
psio_source=${PSIO_SOURCE:-"$pin/external/psio"}
psio=c9504032f069cdb49c6d6b7f6cf6a7add4a0413d

case "$CORPUS_KIND" in
    small|long) inventory=c91c69d4344f8c5b700f04eede7514500ad6517155cfc493323ae5f9911253d1 ;;
    full|full-fresh) inventory=7901ea41fe78bae412f09e7872f337bc972c3be9c7264a60cded076a9995bdc6 ;;
    *) echo "unknown corpus '$CORPUS_KIND'" >&2; exit 2 ;;
esac
# A new trusted inventory creates a new chain, with a different reference.
export INDEX_SHA256=${PSINODEW_PACKAGE_INDEX_SHA256:-$inventory}
[[ "$INDEX_SHA256" =~ ^[a-f0-9]{64}$ ]] || { echo "Expected a lowercase SHA-256" >&2; exit 2; }
[[ -r "$PACKAGES/index.json" ]] || { echo "Expected packages/index.json" >&2; exit 2; }
git -C "$pin" cat-file -e "$ref^{commit}"
git -C "$psio_source" cat-file -e "$psio^{commit}"
mkdir "$out"
out=$(cd "$out" && pwd -P)
build=$(mktemp -d "$out/.native.XXXXXXXX")
trap 'rm -rf "$build"' EXIT
export TMPDIR="$build"
git -C "$pin" archive "$ref" | tar -xf - -C "$build"
mkdir -p "$build/external/psio"
git -C "$psio_source" archive "$psio" | tar -xf - -C "$build/external/psio"

cd "$build/rust/node"
test_dir=psinode-native/tests/psinet_real
mkdir "$test_dir"
cp -R psinode-native/tests/common "$here/witness" "$test_dir"
cp "$here/main.rs" "$here/production.rs" "$test_dir"
cat >>psinode-native/Cargo.toml <<'MANIFEST'

[[test]]
name = "psinet_real"
path = "tests/psinet_real/main.rs"
harness = false
MANIFEST
cargo test --locked --offline -p psinode-native --test psinet_real -- "$build/result"
mv "$build"/result/* "$out/"
