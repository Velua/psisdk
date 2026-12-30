# Compiler inputs and provider packages

An installed profile contains the tools, the Psibase platform ABI, system libraries and a prepared set of third-party crates. `pside.lock` identifies this compiler profile. A project selects its services, client APIs, additional libraries, runtime assets and simulator separately through `dependencies.lock`. Upgrading another app does not require rebuilding the toolchain.

## Prepare an application

Pin each exported directory by its Files folder CID under `packages` in the consumer’s `dependencies.lock`. The `publisher` field identifies the account. A repository revision and HTTPS locations describe where to find the bytes. The CID covers the complete directory and remains the authority when two locations disagree. Review the publisher and the contents before accepting a new pin.

| Project path | Contents |
| --- | --- |
| `deps/<account>/` | The provider’s selected contract, optional live or client API description, bindings and public headers |
| `libraries/<crate>/` | Rust source and Cargo metadata, including any reflected schema input needed by that crate |
| `inputs/<name>/` | Other immutable project data, including runtime assets, C++ target descriptions and test fixtures |

Keep consumer tests and custom documentation outside imported folders. Keep each source library in its own root. A library cannot use a relative path to escape into consumer sources. Pin its other source dependencies separately. The planner resolves activated Cargo features, imports and aliases before scheduling compiler jobs. A third-party crate outside the prepared set still needs an appropriate source package or a new prepared compiler profile.

A complete checkout can be built offline. To populate missing directories from a local cache, put each verified export under `CACHE/<folder-CID>/` and run these commands from the parent of the source directory.

```sh
psidk deps fetch source --source CACHE --out ready
psidk deps check ready
psidk build ready --out release
psidk verify release
```

For pinned exports in public GitHub repositories use `--github` instead of `--source CACHE`. For Files use `--network URL`. Fetch into a new directory. Existing imported folders are verified as a whole, so a partial or edited package fails verification. Compiler jobs do not fetch from the network.

### Site assets

A page can reference a prebuilt WebAssembly dependency with a file such as `site/renderer.wasm.handle`. Its single line contains the Files handle of the module. The pinned input folder has a `unit-assets.json` object whose keys are those file handles. Each value has `sha256` and `bytes` fields. The file with that SHA-256 hex name sits next to the index. The compiler verifies the folder CID, input size, hash, file handle and Wasm encoding before emitting `site/renderer.wasm`. It does not run the module. The browser test compiler performs the same checks. Extra compiled binaries in application sources are refused.

### Simulator

Apps using chain scenarios pin a separate `inputs/simulator` package. It can contain the test-chain engine and locally simulated plugins. Projects can pin the debugger separately under `inputs/debugger`. Each plugin digest must agree with the package’s `live.lock`. The hosted IDE uses a separately pinned kit to compile its own simulator. These fixtures belong to the source being tested. Validation of the bytes does not authenticate a live deployment or confer live account permissions.

## Prepare or reproduce the toolchain

The SDK maintainer can extract generic compiler inputs from a reviewed full installation of the previous combined kit. Use Python 3.11 or newer in a full source checkout with the pinned bootstrap revision available to Git. Work in a new output directory. For a partial donor add `--cpp SECOND_KIT` pointing to a matching install with the C++ assets.

```sh
python3 -B tools/generic-sdk.py --input "$previous" --out "$candidate"
```

The command regenerates six profile identities and builds the common, Rust, C++ and units archives. Review the generated kit and `pins/` in the output folder. To refresh this checkout’s tracked inventories and lock files, pass `--write-pins` to a new run. The native executable embeds the reviewed manifests, so build it afterwards. `--reuse PREVIOUS_OUTPUT` may reuse unchanged large archives from a trusted local run.

### Rust platform selection

Cargo and Units projects contain a separate `platform.lock`. Standalone Rust, C++ and web templates use their existing tools. The two fields that select platform code are the Files folder CID (`handle`) and a compiler compatibility digest (`abi`). The lock also has `format` set to 1. Commit the small lock with the source. Keep the libraries outside the project.

Supply the network's verified package at `CACHE/<handle>/`. The package contains exactly `abi.json`, `libpsibase.rlib` and `libpsibase_service-93cb2e1d71b05438.rlib`. In PsiDE, open **Dependencies → Choose platform folder** to import the matching directory. Under `psidk web` the editor can also read a previously installed platform on loopback. From the CLI, `psidk deps fetch PROJECT --source CACHE` imports the selected platform along with the other local packages. To install or check it separately, run

```sh
psidk platform install PROJECT --source CACHE
psidk platform check PROJECT
psidk build PROJECT --out result --profile release
psidk verify result
```

The platform store is `platforms-v1/<handle>` under the dependency cache. Set `PSIDK_DEPENDENCY_CACHE` to an absolute directory for an isolated cache. No implicit network request is made. A missing package fails before compilation. Restore a corrupt copy by removing the affected CID directory and importing it again. The page also offers **Remove browser copy**.

Changing the project's lock selects another guest for that build and invalidates cached compiler results. The native executable, SDK packs and profile locks stay unchanged for compatible versions. The compiler checks the folder CID, exact filenames, contents, compiler, target and link ABI. The package can only supply the two guest libraries. Compiler flags, JavaScript and mount paths are never loaded from its recipe. The lock must come from a trusted project or network. The CID authenticates the bytes relative to that lock, and the ABI digest identifies the specific compiler, Rust metadata, macros and dependency closure. Neither proves a chain accepts the transaction format emitted by the selected guest. Test the applications, client bindings and simulator against the intended chain pin before deployment.

The network owns the recipe and the package. The SDK checks its own compiler inventory with `tools/check-platform.mjs` as part of pack creation. An incompatible toolchain requires a new reviewed ABI. The service interfaces of individual applications still come from provider CIDs.

### Platform client runtime

To rebuild the platform client runtime, apply [desktop-host.patch](desktop-host.patch) to a clean disposable Psibase checkout at the revision in [inputs.json](../inputs.json). The runtime requires compatible Supervisor and Vault services. Its source inventory is [platform-sources.json](platform-sources.json). Use the matching compiler and target for any [third-party supplements](supplements/README.md).

```sh
node --max-old-space-size=10000 tools/prepare-platform.mjs "$base/ide" "$pin" "$platform"
python3 -B tools/extend-units.py "$base_graph" "$prepared_units" "$platform" "$supplements"
python3 -B tests/test_supplements.py
python3 -B tests/test_install.py
node --stack-size=12288 tests/check-client-bindings.mjs "$installed"
PSI_EDITOR="$installed/ide" node --test tests/cid-assets.mjs tests/cid-rust.mjs
```

The installed compiler graph must contain one matching client runtime. Service client crates compile from application sources against this runtime. Old clients prelinked against another version can cause colliding Rust crate IDs even when the package versions agree.

Use `tools/rebuild.py` for an independent reproduction from an existing full installation. Use `tools/pack_units.py` with `--base-ide` to verify aliased compiler files and rebuild the units archive. Compare archive SHA-256 digests, Files handles, and actual release files across both tools. The browser routing table excludes its own digest. Its final bytes are checked by the native inventory.

## Limits

Compiler profiles pin ordinary platform encodings and shared library versions. They do not establish that a chain currently runs a particular provider. Before deployment, compare the pinned contracts with the intended chain. Only libraries containing LLVM bitcode participate in cross-library link-time optimization. The presence of a verified WebAssembly object alone does not establish LTO.
