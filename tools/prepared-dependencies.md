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

### Import once and build offline

For offline installation, put each export under `CACHE/<folder-CID>/` and run the following from the parent of the project.

```sh
psidk deps fetch source --source CACHE
psidk deps fetch source
psidk deps check source
psidk build source --out release
psidk verify release
```

The first command imports the required folders. The second checks that the complete set can be resolved locally. Use `--github` for pinned public GitHub exports or `--network URL` for Files. A fetch leaves the checkout unchanged. The optional `--out NEW_DIR` creates a copy containing only the project and its pins. Compiler jobs never perform a dependency fetch.

The CLI stores one object per distinct file and a folder index under `~/Library/Caches/psidk/providers-v1` on macOS and `$XDG_CACHE_HOME/psidk/providers-v1` on Linux (default `~/.cache/psidk/providers-v1`). Set `PSIDK_DEPENDENCY_CACHE` to an absolute directory to relocate it. The compiler cache is independent. A clean build or Verify still uses verified source dependencies.

In PsiDE use **Dependencies** to select the export directory or a permitted provider. Pinned files appear as read-only entries. One IndexedDB database holds the objects for projects on that browser origin. A different port, browser profile or device requires a separate import. Browser storage can be cleared or evicted. Keep the original exports for recovery.

A mount exists in the build view only. Both hosts verify the folder CID against the lock before use, including embedded starters and provider sidecars. A changed or partial mount fails even when the correct bytes are in the cache. Source snapshots keep their locks. They omit every mounted directory. Release verification fails when a required CID is unavailable or a snapshot tries to supply its own mounted bytes.

### Site assets

A page can reference a prebuilt WebAssembly dependency with a file such as `site/renderer.wasm.handle`. Its single line contains the Files handle of the module. The pinned input folder has a `unit-assets.json` object whose keys are those file handles. Each value has `sha256` and `bytes` fields. The file with that SHA-256 hex name sits next to the index. The compiler verifies the folder CID, input size, hash, file handle and Wasm encoding before emitting `site/renderer.wasm`. It does not run the module. The browser test compiler performs the same checks. Extra compiled binaries in application sources are refused.

### Simulator

Apps using chain scenarios pin a separate `inputs/simulator` package. It can contain the test-chain engine and locally simulated plugins. Projects can pin the debugger separately under `inputs/debugger`. Each plugin digest must agree with the package’s `live.lock`. The hosted IDE and its embedded examples use the same dependency mechanism. Neither the test engine, debugger nor boot kit is bundled into an App Store release. Application services, plugins and explicitly declared runtime assets still ship normally. Validation of the bytes does not authenticate a live deployment or confer live account permissions.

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
