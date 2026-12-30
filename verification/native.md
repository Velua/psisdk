# Native PsiSDK and browser parity

The Rust implementation of Tickets reproduced the Rust browser ZIP in full. The C++ implementation reproduced the C++ browser ZIP. These are separate releases with different code. Both include the Rust client and supporting modules.

## Three-worker measurements

Wall time in seconds for one run per cell. Performance varies with machine load. The Mac was also running other compilation tasks. These figures describe the observed workflow and should not be used to rank machines.

| Tickets service | Host | First build | Unchanged rebuild | Clean Verify |
|---|---|---:|---:|---:|
| Rust | Mac, Apple M5 Max | 48.798 | 1.890 | 67.827 |
| Rust | Linux, AMD EPYC | 72.956 | 2.360 | 66.717 |
| C++ | Mac, Apple M5 Max | 125.608 | 2.499 | 112.781 |
| C++ | Linux, AMD EPYC | 106.522 | 2.546 | 105.581 |

Chromium 159.0.8154.6 on the Mac took **38.964 s** for Rust and **49.007 s** for C++ from the editor’s Clean build command to success. Export was excluded from the browser timing. CLI build time includes SDK checks, compilation, filesystem output and ZIP export. The browser uses a different Wasm engine and lifecycle. The measurements do not establish a performance advantage for either runtime.

The native runs used macOS 26.3.1 arm64 (18 logical CPUs) and Ubuntu 25.10 x86-64 (16 virtual CPUs). Each example started with an empty project cache and an empty Wasmtime disk cache. All commands ran in separate processes with the tool search path set to `/nonexistent`. Installation was complete before timing. The unchanged rebuild reused project objects. Clean Verify used the independent Chromium ZIP, took the source from the ZIP and recompiled without project cache access. It was allowed to reuse Wasmtime's compiled tools.

## Repeat with metered verification

This second pass used a new, empty cache for each language. Only Verify used fuel instrumentation. The Mac's one-minute load average exceeded 100 during the C++ run on its 18 logical CPUs. The cold times below include contention and vary accordingly. CPU seconds include all worker threads, so they can exceed elapsed seconds.

| Service | Host | First build (s) | Cached (s) | Metered Verify (s) | Verify CPU (s) | Verify peak RSS (GiB) | Compiler fuel |
|---|---|---:|---:|---:|---:|---:|---:|
| Rust | Mac | 60.210 | 1.554 | 101.105 | 182.612 | 3.75 | 910,587,632,916 |
| Rust | Linux | 73.679 | 2.313 | 93.086 | 235.415 | 3.75 | 908,629,232,349 |
| C++ | Mac | 259.838 | 6.542 | 216.269 | 291.205 | 3.91 | 1,048,414,156,634 |
| C++ | Linux | 94.155 | 2.378 | 124.358 | 369.873 | 4.39 | 1,046,521,228,156 |

## Release identity

| Service | ZIP bytes | SHA-256 of all archive bytes |
|---|---:|---|
| Rust | 4,651,081 | `9f55ac8cf632db2e7111d28fcf76515f6e334d3bff3795cdb175cefb0ab7796a` |
| C++ | 4,541,780 | `44daa7ddbe96144132a962b0928d6bb9dcf6c16145f387f33594c187050c814b` |

For each language, `cmp` checked the fresh and cached native ZIPs against the freshly exported Chromium ZIP and the prior static WebKit reference. Each contains 73 source files, 43 generated files and 12 static assets. The verification reports agree on all 55 published files, with zero changes and zero unverified inputs. Matching archives cover the source, schema records, Wasm services and plugins, interfaces, UI, listing, ZIP metadata and entry order.

## Resource tests

The final packaged executables also verified the Chromium C++ Tickets ZIP under the default `--sandbox` limits with three workers. All 55 files matched on each host. Peak sampled scratch was 697,700,554 bytes on both. macOS used 211.065 CPU seconds and 131.540 seconds of wall time. Linux used 292.790 CPU seconds and 110.986 seconds of wall time. These runs include compiling the tools with disk caching disabled. All 27 native SDK unit tests passed on each platform.

The [limits harness](../tests/native-limits.sh) compiled a C++ example with a UI under the default sandbox. The release ZIP was identical with and without metering on both machines. The measured compiler fuel was 63,089,922 on macOS and 54,144,256 on Linux. Both accepted a cap equal to the measured amount on their own host. A smaller shared budget stopped the linker. Tests separately exhausted process CPU, memory and disk budgets, checked that no output was published and rejected an edited UI during clean verification.

Use local gas measurements to size a job. Do not use these numbers for consensus or portable billing. The same output can take different execution paths across hosts. See [resource scope and caveats](../README.md#limit-a-build).

## Reproduce the comparison

Run `psidk web` from a full installation and export a clean build of each Tickets implementation into `refs/rust/browser.zip` and `refs/cpp/browser.zip`. The measurements above use historical sources and tools. To repeat the comparison with the current harness, materialize the same Tickets checkout and its pinned dependencies in `ready` and use a new output directory each time.

```sh
tests/native-tickets.sh "$PWD/sdk/psidk" results "$PWD/ready" "$PWD/refs"
PSIDK_METER_VERIFY=1 tests/native-tickets.sh "$PWD/sdk/psidk" measured "$PWD/ready" "$PWD/refs"
tests/native-limits.sh "$PWD/sdk/psidk" limit-tests
```

The [machine-readable results](native.json) contain the complete file hash inventories, individual timings and the separate metered verification run. The initial performance pass was made during integration, before the final sandbox disk accounting optimization. The timing runs used ordinary disk access. The subsequent pass enabled fuel only on verification. Wasmtime compiles separate machine code when fuel instrumentation changes, so its timing includes preparation of the instrumented tools.

Additional checks used the matching RC1 source exporter and SDK lock. Git (81 files), GitHub (67 files) and App Store (122 files) matched the JavaScript reference directories. Separate strict TypeScript snapshots of Git and GitHub also matched their reference ZIPs. PsiDE matched the reference across 1,260 files, including 441 source files and 819 published files (287,527,913 bytes in total). The Funding template built 84 files with no TypeScript diagnostics. No live network, deployment authority or signing key was used.
