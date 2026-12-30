# Run PsiDE from a Git checkout

Use Node 22.13 or newer. Start in the `ide/` directory of your PsiSDK checkout. A standalone copy of this directory works too.

Git carries the IDE sources and [the input manifest](source-setup.json). The manifest lists each prepared file and its length. The installer uses Node built-ins, reads no wallet or account credentials, and executes no code from the donor. There is no npm install step.

For normal use, install `psidk` and use `psidk web`. The steps below are for maintainers. App examples, provider schemas and test networks are project dependencies. Open the relevant app checkout with its own `dependencies.lock`.

## Restore from a trusted kit

Use a prepared PsiDE directory or an unpacked source kit from the same release. Pass the installation’s `ide/` directory containing the `sdk/` inputs.

```sh
cd ide
node source-setup.mjs --from /path/to/sdk/ide
node source-setup.mjs --check
node pside.mjs web
```

Open the loopback URL printed by the last command. Stop it with Ctrl+C. The source checker authenticates each file and recomputes the SDK locks, including tracked compiler drivers. The check works offline.

### Install one language

Use `--sdk cpp` or `--sdk rust` with either `--from` or `--site`. Both include the Web compiler. Install both packs for mixed-language projects. The C++ selection includes the service runtime, PSIO, Psibase headers, libc++ and a Boost subset. Applications supply the headers for their service dependencies.

Repeat the command with the other language to add it to the same checkout. For example, start with C++, check it offline, then add Rust and check the complete installation.

```sh
node source-setup.mjs --from /path/to/sdk/ide --sdk cpp
node source-setup.mjs --check --sdk cpp
node source-setup.mjs --from /path/to/sdk/ide --sdk rust
node source-setup.mjs --check
```

The selected check verifies each required file and any already installed files from the other language. It recomputes all five locks using the reviewed manifest for omitted files. Only the complete check requires both compilers.

## Restore from a chain

Use a PsiDE origin serving the same prepared release. The script requests the files listed in the prepared manifest. For a local Files release containing `site/sdk`, pass the root to `--from`.

```sh
node source-setup.mjs --site https://pside.network.example
node source-setup.mjs --check
```

Only the requested app origins receive file requests. Redirects and embedded credentials are rejected. HTTP is available only on loopback. For a private CA, use Node's `NODE_EXTRA_CA_CERTS` with the trusted CA file. Check that the network permits direct downloads of large Wasm modules. See the manifest for the exact file sizes.

## Terminal checks

The platform-specific `clpsi` executable is optional. Use a matching local build on your PATH. On Apple silicon, a kit containing the pinned macOS binary also supports the following commands.

```sh
node source-setup.mjs --from /path/to/sdk/ide --with-clpsi
node source-setup.mjs --check --with-clpsi
```

Only a local kit can supply this executable. Browser automation separately needs Playwright and the requested browsers. See [the project README](README.md) for the test matrix.

## Integrity and recovery

Trust the Git revision containing the script and manifest. File checks establish equality with those reviewed inputs. They cannot establish who built the original compilers or whether the compilers are trustworthy. Review the kit's provenance separately.

Setup stages missing files on the same filesystem and verifies the entire selection before installing complete files through hard links. It refuses links, special files, conflicting contents and unexpected files under the managed SDK and module directories. It leaves existing files in place. If the operation is interrupted, rerun it. For a version mismatch, use a clean checkout and a matching donor. Keep your edits and avoid replacing the manifest to bypass an error. Keep prepared directories and any interrupted `.source-setup-*` staging directory out of Git.

## Pin a new kit or native clpsi

Only maintainers updating a reviewed release should regenerate the manifest. In a fully prepared directory containing all SDK files, modules and the intended `bin/clpsi`, run the following. The script emits deterministic JSON on stdout and verifies the profile locks before producing output.

```sh
node source-setup.mjs --print-manifest > source-setup.json.new &&
  mv source-setup.json.new source-setup.json &&
  node source-setup.mjs --check --with-clpsi
git diff -- source-setup.json
```

For a native-only refresh, expect only the `bin/clpsi` length and digest to change. Review any other differences before including the manifest in the release. Keep native tools and development SDKs containing absolute build paths private.

## Reproduce the hosted PsiDE folder

Open a reviewed checkout of [PsiDE](https://github.com/gofractally/pside) with the selected SDK. Fetch the provider packages pinned by its `dependencies.lock` before going offline. Use the ordinary project compiler and verification path.

```sh
psidk deps fetch pside --github --out ready
psidk build ready --out release
psidk verify release
```

The compiler binaries and platform libraries remain bootstrap inputs. Rebuilding those inputs is a separate maintainer task.
