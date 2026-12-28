#!/usr/bin/env bash
# Build the generic terminal and its Vault separately from the SDK data packs.
# Requires git, gcc, g++, pkg-config, Rust 1.100.0 and wasm32-unknown-unknown.
set -euo pipefail
[[ $(uname -sm) == "Linux x86_64" ]] || { echo "Expected Linux x86_64" >&2; exit 1; }
mkdir "${1:?pass a new directory for the build}"
cd "$1"
export GIT_TERMINAL_PROMPT=0
snapshot() {
    local project=$1 revision=$2 prefix=$3
    shift 3
    local cache=.git-$project
    git init --bare -q "$cache"
    git -C "$cache" fetch -q --depth=1 --no-tags "https://github.com/gofractally/$project.git" "$revision"
    test "$(git -C "$cache" rev-parse FETCH_HEAD)" = "$revision"
    git -C "$cache" archive --prefix="$prefix" "$revision" -- "$@" | tar xf -
}
snapshot psibase c5d328851e9a617d3a70ddd4302b2c1e926b5b66 '' rust packages/user/Ipfs/core doc/consensus
snapshot psio c9504032f069cdb49c6d6b7f6cf6a7add4a0413d external/psio/ rust
# Cargo uses the absolute path of out-of-workspace path dependencies in
# package IDs. Keep psio under the workspace and change only the relative
# Cargo paths. Do not change any Rust source or the locked dependency graph.
mkdir rust/psio-inputs
cp -R external/psio/rust/{psio,psio-macros,psio-pql-macros} rust/psio-inputs/
sed -i -e 's|^exclude = \["node"\]|exclude = ["node", "psio-inputs"]|' rust/Cargo.toml
find rust -name Cargo.toml -type f -exec sed -i 's|\.\./external/psio/rust/|psio-inputs/|g' {} +
export RUSTUP_TOOLCHAIN=1.100.0
export SOURCE_DATE_EPOCH=946684800 LC_ALL=C TZ=UTC CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}"
export RUSTFLAGS="--remap-path-prefix=$PWD=/src --remap-path-prefix=$HOME/.cargo=/cargo --remap-path-prefix=$HOME/.rustup=/rustup -Cstrip=symbols"
export CFLAGS="-ffile-prefix-map=$PWD=/src -ffile-prefix-map=$HOME=/build"
export CXXFLAGS="$CFLAGS"
export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked --release -p clpsi --bin clpsi --manifest-path rust/Cargo.toml
cargo build --locked --release -p psibase_vault --target wasm32-unknown-unknown --manifest-path rust/Cargo.toml
mkdir -p bin
cp target/release/clpsi bin/
cp target/wasm32-unknown-unknown/release/psibase_vault.wasm bin/vault.wasm
sha256sum bin/clpsi bin/vault.wasm
bin/clpsi --version
bin/clpsi --help
