# Would native rustc change the release?

For the Rust portion of Tickets on Apple Silicon, the linked outputs matched. A native fast path is promising. The shipping SDK uses the WebAssembly compiler in both clpsi and the browser.

## Measured with v0.1.0-rc.1

| Stage | Result |
|---|---|
| Seven intermediate Rust archives | Rust metadata differed. LLVM bitcode and link metadata matched. |
| Six linked Wasm modules before postprocessing | All identical, including the schema generator |
| Five final Wasm modules | All identical |
| Ten schema and API files | All identical |

The [comparison record](tickets-native-rust.json) gives the actual hashes and argument lists. These fifteen final files also match the output of the release-candidate CLI. The experiment reused the SDK sysroot, dependency libraries, job graph, schema generator and postprocessing tools. It compared matched rustc 1.100.0-dev and LLVM/LLD 22.1.2 drivers. It did not compare an unrelated system Cargo toolchain or every possible application.

The native macro host lacked three process imports requested by async_graphql_derive. In a disposable test copy those imports were replaced with traps. None fired during this example. A control run of the Wasm compiler with the same modified macro matched the original Wasm build. Trial changes to path remapping affected output bytes. No trap substitutions or alternate host were added to the SDK.

A practical next step is a native host implementing the same process capabilities, virtual paths and resource policy. Keep caches separate by host identity. Test negative macro cases and additional apps before relying on native builds. Independent verification should continue using the release-pinned Wasm tools.

## Optimizer versus compiler

Binaryen takes an already linked module as input. Comparing native wasm-opt 133 with wasm-opt.wasm tests the optimizer only. Both produced identical modules in the [optimizer tests](https://github.com/gofractally/wasm-toolchain/blob/main/verification/binaryen-133.json). That independent result cannot establish equivalence between host compilers.
