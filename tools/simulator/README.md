# PsiDE local test chain

This is the disposable deterministic browser testing host and a native
Tickets transaction oracle for Psibase becb3265e6d1c9854b3ae8d80a005c6088356b3d.
Projects supply independently pinned simulator inputs for PsiDE and psidk.
The interpreter runs packaged Psibase services inside a bounded Wasmi store.
It simulates account selection in test mode. It does not represent consensus,
chain authentication, economic metering or a replacement for live deployment checks.

## Rebuild

This maintainer recipe reproduces a **specific recorded Tickets scenario**. Use Rust 1.100.0 with wasm32-wasip1, the prepared source pin including psio, a Rust Tickets release with the full source and server folders, Python 3 with zlib 1.2.12, Node 22.13 or newer, the matching data directory and a new scratch directory.

The fifth argument is the Files CID of the reviewed project source folder. Obtain the trusted value from the fixture producer independently of the deployment. For the scenario in this checkout, the [Tickets source revision](https://github.com/gofractally/tickets/tree/761e346ae51bcd6f3360cd80129ebc970bf1ea55) has the following CID.

```sh
source_cid=bafybeihlgcixhbd3cdevq7z6kmn5rubmec62yph7vcrpai3entup5vhpoi
./rebuild.sh /path/to/psibase /path/to/tickets-release /path/to/share/psibase /temporary/new-build "$source_cid"
```

The preparation step verifies the complete source folder before using its files. It reads `tests/chain.json` and `tests/branch.chain.json` from that snapshot and wraps `server/tickets.schema.json` for the simulator’s package loader. The package manifest independently pins the resulting schema and service modules. A new application or version needs updated fixture data and an independent comparison with a native replay.

The output `stage/ide/sdk` contains the two Wasm hosts. Export the test chain and debugger as project inputs pinned by folder CID. An application developer opening the materialized project needs none of these maintainer build dependencies.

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
build runs without this wrapper. Compare the produced files with the reviewed fixtures, then run the materialized project’s two scenario files in both clients.
