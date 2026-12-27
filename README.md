# PsiSDK

A portable distribution of [PsiDE](https://github.com/gofractally/psibase/tree/aa4856120b383fa9ed389eef5193d2b5895290dd/packages/user/PsiDE/ide), its browser test chain and the matched build inputs. Use the editor in your browser or build the same project from a terminal. Local builds and tests require no account or chain connection.

## Install a pinned release

```sh
git clone --depth 1 --branch v0.1.0-rc.1 https://github.com/gofractally/psisdk.git
cd psisdk
```

Use Python 3.10+ and Node.js 22.13+ on PATH. Start from a reviewed [release tag](https://github.com/gofractally/psisdk/releases) of **this repository**. The small repository holds the launcher, installer, recipes, tests and checksums. GitHub Releases holds the large downloads.

```sh
# macOS or Linux, portable editor and CLI
python3 install.py --dest sdk
./sdk/psidk web
```

Open the loopback address printed by the last command. Pick an example, edit it, build it and use the Tests tab. Stop the server with Ctrl+C.

On Linux x86-64 with glibc 2.39+ and libgcc, add `--with-clpsi` to the installation command to include the native launcher and Vault. On Windows run `node sdk/ide/pside.mjs web`. The shell launcher uses native clpsi for build and verify when installed. Without clpsi it uses PsiDE's Node entry point. The installation does not change your PATH, configure a wallet, start a node or enable signing.

| Installation | Add to the install command |
|---|---|
| Both toolchains, including both implementations of Tickets | Default |
| C++ services and web tools | `--sdk cpp` |
| Rust, Cargo profiles and web tools | `--sdk rust` |
| Use downloaded release archives without network access | `--offline /path/to/archives` |

The first candidate downloads 212.4 MiB for the complete Linux installation. The portable C++ selection downloads 64.4 MiB, the portable Rust selection 162.3 MiB. See [inputs.json](inputs.json) for the four compiler digests, two native files and SDK profile identities.

The installer verifies size and SHA-256 against [release.json](release.json), rejects unsafe archive entries and checks the SDK locks before making a new directory visible. Use a fresh directory per version. Keep the previous one to roll back. Upgrading the installation leaves project locks untouched. A project pinned to a different SDK may need its original SDK or an intentional lock migration.

## Build and verify

```sh
./sdk/psidk build sdk/ide/examples/tickets --clean --out tickets-release
./sdk/psidk verify tickets-release --report json
```

The portable CLI uses Node and the same pinned WebAssembly compilers as the browser. It defaults to one worker. Set `export PSIDE_BUILD_THREADS=3` to use three compiler jobs on a suitable Mac or Linux host. The native clpsi launcher chooses a parallelism level automatically and supports `-j 3` instead. Neither path needs local Rust, Cargo or LLVM installations.

For the complete integration test with both languages and native Linux clpsi, run the following from the source checkout.

```sh
node tests/tickets.mjs sdk qa-tickets 2
```

This test exercises the native launcher. It builds and verifies each Tickets implementation, writes canonical release ZIPs and compares the schemas and behavior. C++ Tickets also has a Rust client plugin. Verification compares against the selected SDK and does not authenticate a deployment.

## Stage the editor for a static host

```sh
python3 install.py --dest portable
node tools/stage-pages.mjs portable public
```

Use the generated `public/` as the site root in an artifact-based Pages deployment. Keep the large binaries out of Git. The staging step copies the real editor, examples, templates and verified web assets. It excludes native binaries, sets the deployment target to null and restricts network requests to the same origin. Serve ES modules with a JavaScript MIME type. Use a dedicated origin for untrusted projects. Pages paths under one organization share browser storage.

The release download happens **before** publication. Direct browser requests to GitHub Releases can fail CORS at a redirect. The editor uses relative paths so a project subdirectory works. Budget for [Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) before enabling a public site. One dependency is larger than 100 MiB. No Pages deployment or account integration is required to use the CLI.

## Reproduction and provenance

* [Linux CLI build](tools/build-linux.sh) fetches the pinned Psibase and psio sources. Use Rust 1.100.0 with the wasm32-unknown-unknown target. Run `tools/build-linux.sh new-build` outside a Cargo workspace.
* [Compiler sources](https://github.com/gofractally/wasm-toolchain) contain the upstream pins, downstream patches and separate Linux builds for Clang, LLD, Rust and Binaryen.
* [Rebuild the editor](tools/rebuild.py) with `python3 tools/rebuild.py sdk new-tree`. This restores the tracked editor from the public commit, takes prepared inputs from the full installation, regenerates locks and compares every editor file. Add `--native new-build/bin` to check a native rebuild.
* Repack with `python3 tools/pack.py new-tree/kit repacked`. Compare the four archive hashes with the release. The archive writer uses Python tarfile and liblzma. The installer tests run with `python3 tests/test_install.py`.

Both native artifacts were built in separate Linux directories with different worker counts and matched byte for byte. The build places the pinned psio crates under the Cargo workspace to make dependency paths relative. No Rust source, dependencies or lockfiles are changed. It was tested on Ubuntu 25.10 x86-64. A host with another system linker or C library can produce a different native executable.

The first distribution retains prepared Cargo libraries, the C++ service sysroot, web tools, test services and reference fixtures. The source for the compiler is separate from those prepared inputs. [Relocation](tools/relocate.py) documents the bootstrap conversion from the reviewed development kit. Fixed-width path changes to diagnostic data, compiler replacements and regenerated manifests are recorded in the installed `relocation.json`. The distributed SDK has its own identities. See [notices](NOTICE.md).
