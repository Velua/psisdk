# PsiSDK

Build the same Psibase app in [PsiDE](https://github.com/gofractally/psibase/tree/aa4856120b383fa9ed389eef5193d2b5895290dd/packages/user/PsiDE/ide) and from a terminal. The native Rust command downloads the pinned SDK, creates projects, schedules parallel compiler jobs and verifies release bundles offline. **No Node.js, Python, Cargo, LLVM, running node or account is required to use the native distribution.**

## Build against a chain

Download **clpsi** for [Apple Silicon](https://github.com/gofractally/psisdk/releases/download/v0.2.0-rc.2/clpsi-macos-arm64.tar.gz) or [Linux x86-64](https://github.com/gofractally/psisdk/releases/download/v0.2.0-rc.2/clpsi-linux-x86_64.tar.gz). Compare the archive with [SHA256SUMS](https://github.com/gofractally/psisdk/releases/download/v0.2.0-rc.2/SHA256SUMS), extract it into a new directory and keep `vault.wasm` next to the executable. Linux needs glibc 2.39 or newer and libgcc. The Mac binaries are ad hoc signed without Apple notarization.

Use the root URL of your network in place of `https://network.example`. To build an existing project in one command, run `./clpsi -a https://network.example pside build my-app --out release`. For a new project you can save the development network first.

```sh
./clpsi -a https://network.example pside sdk use
./clpsi pside new tickets --example tickets --implementation rust
./clpsi pside build tickets --out release --release --zip tickets.zip
./clpsi pside verify tickets.zip --record release.pside.json --offline
./clpsi pside verify @tickets --report json
```

The first online command checks the chain ID and five PsiDE SDK locks, then installs the reviewed Rust runner and both compiler packs. Allow about 206 MiB for packs plus the runner. Later commands reuse the checked installation. Use `pside sdk list` for supported releases, `pside sdk status` for the selection and `pside sdk repair` for a damaged install. Unknown lock sets are refused. The chain cannot choose an arbitrary binary or download URL. Project locks are never silently rewritten.

Use `--implementation cpp` for C++ Tickets. The final command above requires a public Tickets listing on the selected chain. It checks content IDs and rebuilds the listing. This establishes reproducibility of the returned package. It does not establish block freshness or the identity of running services.

[CLI guide and source](https://github.com/gofractally/psibase/tree/03d0f77e6f5efd1cf65768b038861a05e9be278a/rust/clpsi#manage-a-network-sdk) · [Verification and fuel measurements](https://github.com/gofractally/psisdk/blob/v0.2.0-rc.2/verification/clpsi.md)

## Standalone SDK

Download the [Apple Silicon](https://github.com/gofractally/psisdk/releases/download/v0.2.0-rc.2/psidk-macos-arm64.tar.gz) or [Linux x86-64](https://github.com/gofractally/psisdk/releases/download/v0.2.0-rc.2/psidk-linux-x86_64.tar.gz) archive and compare it with [SHA256SUMS](https://github.com/gofractally/psisdk/releases/download/v0.2.0-rc.2/SHA256SUMS). Extract the archive in an empty directory. Linux needs glibc 2.39 or newer and libgcc. The macOS candidate is locally signed and has no Apple notarization. You can also [build from source](#build-the-launcher).

Run these commands from the extracted directory.

```sh
./psidk install --dest sdk
./sdk/psidk new tickets --example tickets --implementation rust
./sdk/psidk build tickets --out release --zip tickets.zip -j 3
./sdk/psidk verify tickets.zip --report json
./sdk/psidk web
```

Open the loopback URL printed by the last command. Use the editor to open the project folder, build the app or run browser tests. Stop the local server with Ctrl+C. Signing and deployment are disabled on this loopback site.

To compare the C++ implementation, create a second project using `--implementation cpp`. C++ Tickets includes Rust components, so keep both compiler packs. For a smaller installation, use `install --sdk cpp` for freestanding C++ apps or `install --sdk rust` for Rust apps. Use `install --offline DIR` with the original [common and compiler archives](https://github.com/gofractally/psisdk/releases/tag/v0.1.0-rc.1) to install without a network.

The Rust executable is versioned separately from the compiler and browser inputs. This release uses the original RC1 [archives](release.json) and [SDK profiles](inputs.json). A complete installation downloads about 206 MiB. The launcher checks archive hashes and the installed inventory, then publishes the new directory. Use `doctor` to check it again. Keep each SDK in its own directory to roll back without rewriting project locks. `PSIDK_HOME` can select an installation explicitly.

## Build and verify

```sh
./sdk/psidk new demo --template cpp --account demo
./sdk/psidk build demo --out demo-release --release --zip demo.zip
./sdk/psidk verify demo.zip --record demo-release.pside.json
./sdk/psidk stage-pages public
```

- The templates are `react`, `cpp`, `rust` and `funding` (account `give`). Examples include `headcount`, `gate`, `oneseat` and `tickets`. Use `lock PROJECT` to add a missing SDK lock. It refuses to replace a different one.
- Choose an output folder outside the project. A bundle includes the source snapshot, generated files, static assets, schemas and Wasm. Use a directory for large SDK releases. The portable archive reader has the same 64 MiB limit as the pinned browser reader.
- `--release` creates a clean build and a detached record for the deterministic Git snapshot of the exact files. The commit represents a new single-commit snapshot. It makes no claim about an upstream branch, signer or repository history. No Git installation is needed.
- Verify accepts a directory or ZIP. It always rebuilds from source without reading or writing cached compiler products. Mismatches, opaque inputs and incomplete verification fail with a nonzero status. A matching rebuild does not authenticate a chain deployment.
- The default is up to three parallel jobs based on available CPUs. Override with `-j N` or `PSIDE_BUILD_THREADS`. Every build validates the installed inputs. `--clean` bypasses project products and `--no-jit-cache` disables disk reuse of compiled tools. [See the benchmark and hashes](verification/native.md).
- `stage-pages` prepares a new static site directory for a dedicated origin, including the editor, pinned tools, examples and notices. The assets are local to the site. No signing bridge, account or live publication is involved.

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

**Gas covers Wasmtime execution of rustc, Clang, LLD and Binaryen.** Native work, JIT compilation, WASI host calls, V8, TypeScript, schema reflection and web bundling are outside that count. A web-only project can use zero fuel. RC2 uses explicit memory initialization when metering and [sorts WASI directory entries](https://github.com/gofractally/wasm-toolchain/tree/272c235e64e8df410252074b05890eee100f7a5c/native/vendor) before Rust scans them. Clang sees stable per-invocation file IDs. Recheck RC1 budgets. Different tool versions and WASI inputs can still affect the count. It is a local budget, unsuitable as a consensus fee. Measurement alone allows parallel jobs. A hard fuel limit serializes compiler calls so each receives the remaining balance.

The compiler modules have private WASI mounts, fixed arguments and no network or host subprocess access. With CPU, memory or disk limits, a separate worker builds in private scratch. The parent cleans up after failure and publishes only successful results. The OS enforces CPU and per-file limits. Wasm linear memory is checked on allocation and growth. Process peak RSS is checked every 10 ms. Aggregate disk checks run during input staging, at compiler boundaries and by polling. Temporary spikes are possible. Disk counts exclude preinstalled tools, metadata and unlinked files. The supervising process and final copy are outside the worker's CPU and memory accounting. Use OS quotas and additional process isolation for multi-tenant services.

## Implementation

The [Rust driver](native/src/build.rs) builds the dependency graph, runs pinned compiler Wasm through Wasmtime, handles reflection passes and controls linking, optimizations, type checking, packaging and verification. [Platform profiles](native/src/hosted.rs) cover Git, GitHub, PsiDE and App Store. The [embedded V8 isolate](native/src/vm.rs) retains the SDK's validators, Cargo manifest resolver, schema and PQL codecs, TypeScript, SWC and Rollup tools. Its module loader admits pinned SDK code. Project source is passed as data. The browser continues to use its own worker-based implementation. This standalone launcher does not change an existing clpsi binary or replace wallet, remote deployment and AI commands.

The two caches live in separate directories under `~/Library/Caches/wasm-toolkit` on macOS and `$XDG_CACHE_HOME/wasm-toolkit` on Linux (normally `~/.cache/wasm-toolkit`). Set `WASM_TOOLKIT_CACHE_DIR` to an absolute private path to override. Wasmtime caches native code for the compiler. The locked project cache stores individual compiler products keyed by inputs, arguments, dependencies and SDK identity. Keep both outside the source checkout. Never load JIT caches from third parties.

## Build the launcher

Use Rust 1.100.0 with the locked dependencies and the platform linker. Building the launcher from source can download a prebuilt V8 archive and requires the dependencies of its build scripts. Those tools are only needed by maintainers.

```sh
cargo build --release --locked --manifest-path native/Cargo.toml
cargo test --release --locked --manifest-path native/Cargo.toml
./native/target/release/psidk install --dest sdk
tests/native-tickets.sh "$PWD/sdk/psidk" results
tests/native-limits.sh "$PWD/sdk/psidk" limits
```

The test harness runs the installed CLI with an empty tool search path. Set `PSIDK_METER_VERIFY=1` for clean verification fuel counts. Pass a third directory with `rust/browser.zip` and `cpp/browser.zip` to compare fresh browser exports. See [native notices](native/NOTICE.md) and [SDK notices](NOTICE.md).

## Reproduce the original SDK inputs

The [compiler family](https://github.com/gofractally/wasm-toolchain) tracks upstream pins, local patches and Linux build procedures. [RC1](https://github.com/gofractally/psisdk/tree/v0.1.0-rc.1) documents the historical Node and Python workflows. They remain available for reconstructing those exact archives under `tools/rc1`, [rebuild.py](tools/rebuild.py) and [pack.py](tools/pack.py). Regenerating the compiler libraries and SDK itself is a separate maintainer task. Those scripts have no role in native application builds or verification.
