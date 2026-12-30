# psinodew · Offline block replay

Open the generated **psinodew.html** directly on a disconnected computer. It starts a fresh worker and replays the signed service upgrade example. Select a block to inspect its state roots, row digest and delta identifier. The last executed block’s own delta ID is computed locally and awaits commitment by its successor. To replay another chain, choose **Open local files** and supply the chain ID and a trusted head ID independently of the files. A green **Native match** is available only for the built-in examples.

This is an experimental, non-voting linear replay engine for [Psibase 7bcb9f23](https://github.com/gofractally/psibase/tree/7bcb9f233ad3e6ac648e6627c89936587731245c). A trusted head fixes the exact history to replay. It does not prove that a head is current or irreversible. Each run discards its private memory on completion, cancellation or failure. No account, wallet, backend, network connection or app simulator is needed.

## Replay paths

Native genesis has height 2. Let H be the height encoded by the trusted block ID.

| Mode | Files from the chosen directory | Final state |
| --- | --- | --- |
| Full replay | 2 through H as `.pssz` signed blocks | Execute and check all blocks through H |
| Delta sync | 3 through H as `.header` and 2 through H−1 as `.delta` | Apply verified changes through H−1 |
| Catch up | Delta inputs plus the signed block at H | Apply through H−1, resume execution at H |
| Earlier handoff via the module | Headers through H, deltas through K, signed blocks from K+1 through H | Execute the entire suffix after K |

Names have at least eight decimal digits, e.g. `00000003.header`. Supply raw canonical PSSZ `SignedBlock` and `BlockHeader` values and native state delta files. Compressed server responses need decoding first. There is no snapshot bootstrap in this revision.

The header of N+1 commits to the length and Files identifier of the change set for N. For large deltas this can differ from a plain SHA-256 digest of the bytes. psinodew verifies the complete header path up to the trusted ID before it passes the first delta to the native applier. That path authenticates changes, without re-executing their transactions. Catch up restores the producer and authorization state from the joined revision before executing the suffix. Only a successful terminal check returns results.

## Use from a browser

The reusable files are `psinodew.mjs`, `worker.js` and `psinodew.wasm`. Package these as trusted program assets, separate from the chain input. The module does not fetch anything. The example below uses the host application's own already-loaded validator bytes, worker text and selected files.

```js
import { createReplayer, plan } from "./psinodew.mjs";

const run = createReplayer(validatorBytes, workerSource);
const byName = new Map(Array.from(selectedFiles, file => [file.name, file]));
const input = plan(chainId, trustedHeadId, "hybrid", name => byName.get(name));
const { head, rows } = await run(input, { signal: abortController.signal });
```

Use `"full"`, `"delta"` or `"hybrid"`. An optional fifth argument to `plan` sets the last height to apply by delta in hybrid mode. Values returned by the file resolver may be browser Files, Blobs or Uint8Arrays. The page reads requested files individually and transfers bytes to the worker. Only the host chooses the validator and pins. The worker receives no expected state, trace hashes or comparison data. A progress callback reports processing only. Treat all work as provisional until the promise resolves.

The HTML demonstration embeds the three [native examples](corpus/README.md), the same client and worker, and the Wasm. Its content policy denies network connections. It can run in a frame that permits scripts, blob workers and WebAssembly. Keep this validation worker and any future storage separate from untrusted app previews.

## Native code boundary

- [prepare.py](prepare.py) extracts immutable Psibase and psio commits to a private build directory. The original checkouts stay untouched. [src/lib.rs](src/lib.rs) calls the node's `fork_db::execute_block`, `set_head_executed`, `build_state_checksum`, `state_deltas::apply_block_delta`, `finish_join`, `BlockHeaderState::from_revision` and `load_auth_state`. The native header, signature, transaction proof, receipt, deployment and delta code runs in the worker.
- The port checks the full verifier code hash and the producer’s listed authorization services, using the current pin’s native claim logic. It runs indexing inline. It drains the native delta write log at completion and calls the original delta builder on that thread. The browser cannot open the node vault, mount local directories or map files. [link.py](link.py) removes unrelated service exports, replaces the excluded JS bindings with traps and limits the module's imports to two clocks.
- [storage](storage) reuses native cursor, accounting and memory code with pinned psitri delta stores and merged cursors. The temporary revision backend prunes previous revisions after each accepted block. The diagnostic path scans the native and service databases and hashes the entire ordered set of rows after each block. Its work grows with the state size.
- [engine](engine) reuses psizam admission, its type-changing tail-call transformation, host calls, guest limits and the claim-cost schedule. Wasmi executes the services inside the outer Wasm. It rejects the memory16 profile. The guest safety cap of two billion Wasmi fuel units per store is separate from consensus gas. Native Cranelift folding of complex index growth expressions may differ. The equivalence evidence applies to the tested chains.
- The worker defaults to a five-minute deadline and 128 MiB per input frame, configurable with `timeoutMs` and `maxFrameBytes` in the third argument to `createReplayer`. The validator has a 1 GiB linear memory maximum. A resource or unsupported-feature failure is a local replay failure. It cannot establish that the chain is invalid.

This phase does not implement IndexedDB persistence, peer discovery, live synchronization, checkpoint-set transfer, branch switching, fork choice, consensus voting or finality. The original PsiDE simulator remains the fast test and debugging tool. Neither these vectors nor the replay engine are added to app releases.

## Reproduce

The developer build uses Git, tar, Python 3, Rust 1.100.0 with the wasm32-unknown-unknown target and Binaryen wasm-opt (tested with 133). Supply Psibase and psio repositories containing the pinned commits. The default psio location is inside the Psibase checkout at `external/psio`. The storage adapter needs the psitri source from the node Cargo lock. Set `PSITRI_SRC` to its checkout or use the Cargo Git cache. Cargo commands here run offline and assume the locked dependencies have been fetched. Run from this directory.

```sh
export PSIO_SOURCE=/path/to/psio
export PSITRI_SRC=/path/to/psitri
PIN=/path/to/psibase
OUT=/path/to/new/psinodew-output
./build.sh "$PIN" "$OUT"
cargo +1.100.0 test --locked --offline --release --manifest-path "$OUT/stage/Cargo.toml" -p psinode-storage
./engine/test.sh "$OUT/stage/pin"
PSINODEW_STRESS=1 ./corpus/generate.sh "$PIN" "$OUT/native"
for case in vectors signed proofs; do
    diff -qr "corpus/$case" "$OUT/native/$case" || exit 1
done
node tests.mjs "$OUT/psinodew.html" "$OUT/browser.json" "$OUT/native/stress"
```

Only browser automation needs Node, Playwright Core and installed Chromium and WebKit binaries. Set `PW` to the absolute Playwright Core module path if it isn't installed locally. The optional stress directory exercises the file picker and a multi-chunk IPFS delta. The standard test executes every possible delta-to-block handoff in the three bundled examples, compares all reported rows across both engines, and checks negative cases on both sides of the handoff. Timing samples use five more runs of each mode against the service upgrade example, with a new worker each time.
