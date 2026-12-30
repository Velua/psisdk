# Preparing the multi-service SDK

The editor and psidk share one units graph. A project selects local crates through Cargo manifests and selects prepared artifacts through this graph. A normal project build runs offline. The preparation steps below are for SDK maintainers.

## What to review

* Pin the Psibase checkout, the provider schema catalog, each standalone client API source tree, the compiler, and the prepared base libraries. For a coordinated deployment, include the interfaces of the providers that will actually run together. An application that requires a newer Files method cannot assume every stock network has it.
* Generate the [Accounts C++ targets](prepare-accounts.md) from the reviewed headers and compiler. The service and query source files remain in the application. Building Accounts requires the C++ and Rust packs.
* Build the [Rust supplements](supplements/README.md) with the same compiler and target as the base. A direct crate binding records its version, features and exact compiled filename. The planner resolves enabled optional dependencies and local paths before scheduling the jobs. An unprepared feature set needs a new SDK build.
* Review the service hashes and scenario metadata in the [simulator](simulator/README.md). Materialize its compressed fixture using the pinned packages. The release contains the fixture and can compile the test-chain modules offline.
* Review each binary site dependency by its Files handle and SHA-256. The filename under the asset input directory is its SHA-256. A project declares a reference such as `site/example.wasm.handle`. A build and a browser test both verify the referenced bytes. Directory names on the maintainer's machine do not appear in the application descriptor.

## Runtime changes

The desktop integration adds four client-plugin methods to the pinned Psibase source through [desktop-host.patch](desktop-host.patch). It requires a compatible Supervisor and Vault at runtime. A compilation check does not exercise the host permissions or sign a request.

Rebuild the plugin runtime and every precompiled client of that runtime in the same operation. Rust's crate identity can stay the same when the library bytes change. Linking an original consumer alongside a changed runtime then fails even though the package name and version agree. This profile replaces the client runtime, ClientPicture, the NFT API and the Tokens API as a group. It also builds the standalone client APIs against the selected runtime. The packer rejects partial replacements and rewrites explicit base externs.

## Check prepared Rust imports

For the 25 units projects in the acceptance set, the additional [compiler records](base-bindings.json) identify 32 base libraries that otherwise resolve by filename. Each record binds the package version, feature flags and target to the actual compiled bytes. The offline audit loads each project's manifests, verifies the selected archives, replays the SDK planner with the recorded constraints, and requires identical links. A source directory passed to this tool must be a trusted local checkout. This review runs separately from the installed build. The current runtime can still accept a new requirement by unique filename alone.

```sh
node tools/check-unit-bindings.mjs "$prepared_units" "$apps"/*/ --output requests.json
```

To reproduce the records, use the retained Cargo build directory and the separate pinned platform build. The script matches compiler arguments to Cargo fingerprints and archive hashes. It maps original build paths to the supplied directories. Those paths are absent from the review output.

```sh
python3 -B tools/recover-bindings.py requests.json "$cargo_build" "$platform_build" "$PWD" > recovered.json
cmp recovered.json tools/base-bindings.json
```

## Current optimization limit

The pinned base Rust pack contains precompiled WebAssembly objects. The compiler can optimize a project at link time only where it has LLVM bitcode. In particular, a normal app build passing does not establish cross-library LTO. The separate check below currently fails on the base pack because the precompiled `psio` recipe is missing from `libraryProfiles`. Keep this check in the release review.

```sh
node --test --test-name-pattern='the pinned platform rlibs' "$installed/ide/test/rust-lto.test.mjs"
```

A future LTO pack needs all platform recipes, including `psibase_checker_list`, compiled from the same platform revision. Rebuild the dependent libraries, select consistent compiler flags for the browser and native units drivers, and regenerate the inventories before changing any project locks.

## Rebuild and check

Use disposable input trees. For the current client runtime use Psibase `7bcb9f233ad3e6ac648e6627c89936587731245c`. Include the reviewed Ai client API in `packages/user/Ai/client-plugin/api` from `aa4856120b383fa9ed389eef5193d2b5895290dd`. Apply the desktop patch inside that disposable tree. Supply the standalone Git, GitHub and App Store sources as sibling projects under the apps directory. Tickets points at the reviewed source snapshot including its core and shared files.

```sh
git -C "$pin" apply "$PWD/tools/desktop-host.patch"
node --max-old-space-size=10000 tools/prepare-platform.mjs \
  "$base/ide" "$pin" "$apps" "$tickets" "$platform" --desktop
python3 tools/extend-units.py "$base_graph" "$prepared_units" \
  "$platform" "$supplements" --fixture "$kit" --asset "$asset"
python3 -B tests/test_supplements.py
node --stack-size=12288 tests/check-client-bindings.mjs "$installed" "$installed_units" "$previous_kit"
PSI_EDITOR="$installed/ide" node --test tests/cpp-units.mjs \
  tests/unit-roles.mjs tests/fixture-order.test.mjs
```

Start with the reviewed base units graph and its existing blobs. The command writes an extended manifest, new content-addressed files and the site asset inventory into the staging directory. Keep the platform source digests and supplement recipe with the maintainer record. Compare the regenerated graph with the approved graph before packaging. Use the standard SDK lock process to review changed inputs. The packer checks the complete inventory and lock.

For an existing full install, the independent repack check uses `tools/rebuild.py` for the base and `tools/pack_units.py` for the units profile. Supply `--base-ide` when the installed units tree reuses compiler files from the base. Compare the archive digests and Files handles, including the native inventory. The browser routing table is derived from the checked inputs. It does not include itself in its own digest list.

Finally run a clean deployment-folder comparison on the same source and lock across both tools. The editor's Tests view and `psidk test` must run the same checks. For the self-hosted editor, open its generated site, verify the editor package using its own worker, cache the Rust tools, disconnect, and verify a second project. Use [the hosted editor check](../tests/hosted-pside.mjs) for that last step.

## Updating the transaction runtime

The 0.3 Cargo and units profiles share one build of the runtime, ClientPicture, NFT and Tokens. To refresh both profiles for a new release, materialize the previous installation in disposable folders, including the aliases listed in `native/units.json`. Compare the source digests in the output of `prepare-platform.mjs --desktop` with the reviewed `tools/platform-sources.json`. Run `python3 tools/refresh-platform.py "$platform" "$kit/ide" "$expanded_units"` before regenerating profile locks. This updates all explicit externs and removes superseded libraries from the working copies.

Use `lock-sdk.mjs` and `lock-self.mjs` to generate base locks in the prepared editor. Refresh the example pins, prefetch list, source setup inventory and the units profile using the Files inventory produced by `profileIdentity`. The Cargo and units check links the runtime against both API crates and the picture library. The optional previous kit argument verifies that the compiler still rejects stale clients.
