# Network SDK and compiler fuel in PsiSDK 0.2 RC 2

**Historical report.** RC 2 ran SDK commands inside a specialized build of `clpsi`. The [current guide](../README.md) explains how to build and verify with `psidk` and sign in with generic `clpsi`.

[RC 2 source and test commands](https://github.com/gofractally/psisdk/blob/4c7313bf4b8e65ad1ad1ecf2da1c4826015af520/verification/clpsi.md) · [clpsi implementation](https://github.com/gofractally/psibase/tree/03d0f77e6f5efd1cf65768b038861a05e9be278a/rust/clpsi#manage-a-network-sdk) · [Measured results and release hashes](clpsi.json)

## What the RC 2 client checked

The client fetched the chain ID and five PsiDE locks concurrently and matched the entire set against the [built-in catalog](https://github.com/gofractally/psibase/blob/03d0f77e6f5efd1cf65768b038861a05e9be278a/rust/clpsi/src/pside_sdk/releases.json). The server could select a known toolchain through the locks it advertised. The catalog fixed the executable URL and digest. The client checked the versioned runner and compiler packs before use. Online failures and unknown profiles stopped selection. An older network with a different compiler family needed a reviewed catalog entry.

The workflow selected the network SDK, built the local Tickets example offline and verified its ZIP with three workers and fuel metering. A separate check verified the network's own App Store listing, which could contain a different implementation.

## Release identity

Both variants were checked against independent Chromium exports on Apple Silicon macOS and x86-64 Linux. The native commands ran with the executable search path set to `/nonexistent`. Each ZIP contains 73 source files, 43 generated files and 12 static assets. Clean verification matched all 55 published files in each release with zero changes and zero unverified files.

| Tickets service | ZIP bytes | SHA-256 of the complete ZIP |
|---|---:|---|
| Rust | 4,651,081 | `9f55ac8cf632db2e7111d28fcf76515f6e334d3bff3795cdb175cefb0ab7796a` |
| C++ | 4,541,780 | `44daa7ddbe96144132a962b0928d6bb9dcf6c16145f387f33594c187050c814b` |

The Mac integration test used a fresh local Psibase chain with matching PsiDE locks and the Rust Tickets release published as an App Store listing. Its Files root was `bafybeicj54yx2jilddiyslgbfu7tnqs3hlpn3g2tjrotz4qwkjbhvq6loi`. The client checked the listing and downloaded tree, then rebuilt the stored source. The Linux discovery test used a loopback fixture with the same profile hashes. Testing a listing makes no claim about block freshness, independent authentication of the chain or currently executing services.

The [end-to-end smoke test](https://github.com/gofractally/psibase/blob/03d0f77e6f5efd1cf65768b038861a05e9be278a/rust/clpsi/tests/native-pside.sh) starts with an empty home. It checks automatic installation, offline use, detached release records, exact fuel caps, a modified UI and an invalid lock. Separate regression tests also exercised explicit rollback. The Mac CLI suite skipped the interactive Keychain test.

## Why the old fuel totals differed

Wasmtime counts work along the executed path. A successful invocation includes module instantiation. A compiler can also arrive at the same bytes after scanning candidate libraries in different orders. We isolated these effects in Wasmtime 51.0.2 with the same compiler modules and source.

| Workload | Configuration | Apple Silicon | Linux x86-64 |
|---|---|---:|---:|
| C++ template | Original | 63,089,922 | 54,144,256 |
| C++ template | Explicit memory initialization | 62,520,657 | 62,520,657 |
| Rust Tickets | [Original](native.md) | 910,587,632,916 | 908,629,232,349 |
| Rust Tickets | Explicit memory initialization only | 910,584,534,741 | 908,714,001,582 |
| Rust Tickets | Explicit initialization and sorted directories | 909,705,763,106 | 909,705,763,106 |
| C++ Tickets | [Original](native.md) | 1,048,414,156,634 | 1,046,521,228,156 |
| C++ Tickets | Explicit memory initialization only | 1,048,410,707,034 | 1,046,607,896,965 |
| C++ Tickets | Explicit initialization and sorted directories | 1,047,531,873,720 | 1,047,531,885,380 |
| C++ Tickets | Both fixes plus stable file IDs | 1,047,531,888,578 | 1,047,531,888,578 |

**Memory initialization.** A test module with one initialized byte and no imports used 16,385 fuel at instantiation on the Mac and zero on Linux. Its entry point used four on each. Linux mapped the memory image and the Mac copied a page. With [memory image mapping](https://docs.rs/wasmtime/51.0.2/wasmtime/struct.Config.html#method.memory_init_cow) disabled, both used three for initialization and four for execution. Metered builds use this explicit initialization path. Unmetered runs retain Wasmtime's default.

**Directory reads.** The Rust compiler explores dependencies through WASI. With memory initialization fixed, changing just the order of directory entries brought all 13 Rust invocations and three Binaryen invocations for Rust Tickets into agreement, including the split between startup and guest execution. C++ Tickets also uses Rust for shared components. Both runners use the [same patch](https://github.com/gofractally/wasm-toolchain/commit/28357fbf3621a3105c5b144a0bd028deec5a7aed). It sorts directory entries by name and assigns continuation cookies in that order. The compiler modules themselves are unchanged.

**File identity.** With the first two changes in place, only Clang still differed in the per-invocation trace. Runs on the same host also varied. WASI derives file identities from host device and inode numbers. Scratch files get fresh identities on each run. In a controlled test, changing just the identities visible to Clang made the isolated compilation agree at 194,390,210,527 on both hosts. The SDK [uses a bounded map](https://github.com/gofractally/wasm-toolchain/commit/272c235e64e8df410252074b05890eee100f7a5c) to give Clang sequential IDs in first-seen order. Directory and stat calls agree on aliases. Real descriptor access and permissions are unchanged.

**Scope.** In the C++ SDK sample a cap of 62,520,657 passed and 62,520,656 failed during linking. The count excludes native scheduling, JIT preparation, host I/O costs and web tools such as TypeScript and V8. These are regression targets for these inputs on two hosts. Use fuel as a local compiler budget. Other engines, versions, flags, host inputs or guest execution paths can change it. See [Wasmtime's determinism guide](https://docs.wasmtime.dev/examples-deterministic-wasm-execution.html).
