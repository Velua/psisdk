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

### Guest service libraries

The base Cargo and units profiles can share the same rebuilt guest libraries. [The recipe](guest-platform.json) pins the Psibase commit, compiler, Cargo inputs, edited source hashes and resulting archives. The platform retains the token wire types needed by query schemas and resource accounting. The separate Tokens, NFT and Invite service wrappers are imported by projects from provider packages. Other platform services such as deployment and Files remain coupled to the upstream platform library.

For an installation with the reviewed replacement, start with the candidate above. Set `psibase` to a local Git repository containing the pinned upstream objects. The script reads blobs from that commit without using the working tree. The first command checks the inputs without running the compiler.

```sh
node tools/prepare-guest.mjs "$candidate/kit/ide" "$psibase" --check
node --stack-size=12288 --max-old-space-size=8192 tools/prepare-guest.mjs "$candidate/kit/ide" "$psibase" "$guest"
python3 -B tools/generic-sdk.py --input "$previous" --guest "$guest" --out "$review"
python3 -B tests/test_generic_sdk.py
```

The guest overlay replaces both the main platform library and the service library that links it. The corresponding blob names, prefetch list, profile locks and compiler records are regenerated together. Omitting `--guest` retains the original platform service interfaces.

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
