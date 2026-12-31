# PsiSDK

Build the same Psibase app in [PsiDE](ide) and from a terminal. The native Rust command installs the pinned SDK, creates projects, schedules parallel compiler jobs and verifies release bundles offline. **Build and verify offline without installing Node.js, Python, Cargo or LLVM.** Reading a live App Store requires network access and may require sign-in.

## Which command should I use?

Use **psidk** for projects on your computer. The canonical executable lives in [native](native). It includes SDK management, release verification, testing, debugging, agent tools and deployment previews.

Use **clpsi** to call a network account’s client plugin and terminal view. Use `clpsi checkers --help` to inspect the client’s checker commands. The [generic client](https://github.com/gofractally/psibase/tree/7bcb9f233ad3e6ac648e6627c89936587731245c/rust/clpsi) gives no account a built-in host program. Plugin preflight checks inspect inputs. To prove a release matches its sources, run `psidk verify` or use **Verify** in PsiDE.

## Local Psinet candidate

This kit holds the compiler, the standard library and the outside libraries an app may link. It holds no library of Psibase: the platform a network selects supplies them all, built from that network's Psibase commit. The version is a local name that identifies the expected packs. There is no public release at that version, and the download links further down are those of the last preview. Use the four accompanying archives and install offline.

```sh
./psidk install --sdk all --offline "$PWD" --dest ../kit
../kit/psidk doctor
```

An application's Rust code links the platform, so install the exact Files CID named by the project’s `platform.lock`. From the directory containing the four archives and the separate `platform` directory, run the following commands.

```sh
../kit/psidk platform install devstore --source platform
../kit/psidk platform check devstore
../kit/psidk build devstore --out ../devstore-release --profile release --clean
../kit/psidk verify ../devstore-release --report json
```

See Psinet’s `tools/platform` for the recipe that builds a platform. Live network operations in this guide are separate from the offline installation.

## Verify a live App Store listing

Put the matching clpsi client and psidk on your PATH, or keep the executables in the same directory. Keep `vault.wasm` and `supervisor.wasm` beside `clpsi`. If you already use clpsi, your active login is enough.

```sh
psidk verify @tickets
```

**First use.** Enter the network's HTTPS address if asked. If the network requires a login, confirm that psidk should open clpsi. Choose **Sign in** and follow the prompts. For a browser account, approve the connection in Vault. Wait for **Your apps** in the terminal and press **Ctrl-Q**. Verification resumes automatically. An expired session can be renewed once with clpsi. A permission refusal does not trigger a login loop.

**Network selection.** `clpsi whoami` shows the primary network first. To read a different network, use `psidk -a https://network.example verify @tickets`. In both commands `-a` is short for `--api`, the network API address. In psidk `--network` is also accepted. The command only uses a saved login for the matching HTTPS origin. It checks the chain ID before sending the saved token. If the chain was reset, confirm its new identity and sign in again through clpsi.

For a local development network, you can sign in once with `clpsi -a https://network.example --ca /absolute/path/to/issuer.pem`. Alternatively, add `--ca /absolute/path/to/issuer.pem` to your first psidk verification. Subsequent commands reuse the saved TLS and proxy settings. Use the same `CLPSI_HOME` for both tools if you customize it.

**Automation.** With redirected streams or CI set, the command fails with sign-in instructions if access is required. Use a private pre-signed-in clpsi home and `psidk verify @tickets --report json`, or supply a separate automation token through `PSIBASE_TOKEN` with both `-a URL` and `--use-login`. Keep credentials out of command arguments. Public listings can still be read anonymously.

- The command reads the chain ID and checks the network lock for the selected project. Discovery with `doctor` checks the four standard application locks. The units and self-hosting locks are checked only for projects that use them. An unknown profile stops the operation. A matching release downloads its pinned packs from GitHub once, verifies their lengths, SHA-256 digests and extracted inventory, and stores them under the user cache. Network credentials are never sent to GitHub. Two networks with the same SDK can reuse these inputs.
- Verification reads the listing, checks the content IDs of the Files package, confirms the chain ID and rebuilds the included source from scratch. The JSON report identifies the chain, package CID, bundle fingerprint and file comparisons. This checks the release reported by the selected endpoint. It does not authenticate block finality.
- For offline work, `./psidk -a https://network.example doctor` fetches just the SDK. Later, omit the network options for local work such as `./psidk new sample --account sample`, `./psidk build sample --out release` and `./psidk verify release`. The managed SDK shares the private cache base selected by `WASM_TOOLKIT_CACHE_DIR`. A manual installation or `PSIDK_HOME` takes precedence.

## Manual installation

Run these commands from the extracted directory.

```sh
./psidk install --sdk all --offline "$PWD" --dest sdk
./sdk/psidk new sample --account sample --template rust
./sdk/psidk build sample --out release --zip sample.zip -j 3
./sdk/psidk verify sample.zip --report json
./sdk/psidk web
```

Open the loopback URL printed by the last command. The default is `http://127.0.0.1:4184/`. If that port is busy, choose a free one with `psidk web --port 4185` and reuse it on future launches. Each browser profile and origin has its own project and dependency storage. Use `--port 0` for a temporary port. Use the editor to open the project folder, build the app or run browser tests. Stop the local server with Ctrl+C. Signing and deployment are disabled on this loopback site. WebKit defaults to one compiler worker to keep repeated builds and clean verification within its memory budget. You can override the worker count in the editor.

New projects start from the included React, Rust or C++ scaffolds. For a complete app, open a checkout such as [Tickets](https://github.com/gofractally/tickets). Use a revision that targets the installed SDK. Each project pins its own provider contracts, libraries and runtime assets in `dependencies.lock`. See [provider packages](tools/prepared-dependencies.md).

### Select the network platform

Cargo and Units projects pin two Rust libraries separately in `platform.lock`. Get the corresponding Files folder from the network maintainer and keep it at `CACHE/<CID>/`. Use `psidk platform install source --source CACHE` and `psidk platform check source`. A local `psidk deps fetch source --source CACHE` also installs a missing platform. GitHub and Files provider fetches do not implicitly download a new compiler platform. In PsiDE, use **Dependencies → Choose platform folder**, or let the local editor read an installed copy.

A project with Rust tests pins the network's tester the same way, in `tester.lock`: keep its Files folder at `CACHE/<CID>/` and use `psidk tester install source --source CACHE` and `psidk tester check source`.

A network's own PsiDE, the page at `pside.<network>`, needs neither step where the network holds the two folders: it reads each from that network's file store by its CID, checks it against the project's lock and keeps it in the browser. Where the network does not hold a folder, the build or the test run says so, and the folder can be chosen under **Dependencies**.

The [platform selection guide](tools/prepared-dependencies.md#rust-platform-selection) explains how the compiler verifies the libraries. Changing a compatible platform lock leaves the SDK unchanged. Check that app code, chain fixtures and the target network agree on the transaction format before deploying.

### Restore a project from its repositories

Check the SDK version in `pside.lock` and inspect `dependencies.lock`. The latter pins the exact Files folder CID of each provider export. Public projects can also name immutable GitHub locations. For a checkout with those locations, run the following from its parent directory.

```sh
psidk deps fetch source --github
psidk deps check source
psidk build source --out release
psidk verify release
```

Use `--source CACHE` to read `CACHE/<CID>/` offline or `--network URL` for Files. In PsiDE, open **Dependencies** to restore missing packages. Standalone `psidk web` defaults to local resources. Start it with `--github` for public GitHub reads or `--network URL` for a specific Files origin. These options enable fetches only when you request them.

The resolver checks the root lock, provider directory and embedded starters together. It rejects changed, partial or unpinned packages before accepting a new dependency set. It never follows a lock supplied by a downloaded dependency. A CID verifies bytes. Review the publisher and the chosen pin before trusting a new dependency. Use `psidk deps check source --network URL` to compare with the actual deployment.

Projects may mount source folders at `ui/common`, `ui/psio`, `ui/shared`, `ui/vendor`, `tests/psio`, `tests/vendor` and `rust/vectors`. These mounts keep import paths stable. Each folder is a complete, reviewed export. Do not place editable files inside a mount or overlay a partial tree. Keep test entry points, permissions and build configuration in the project. To customize a dependency, change its provider, review the complete new export and update the CID and location together.

The release keeps each service schema next to its server Wasm. A small record under `interfaces/<account>/` identifies the module and schema digests. Exporting an interface checks these against the Wasm and reconstructs the portable provider files on demand. A release can be inspected without fetching every source dependency.

Before going offline, install the required compiler packs and import the pinned dependencies once per host. The CLI shares its disk cache across projects. PsiDE shares IndexedDB across projects at the same origin. The browser has no implicit access to the CLI cache. Both accept the same directory of CID exports. Normal builds can reuse compiler output. Verify ignores compiled output and rechecks the pinned inputs.

The source ZIP, Git tree and App Store release keep the pins and project-owned files. To verify a downloaded release on another machine, unpack it and run `psidk deps fetch release/source --source CACHE` or choose another supported provider, then run `psidk verify release`. Keep an offline copy of the exports if the project must survive loss of the provider or eviction of local caches.

To compare the two Tickets ledgers, make two working copies of the same source. In one, set `source = "services/tickets.cpp"` in the `[service]` table of `app.toml`. Both versions use Rust components. Verify each release against its own sources. For smaller projects use `install --sdk cpp` or `install --sdk rust`. Use `install --offline DIR` with all four accompanying SDK archives to install without a network.

The [pack manifest](release.json) and [units inventory](native/units.json) pin the exact archives, sizes, file hashes and common dependencies. A units installation reuses the Rust and common packs. For a project with both C++ and Rust targets, install all packs. Use `doctor` to check the installation. `PSIDK_HOME` can select a specific installation.

## One project description

Write `app.toml` in the project root. For example, this is the shape of a Rust service with a query service and a web UI.

```toml
account = "catalog"

[service]
source = "rust/catalog"

[query]
source = "rust/reader"

[pages]
source = "site"
entry = "ui/main.ts"

[pages.policy]
style-src = "'self'"
```

PsiDE and psidk use [one Wasm reader](tools/app-reader): Psibase's own `rust/app-reader`, built as a module with no imports. It produces a plan and the deployment manifest. It reports unknown keys with their source line. The compiler writes `psibase.json`, the content policy and sidecars to the built folder. Keep them out of source. The browser and CLI read each Rust part's `Cargo.toml` as data. They never run the project's scripts, Cargo, Yarn or CMake.

### Multi-service projects

The units profile builds crates in local dependency order, including a plugin importing service types, index services such as `[index.1]`, and `[validate]`. Each dependency under `[dependencies]` should explain why the app links to that account. A client-only link does not require a service ABI. Pin the interfaces used by server calls, then run `psidk deps check .` before building. The build checks the pinned provider contracts and records the imports. A different network may supply different interfaces.

Rust libraries use Cargo path dependencies or a locked source package. Common third-party dependencies still need a compatible prepared version and feature set. An app can supply its own interface headers and C++ target descriptions through locked packages. See [prepared dependencies](tools/prepared-dependencies.md) for the compiler inputs and runtime requirements.

For a second page such as `site/approve.html`, give it a single module entry like `<script type="module" src="/ui/approve.ts"></script>`. The compiler writes `site/approve.js` and updates the generated HTML. A script in `ui/workers/name.ts` produces a separate `site/name.js`. For a Rust browser worker under `rust/name`, set `worker = "name"` in `[package.metadata.pside]` in its Cargo manifest and include `cdylib` in the library crate types. The SDK places the worker in `site/name.wasm`.

The static preview runs local modules in an isolated frame. It can display the signed-out Home state. It cannot grant permissions or establish that credentials, a real Supervisor or live services work. Use the test chain or the intended host for those checks.

### Migrate an existing checkout

Use `python3 tools/convert.py OLD NEW REVIEW` from an SDK source checkout once, with Python 3.11 or later. Start from a clean checkout. Keep both output directories outside it. Inspect `REVIEW/gaps.json`, including the previous lock and any lost settings. Update the project documentation, then use `psidk lock NEW` with the selected trusted SDK. Compare the resulting folder with a clean baseline build before committing. The converter runs separately from application builds. The retired project descriptions `pside.json`, `build-profiles.json` and hand-written `psibase.json` are refused.

### Pin the toolchain

Commit the generated `pside.lock`. Version 2 names a profile and the Files handle of its sorted input inventory. It also records a SHA-256 fingerprint for the compiler cache. Optional `locations` are retrieval hints only. Project files cannot direct the compiler to execute another toolchain. SDK installers check archive sizes, hashes and Files handles before installation. Each application build checks the installed profile against its lock.

Compare the local files with `SHA256SUMS` and `handles.json` from this candidate. Archive the exact packs with the project if you need a permanent offline build environment. The [Files guest](tools/files-core) uses Psibase Ipfs/core for both small and multi-chunk inputs.

## Build Dev Store

Use the matching Dev Store checkout supplied with this candidate. Run the following commands in the project directory with the extracted `psidk` on your PATH.

```sh
psidk build . --out ../devstore-release --profile release
psidk verify ../devstore-release --report json
psidk web
```

Open the local PsiDE link in a browser. This local package includes the native Mac command.

Install the base SDK and units profile offline before the first build. It needs no network account. Subsequent local builds and clean verification can run offline. For a portable offline installation, run `psidk install --sdk units --offline DIR --dest ../sdk` from a directory with the common, Rust and units archives. The SDK stays outside the project. Start the local editor with `../sdk/psidk web`. Standard projects need only the base SDK.

The shared reader discovers Rust roles in `app.toml` and orders the crates by their local Cargo dependencies. The pages can include a TypeScript entry and static assets. The units lock selects the compiler, libraries, web bundler and schema tooling. `--profile release` selects build settings within that SDK. The CLI rejects an unsupported lock before interpreting the project layout. A lock records an input fingerprint, independent of where the SDK and project are installed. It never rewrites a project lock during a build.

## Deployment format

This kit targets the [Psibase revision selected by psinet](https://github.com/gofractally/psibase/tree/7bcb9f233ad3e6ac648e6627c89936587731245c). The same folders work on other networks with this Psibase protocol. The release’s `psibase.json` maps each module to the primary account or its subaccount. Files deploys the code and site together. A network may run without an App Store.

| Module | Account suffix | Sidecar |
| --- | --- | --- |
| `server/tickets.wasm` | `""` | `server/tickets.schema.json` |
| `server/tickets-query.wasm` | `+1` | `server/tickets-query.schema.json` |
| `server/tickets-validate.wasm` | `+255` | `server/tickets-validate.schema.json` |

A units project can also declare an indexer. For example, `[index.1]` builds `server/sample-index1.wasm` on `sample+2` for an app named `sample`. Each schema next to a module is the raw reflected service schema. The SDK also exports typed bindings with their own interface metadata. Dev Store uses the first two roles. Tickets uses all three. To use a different account, rebuild the project for it before deployment.

## Build and verify

```sh
./sdk/psidk new demo --template cpp --account demo
./sdk/psidk build demo --out demo-release --release --zip demo.zip
./sdk/psidk verify demo.zip --record demo-release.pside.json
./sdk/psidk stage-pages public
```

- Choose `react` (the default), `cpp` or `rust`. Use `lock PROJECT` to add a missing SDK lock. It refuses to replace a different one.
- Choose an output folder outside the project. A bundle includes the source snapshot, generated files, static assets, schemas and Wasm. Use a directory for large SDK releases. The portable archive reader has the same 64 MiB limit as the pinned browser reader.
- `--release` creates a clean build and a detached record for the deterministic Git snapshot of the exact files. The commit represents a new single-commit snapshot. It makes no claim about an upstream branch, signer or repository history. No Git installation is needed.
- Verify accepts a directory or ZIP. It always rebuilds from source without reading or writing cached compiler products. Mismatches, opaque inputs and incomplete verification fail with a nonzero status. A matching rebuild does not authenticate a chain deployment.
- The default is up to three parallel jobs based on available CPUs. Override with `-j N` or `PSIDE_BUILD_THREADS`. Every build validates the installed inputs. `--clean` bypasses project products and `--no-jit-cache` disables disk reuse of compiled tools. [See the benchmark and hashes](verification/native.md).
- `stage-pages` prepares a new static site directory for a dedicated origin, including the editor, pinned tools, templates and notices. The assets are local to the site. No signing bridge, account or live publication is involved.

### Local development

These commands assume a resolved Tickets checkout in `tickets/` alongside the SDK installation. `PSIDK_HOME` can point a separate executable at that same installation root. Project files cannot select an SDK or executable.

```sh
./sdk/psidk audit tickets --json
./sdk/psidk build tickets --profile release --out ./tickets-build
./sdk/psidk audit --release ./tickets-build --json
./sdk/psidk deps check tickets --report json
./sdk/psidk deps bindings tickets --account tokens --out tokens-api
./sdk/psidk test tickets --json
./sdk/psidk test-ui tickets --json
./sdk/psidk efficiency tickets --json
./sdk/psidk agent --project tickets --tool typecheck
./sdk/psidk agent --project tickets --tool verify
```

- Open **Audit** beside **Tests** to inspect a project. Run **Build** first to include the matching release in the same check. Selecting a source finding opens its file and line. A generated-file finding points to the output and explains what to change in the project.
- Restore the project's CID exports before auditing. The CLI and editor share their rules. A possible provider crate is a review prompt. The exact-copy check compares verified inputs with local sources. The release check looks for redundant contract, documentation and live-schema files, including equivalent wrapper formats. It does not inspect arbitrary data embedded in Wasm or certify that an app has no other repeated files.
- `audit --standards` describes the source checks. Audit returns 0 for a complete scan without blocking findings, 1 for violations and 2 for incomplete coverage or command errors.
- `deps --help` covers typed interface changes, compatible updates, binding generation and vendored libraries. Use a new output folder for changes. An explicit `deps ... --network https://…` uses the matching clpsi session. Local dependency operations stay offline.
- [Psi](https://github.com/gofractally/psi) runs its Rust core and service cases alongside the UI with `psidk test psi` or **Tests → Run all**. Use `--list` to discover cases and `--suite "Rust · psi"` to run just the issuer. The cases run on the target network's own tester, which `tester.lock` names: the [Rust test guide](tools/psinodew/tester/README.md#a-projects-rust-tests) explains the suite fields, the lock and what differs from `cargo psibase test`.
- Chain-only scenarios use the simulator pinned in the project. On a machine without Chrome, use `psidk test tickets --suite tests/chain.json` and `psidk test tickets --suite tests/branch.chain.json`. An unfiltered run includes the browser tests. UI and browser suites, efficiency reports and live debugging require Chrome or Chromium. Set `CHROME` to its absolute path when necessary. The host uses a private browser pipe and a temporary profile. WebKit automation is unavailable in this CLI.
- `agent --tool` runs an individual editor tool without a model. See `agent --help` for local model settings and explicit remote consent. A prompt writes its draft to a new folder. An example for an existing OpenAI-compatible loopback server is `./sdk/psidk agent --project tickets --output tickets-draft --origin 127.0.0.1:1234 -- 'Add a test for a sold-out event'`. Pass `--browser` to allow the model to exercise the browser tools.
- `build --clear-cache` clears compiled project objects before rebuilding. It leaves the compiler JIT cache intact.

For a standalone C++ or Rust template, use `build demo --profile debug --out demo-debug` and `verify demo-debug --profile debug`. The name and optimization level enter the cache key. Select the profile at build time. The default is release. The Cargo and hosted recipes have fixed optimization settings. Omit the option for the standard browser release.

```sh
./sdk/psidk debug demo --module site/tables.wasm --method tables --args '[13,6]'
./sdk/psidk locate demo-debug --module site/tables.wasm --offset 0x5a
```

Use the actual offset from the trapped module for `locate`. It reads DWARF without executing the file.

### Check an App Store release

```sh
./sdk/psidk verify @tickets --report json
./sdk/psidk deploy tickets.zip --account tickets --list
```

The first command fetches the listing and validates content IDs before a clean rebuild. The second previews the deployment locally and shows the selected account and network. Use `-a URL` to override the active network. A session authorizes reads only. Publishing never passes the clpsi token to a signer. A signer that requires an automation token needs an explicit network and `--use-login`. For compatible projects, `--apply` also requires the explicit native `--psibase` signer and `--sign` file. Keep the signing key outside the release. Review the preview first. Use the matching Psibase CLI. It uploads a verified snapshot to Files and deploys the local folder. Pass `--list` only on networks with App Store. The listing request follows deployment and can be retried separately.

### Limit a build

```sh
./sdk/psidk build tickets --out measured --sandbox --measure-gas
./sdk/psidk verify tickets.zip --max-memory 8GiB --max-disk 2GiB --max-cpu 600
./sdk/psidk build demo --out bounded --gas-limit 100000000
```

| Option | Scope | Default with `--sandbox` |
|---|---|---|
| `--max-memory SIZE` or `--max-mem SIZE` | Peak worker RSS and aggregate live compiler Wasm memory | 8 GiB |
| `--max-disk SIZE` | Logical scratch files and requested release files | 2 GiB |
| `--max-cpu SECONDS` | User plus kernel CPU time across worker threads | 600 seconds |
| `--measure-gas` | Count Wasmtime fuel and report peak compiler memory | Off |
| `--gas-limit N` | Enforce one fuel budget across the compiler and linker invocations | Unlimited |

The options work independently and accept positive integers. Sizes may use bytes, KiB, MiB or GiB. Explicit limits override the defaults. Measure a representative build before choosing a fuel cap. All metered and resource-limited builds bypass cached project products. The disk limit also disables JIT disk caching.

**Gas covers Wasmtime execution of rustc, Clang, LLD and Binaryen.** Native work, JIT compilation, WASI host calls, V8, TypeScript, schema reflection and web bundling are outside that count. A web-only project can use zero fuel. The driver uses explicit memory initialization when metering and [sorts WASI directory entries](https://github.com/gofractally/wasm-toolchain/tree/272c235e64e8df410252074b05890eee100f7a5c/native/vendor) before Rust scans them. Clang sees stable per-invocation file IDs. Recheck RC1 budgets. Different tool versions and WASI inputs can still affect the count. It is a local budget, unsuitable as a consensus fee. Measurement alone allows parallel jobs. A hard fuel limit serializes compiler calls so each receives the remaining balance.

The compiler modules have private WASI mounts, fixed arguments and no network or host subprocess access. With CPU, memory or disk limits, a separate worker builds in private scratch. The parent cleans up after failure and publishes only successful results. The OS enforces CPU and per-file limits. Wasm linear memory is checked on allocation and growth. Process peak RSS is checked every 10 ms. Aggregate disk checks run during input staging, at compiler boundaries and by polling. Temporary spikes are possible. Disk counts exclude preinstalled tools, metadata and unlinked files. The supervising process and final copy are outside the worker's CPU and memory accounting. Use OS quotas and additional process isolation for multi-tenant services.

## Offline node replay

[psinodew](tools/psinodew) replays native signed blocks, joins by verified state deltas, and resumes transaction execution inside a disconnected browser worker. Its standalone demo includes native comparison data and runs independently of application builds.

## Implementation

The [Rust driver](native/src/build.rs) builds the dependency graph, runs pinned compiler Wasm through Wasmtime, handles reflection passes and controls linking, optimizations, type checking, packaging and verification. The units profile supplies the compiler and shared third-party libraries. The network's platform supplies every library of Psibase, the client runtime among them. Apps select their own API and library sources by Files CID. See [prepared dependencies](tools/prepared-dependencies.md) for the application package layout and verification checks.

The [embedded V8 isolate](native/src/vm.rs) retains the SDK's validators, Cargo manifest resolver, schema and PQL codecs, TypeScript, SWC and Rollup tools. Its module loader admits pinned SDK code. Project source is passed as data. The browser continues to use its own worker-based implementation. The native CLI owns the filesystem, compiler limits, Git snapshots and explicit network or browser requests. Project code runs only inside the selected compiler and test environments.

The two caches live in separate directories under `~/Library/Caches/wasm-toolkit` on macOS and `$XDG_CACHE_HOME/wasm-toolkit` on Linux (normally `~/.cache/wasm-toolkit`). Set `WASM_TOOLKIT_CACHE_DIR` to an absolute private path to override. Wasmtime caches native code for the compiler. The locked project cache stores individual compiler products keyed by inputs, arguments, dependencies and SDK identity. Keep both outside the source checkout. Never load JIT caches from third parties.

## Build the CLI

Use Rust 1.100.0 with the locked dependencies and the platform linker. Set `PACKS` to the directory containing the four candidate archives. Building the CLI from source can download a prebuilt V8 archive and requires the dependencies of its build scripts. Those tools are only needed by maintainers. [native/v8.sums](native/v8.sums) names the V8 archive a program of each machine kind is built with. Run `tools/check-v8.py` after the build: it fails when the build used another archive.

```sh
cargo build --release --locked --manifest-path native/Cargo.toml
python3 tools/check-v8.py native/target
cargo test --release --locked --manifest-path native/Cargo.toml
./native/target/release/psidk install --sdk all --offline "$PACKS" --dest sdk
tests/native-commands.sh "$PWD/sdk/psidk" checks tickets
tests/native-tickets.sh "$PWD/sdk/psidk" results tickets
tests/native-limits.sh "$PWD/sdk/psidk" limits
# With the units installation and a Dev Store checkout at the commit native-units.sh names
tests/native-units.sh "$PWD/units-sdk/psidk" devstore units-results
```

The test harness runs the installed CLI with an empty tool search path. Set `PSIDK_METER_VERIFY=1` for clean verification fuel counts. Pass a fourth argument naming a directory with `rust/browser.zip` and `cpp/browser.zip` to compare fresh browser exports. See [native notices](native/NOTICE.md) and [SDK notices](NOTICE.md).

## Reproduce SDK inputs

The [compiler family](https://github.com/gofractally/wasm-toolchain) tracks upstream pins, local patches and Linux build procedures. See [the base input pins](inputs.json) and [profile packer](tools/pack_units.py) for the checked source inventories and instructions for reproducing the units archive from installed inputs. These maintainer scripts are independent of the native build and verify commands.

The repository carries editor sources under `ide/` and the units drivers under `units/`. To reconstruct the kit, pass a full installation of these packs and an unused output directory to `python3 tools/rebuild.py INSTALLATION OUT`. This uses Node for the maintainer lock checks. Run `python3 tools/pack.py OUT/kit PACKS` to rebuild the base packs. For units use `python3 tools/pack_units.py INSTALLATION/profiles/ARCHIVE_SHA256/ide/units EXTENSION --base-ide INSTALLATION/ide`. The SHA-256 digest is in `native/units.json`. These packaging steps reuse verified binary inputs. They do not bootstrap LLVM, Rust, or the precompiled libraries.

Run `python3 tests/check-release-refs.py` with Python 3.11 or later before publishing a release. It checks the current download links against the CLI version and SDK manifests.
