# Rust chain tests in the SDK sandbox

The SDK test compiler builds a private copy of the project’s pinned browser simulator when a Rust service test requests the chain. The deployed service and query modules are its inputs. Each test runs in a fresh Wasm instance with its own database and block clock. A plain Rust test can run without a chain.

## Run a service suite

Open [Psi](https://github.com/gofractally/psi) in PsiDE and choose **Tests → Run all**, or run `psidk test .` in the checkout. Both commands require the units profile and a browser. The CLI uses Chrome or Chromium in a temporary profile. Select **Discover** or use `psidk test . --list` to see the Rust cases without compiling. For one case, copy its exact suite and case names.

```sh
psidk test . --suite 'Rust · psi' --case 'tests.rs › bonds_are_taken_as_tokens_and_redeemed_one_for_one'
```

Declare the targets in `tests/suite.json` alongside the existing browser entry.

```json
{
  "entry": "tests/web.ts",
  "html": "site/index.html",
  "rustTests": {
    "crates": ["psi-core", "psi"],
    "packages": ["Tokens", "Psi"],
    "startBlock": 0
  }
}
```

* Use the Cargo package name of each library or service already declared by the project. Put ordinary zero-argument `#[test]` functions under its `src/`. The current host supports the Tokens package followed by the project's own service. Package names must match the test annotation. The block clock accepts a tick or zero for the first tick after the fixture.
* Service tests use `#[psibase::test_case(packages("Tokens", "Psi"))]` and the signature `fn example(chain: psibase::Chain) -> Result<(), psibase::Error>`. The runner generates a disposable entry point for each test. It leaves the original body and production service unchanged. A separate test build uses `cfg(test)` and `cfg(pside_test)`. The mounted release is available for package assertions with `include_bytes!` and `include_str!`.
* Prepared dev-dependencies use simple version strings under `[dev-dependencies]`. Build scripts, extra host programs, ignored cases and expected panics are unsupported. Use the standard browser report from the entry module. Rust cases appear as additional suites. Do not combine `rustTests` with a separate worker or artifact list.
* A fresh build precedes execution, including a filtered Rust run. Reusing the editor's compiled test bundle still starts each chain from scratch. Service modules come from the unmodified checkout and the SDK. Only the test guest receives generated exports.

## Refresh the source bundle

The IDE and CLI use the same JavaScript adapter. Checking that adapter alone does not read any application sources.

```sh
python3 tools/simulator/test-host/stage.py native/src/browser_cmd/tests/test-chain.mjs --check
```

For the Rust host use Python 3.11 or later, Git and a Psinet checkout with its pinned submodules available locally. Run from the SDK repository root. Choose a new directory for the export. The second command checks it without writing.

```sh
python3 tools/simulator/test-host/stage.py native/src/browser_cmd/tests/test-chain.mjs \
  --psinet "$PSINET" --export "$HOST_DIRECTORY"
python3 tools/simulator/test-host/stage.py native/src/browser_cmd/tests/test-chain.mjs \
  --psinet "$PSINET" --export "$HOST_DIRECTORY" --check
```

The pinned [PsiDE simulator](https://github.com/gofractally/pside/tree/main/test-chain) supplies the service VM, database, metering, schema packer, kit loader, transaction processing, event stamping and PQL reader. The generator reads the actual Git tree named by Psinet's `formula.toml`. It takes Psibase from `psibase.lock` and psio from that revision's `libraries/psibase/kit.toml`. No working files from either repository are used. Use `--pside PATH` and `--psibase PATH` for separate local repositories containing those commits. A release rehearsal may pass `--pside-pin FULL_COMMIT` explicitly. The generator prints the exact revisions.

The source export includes input digests and the MIT notice. In its format 1 inventory, `tools/simulator/src/NAME` labels the pinned PsiDE file `test-chain/src/NAME`. These are logical digest keys. Only the tester adapter is maintained in the SDK. The main [license](../../../LICENSE) applies. Platform and dependency sources retain the terms in [the notices](../../../NOTICE.md).

Pin the exported source directory under `inputs/test-host` and its matching service fixtures under `inputs/test-chain-kit` by Files CID in `dependencies.lock`. The compiler checks the requested package list against `fixture.json`, mounts the verified fixtures under `kit/` and builds the source in a separate workspace. Only the SDK supplies the JavaScript adapter. The Rust tester wrapper starts the chain with `Chain::new()`, then `chain.start_block_at(BlockTime::from_ticks(0))`. Zero means one tick after the fixture. The standard constructor alone has no cached head time.

Use `testerGlue` as a module in the test sandbox. Import its `instantiateReactor`, pass the guest module and a record containing the compiled test host module, service bytes, query bytes and account. Invoke `runTest(symbol)` for one zero-argument export. Create a new reactor for each test. The host and guest have separate memory. The worker running the guest still needs a wall-clock timeout because service fuel limits apply only inside the simulator.

## What the host exercises

* The real pinned Accounts, AuthAny, Transact and Tokens Wasms initialize a disposable test ledger. Accounts has AuthAny authority here so tests can create users. No issuer balances are preloaded.
* SignedTransaction inputs, transaction results, database lookups, emitted events and HTTP replies use the pinned PSSZ types. The simulator executes actions with rollback and advances blocks. HTTP reads run on a private fork against the compiled query service. Text GraphQL uses its published PQL schema.
* `Chain::login` selects a test audience restricted to the current application and a fixture account using AuthAny. Its marker exists only in that chain. The adapter checks the local startup handshake and denies other subjective writes.
* Unsupported imports and operations fail explicitly. No host files, environment variables, process creation, network access or real signing credentials are exposed. The adapter supports one chain at a time. Production authentication, package installation, Files and App Store behavior, proof verification, full consensus and trace fidelity need separate native integration tests.

## Maintainer checks

Use the compiled host, fixture, service pair and optional test reactors. A matching `.wasm.json` roster must accompany each reactor. The smoke checks compare the derived block clock to the fixture, check bounded reads and isolation, then execute every declared export.

```sh
node tools/simulator/test-host/check.mjs HOST.wasm NATIVE.json ACCOUNT SERVICE.wasm QUERY.wasm REACTOR.wasm
```
