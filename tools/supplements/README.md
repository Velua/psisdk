# Prepared Rust dependencies for the units profile

This maintainer fixture builds the libraries listed in `Cargo.toml` for the
SDK's `wasm32-wasip1` target. Application builds use the prepared libraries
offline. They do not run this fixture or install its host tools.

## Reproduce the supplement

Start with the unpacked base SDK, before adding these libraries. It must have
the compiler and dependency digests listed in `recipe.json` under
`ide/sdk/rust` and `ide/sdk/cargo`. Use a local Cargo cache containing the
`.crate` archives pinned in `Cargo.lock`. For a new cache, a maintainer can
populate it from this directory with `cargo +1.100.0 fetch --locked`.

The tested preparation environment used Python 3.14.4, Node 25.9.0, Cargo
1.100.0 via rustup with the wasm32-wasip1 target, LLVM 22.1.2 and WASI libc 32.
Set `BASE_SDK`, `LLVM_BIN`, `WASI_SYSROOT` and a fresh output path `OUT`, then
run in this directory.

```sh
CACHE="${CARGO_HOME:-$HOME/.cargo}/registry/cache/index.crates.io-1949cf8c6b5b557f"
python3 prepare.py --sdk "$BASE_SDK" --cache "$CACHE" \
  --llvm "$LLVM_BIN" --sysroot "$WASI_SYSROOT" --out "$OUT"
node --stack-size=12288 check.mjs "$BASE_SDK" "$OUT"
```

The preparation step extracts the pinned source archives in a temporary tree.
It runs Cargo with `--frozen` on this reviewed fixture. Cargo executes dependency
build scripts on the host, so only use this step with reviewed inputs in a build
environment. The generated Rust source and WASI static archives must match
the digests in `recipe.json`. A different LLVM or sysroot can change these
archives and cause preparation to stop.

The SDK's own `rustc.wasm` compiles every distributed Rust library and proc
macro with fixed virtual paths. The reviewed recipe records direct and
transitive crate names, features, cfg flags, aliases and generated inputs.
Only libraries required to consume the direct bindings enter the supplement.
Five build-only helper libraries are linked into the proc macros and omitted.

## Validate and integrate

A complete preparation writes `manifest.json` and 52 content-addressed files
in `files/`. The manifest maps the ten direct Rust symbols to their filenames,
versions and enabled features. The units packager merges these bindings with
the base dependency graph. Only the prepared files and their manifest are
needed for that step.

`check.mjs` checks the reviewed manifest, paths and payload hashes, compiles
`probe.rs` against exactly the base graph plus the supplement, compares its
Wasm digest and runs it. The probe exercises every binding and checks that
Bitcoin and secp256k1 resolve to interoperable types.

For diagnosis, add one or more `--crate` arguments to `prepare.py`, using the
Rust symbol names in `recipe.json` such as `pulldown_cmark`. The resulting
subset cannot pass the complete release check. After any dependency change,
review the locked sources, feature graph, compiler inputs and build scripts,
reproduce in separate clean output folders and review both digests before
updating the reference checks.
