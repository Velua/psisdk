# PsiDE local test chain

This is the disposable deterministic browser testing host and a native
Tickets transaction oracle for Psibase becb3265e6d1c9854b3ae8d80a005c6088356b3d.
The SDK uses the same two WebAssembly binaries in PsiDE and psidk.
The interpreter runs packaged Psibase services inside a bounded Wasmi store.
It simulates account selection in test mode. It does not represent consensus,
chain authentication, economic metering or a replacement for live deployment checks.

## Rebuild

Use Rust 1.100.0 with wasm32-wasip1, the prepared source pin including psio,
a built Rust Tickets deployment with source and server files, Python 3 with
zlib 1.2.12, the matching data directory, and a
new scratch directory. Example command for a release maintainer:

    ./rebuild.sh /path/to/psibase /path/to/tickets-release /path/to/share/psibase /temporary/new-build

Build the Rust release from the pinned [Tickets](https://github.com/gofractally/tickets)
example, including its full source snapshot. The preparation step checks every
source path and digest against `native/ide-hashes.json`. It reads `tests/chain.json`
and `tests/branch.chain.json` from that snapshot and wraps the generated
`server/tickets.schema.json` for the simulator's package loader. The package
manifest independently pins the resulting schema and service modules.

The output `stage/ide/sdk` contains the two Wasm hosts. The regression scripts
come from the cached project when the SDK is packaged. The regular SDK user
needs none of these build dependencies.

## Optional native replay

Supply PSITEST pointing at the same pin's psitest-rs, PSIBASE_DATADIR
containing the pinned package registry, Binaryen 133 wasm-merge, and Python 3.
The tester uses a private in-memory chain with Minimal, AuthSig, Tokens and
Nft, followed by Tickets installation via setCode with Files' uncompressed
Brotli encoding. The oracle collects authorized and denied transactions,
state deltas, typed PQL responses and emitted event bytes. The checker is
tickets+255 and the transaction claim carries its stored code ID. AuthAny is
used for the synthetic scenario accounts. The scan proof is cryptographically
verified by the same checker module as the app.

The package manifest records exact module hashes and archive checksums.
The interpreter injects a memory export only after verifying the module bytes.
Starting database handles match the pin. The browser replay enforces checker
return bytes and the default eight-page memory limit. Browser execution
uses Wasmi fuel limits and does not implement native proof cost accounting.
Run native tests to check claim gas and admission before publication.

## Building in a different directory

Cargo assigns some sibling crates different identifiers when their absolute
paths change. The simulator build uses the recorded disambiguators in
`crate-ids.json` for those Wasm crates. The wrapper leaves the dependency
graph, feature selection, source paths and code unchanged. The native oracle
build runs without this wrapper. Check both Wasm digests against
`native/ide-hashes.json` and run the two scenario files in the installed SDK.
