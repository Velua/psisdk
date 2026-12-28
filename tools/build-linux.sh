#!/usr/bin/env bash
# Build the generic terminal and its Vault and Supervisor separately from the SDK data packs.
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
# Match the source layout and service schema read by the pinned CLI.
snapshot psibase becb3265e6d1c9854b3ae8d80a005c6088356b3d '' \
    rust packages/user/Ipfs/core packages/user/Cargo.lock \
    packages/system/AuthSig/schema.bin packages/system/VirtualServer/cli-view/Cargo.lock \
    doc/consensus
snapshot psio c9504032f069cdb49c6d6b7f6cf6a7add4a0413d external/psio/ rust
export RUSTUP_TOOLCHAIN=1.100.0
export SOURCE_DATE_EPOCH=946684800 LC_ALL=C TZ=UTC CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-6}"
# Rust applies the last matching prefix. Map the project after HOME.
export RUSTFLAGS="--remap-path-prefix=$HOME=/build --remap-path-prefix=$HOME/.cargo=/cargo --remap-path-prefix=$HOME/.rustup=/rustup --remap-path-prefix=$PWD=/src -Cstrip=symbols"
export CFLAGS="-ffile-prefix-map=$HOME=/build -ffile-prefix-map=$PWD=/src"
export CXXFLAGS="$CFLAGS"
export CARGO_TARGET_DIR="$PWD/target"
export CLPSI_HOME="$PWD/temp-cli" CLPSI_PASSPHRASE_STORE=file
cargo build --locked --release -p clpsi --bin clpsi --manifest-path rust/Cargo.toml
cargo build --locked --release -p psibase_vault -p psibase_broker --target wasm32-unknown-unknown --manifest-path rust/Cargo.toml
mkdir -p bin
cp target/release/clpsi bin/
cp target/wasm32-unknown-unknown/release/psibase_vault.wasm bin/vault.wasm
cp target/wasm32-unknown-unknown/release/psibase_broker.wasm bin/supervisor.wasm
sha256sum bin/clpsi bin/vault.wasm bin/supervisor.wasm
bin/clpsi --version
bin/clpsi checkers --help
cargo test --locked --release -p clpsi --test checkers_command --manifest-path rust/Cargo.toml
