# PsiSDK release verification

For current downloads and commands, see the [PsiSDK guide](../README.md). Use `psidk verify` to rebuild a release. The generic `clpsi` client handles account sign-in and calls network plugins.

Maintainers can run `python3 tests/check-release-refs.py` from the repository root with Python 3.11 or later. This offline check compares download links with the CLI version and SDK manifests. It cannot confirm that GitHub serves an asset.

## Historical measurements

These reports describe the tools and inputs used for each run. Their commands and hashes belong to the versions shown.

**[Network SDK and compiler fuel, version 0.2 RC 2](clpsi.md)** · [Machine-readable results](clpsi.json)

**[Native Rust CLI, version 0.2 RC 1](native.md)** · [Per-file results, timings and compiler fuel](native.json)

## PsiSDK 0.1.0 RC 1

[Source at verification](https://github.com/gofractally/psisdk/tree/6c37e5466a26f7e161dd1b573ec7a4a77286fd71) · [Hashes and results](rc1.json) · [Native Rust experiment](native-rust.md)

Both macOS arm64 and Linux x86-64 installed the public release anonymously from a fresh checkout. Both used Node 22.22.2. Linux installed the native clpsi pack. macOS ran through the portable Node CLI. A separate Mac suite also used the development build of macOS clpsi. The Linux executable is only for Linux.

| Tickets ledger | Files in exported bundle | Published files verified | Result across hosts |
|---|---:|---:|---|
| Rust | 128 | 55 | Identical |
| C++ | 128 | 55 | Identical |

For each implementation, the Linux clpsi ZIP matched Chromium and static-site WebKit exactly. The portable Mac command produced the same 128 files. Both command lines independently verified 43 generated files and 12 static files. The Rust and C++ ledgers are different implementations. They agreed on the ten schemas, 22 reference transactions and 59 UI events in the parity test.

The editor and workers ran from a local static server under a project path. The staged site contained 898 files totaling 826,593,596 bytes. The test permitted the editor's local Blob URLs for unpacking the C++ service sysroot. Blocking those URLs in the test harness prevented WebKit from reading the archive. A direct browser fetch from GitHub Releases was separately blocked by CORS. The editor should fetch same-origin files from the staged artifact. No live Pages site or deployment authority was used.

The test runner passed 376 checks on Mac. Linux passed 375 and skipped the Chrome IndexedDB check. A fresh rebuild of the 646 tracked editor files with the 470 prepared inputs regenerated the SDK locks and produced the same four release archive hashes on Linux and macOS. The native clpsi and Vault pair also matched across two independent Linux source builds. This test reuses the SDK library graph and fixtures. It does not recursively bootstrap every package in the SDK.

The [compiler verification reports](https://github.com/gofractally/wasm-toolchain/tree/main/verification) cover separate source builds. The [archived manifest](https://github.com/gofractally/psisdk/blob/6c37e5466a26f7e161dd1b573ec7a4a77286fd71/release.json) records the download digests from this run.
