# psinodew · Live delta sync and offline block replay

Use the [live Psinet PWA](live/README.md) to follow a signed CFT or BFT chain. The finality panel shows the current committee, verified signers, quorum and most recent producer change. The browser verifies finality and commits each verified batch to a local PsiTri database. It can reopen while disconnected and resume when the node returns. A trusted install supplies the chain and genesis policy pins. No signing keys or document access are required.

## PsiDE test networks

The [static browser test network](home/STATIC.md) discovers the checkpoint’s app sites and launches Home, Wallet and App Store on separate origins. Local subscriptions deliver native UI events through the Supervisor protocol. The local branch executes approved transactions against deployed services, returns per-action results, and replays committed blocks on restart. App Store membership, reviews, and Home grid changes work offline. The site runs from ordinary static files, independently of the live sync bridge.

## Local file replay

Use the [installable PWA](#close-and-resume-the-pwa) for a persistent chain. For an in-memory test open **psinodew.html** directly on a disconnected computer. It starts a fresh worker and replays the signed service upgrade example. Select a block to inspect its state roots, row digest and delta identifier. The last executed block’s own delta ID is computed locally and awaits commitment by its successor. To replay another chain, choose **Open local files** and supply the chain ID and a trusted head ID independently of the files. A green **Native match** is available only for the built-in examples.

This is an experimental, non-voting linear replay engine for [Psibase 7bcb9f23](https://github.com/gofractally/psibase/tree/7bcb9f233ad3e6ac648e6627c89936587731245c). In file replay, a trusted head fixes the exact history to replay. It does not prove that a head is current or irreversible. Each run frees its worker when it finishes, stops or fails. An IndexedDB session retains committed progress across worker and browser restarts. No account, wallet, backend, network connection or app simulator is needed.

## Close and resume the PWA

For a local install, use the following command and open [psinodew](http://127.0.0.1:8773/) on the same computer.

```sh
python3 pwa/serve.py "$OUT/pwa"
```

Alternatively, serve the five generated files under `$OUT/pwa` from a dedicated HTTPS origin. Use the same origin and browser profile each time. The service worker checks and saves the shell, manifest and icons. After **Ready offline** appears, install the app from the browser. The local server may then be stopped. Only the five packaged resources and their root route are available through the worker. This file-only package never fetches blocks. A separate live build explicitly enables the read-only validation feed.

**In memory** is the default for tests and for the self-contained file. Each run starts empty and writes no chain records. For a resumable node select **IndexedDB**, choose a replay mode and run it once. Wait for the import to finish before closing. Queued frames remain on the device and the PWA resumes automatically on launch. The app can request persistent website storage. The browser controls whether it is granted, and clearing site data removes saved state. No access to a folder, keychain or wallet is needed. Selection of individual input files is optional.

The launcher remembers the most recently imported session in the same database transaction that makes its queue available. While that import is incomplete, the last committed chain state stays intact. If interrupted during import, select the input files again. **Remove saved state** asks for confirmation before deleting the selected chain and validation history. Full execution has its own history. Delta sync and catch up share a separate history so a joined state can never count as a fully executed prefix.

### Extending a saved chain

Suppose the trusted head was 32. Delta sync persisted block 31 and the ID of header 32. For a new trusted head of 37, supply headers 33–37 and deltas 32–36. Choose **Catch up** to also execute signed block 37. To switch directly from delta sync to catch up at the original anchor, supply just signed block 32. After an executed checkpoint, include its immediate successor header when joining by delta again. For an execution-only node, supply only new signed blocks.

### Commit and recovery rules

- [store.mjs](store.mjs) keeps a separate head for each chain and history. All frame imports are untrusted until the validator checks them. Only a completed strict IndexedDB transaction publishes a commit. The head update, removal of consumed input and replacement of old state are atomic. A stale window cannot overwrite a newer revision.
- [src/state.rs](src/state.rs) encodes the native database, service state and covered event tables as a state-delta base. The footer binds the format version, chain, head, native state checksum, head delta reference and outgoing consensus code needed during transitions. The streaming cursor writes complete records in pages targeting 1 MiB and reads saved pages by byte offset. Earlier 4 MiB pages remain readable. Full block logs, external file content, node-local rows and derived history indexes are outside this state.
- For local imports the first and last deltas of an initial batch produce checkpoints. Between them the verified delta and its authenticating header form a bounded journal. Compaction happens before a 32nd entry or 8 MiB of journal data would accumulate. On an interrupted run the validator reloads the checkpoint, checks its digest, consensus state, deployment head, limits and checksum, and validates up to 31 journaled deltas against the committed successor ID. The remainder of the queue then goes through ordinary validation. A successful batch drains its queue and journal. A signed suffix commits only upon reaching the trusted tip. Interrupted execution restarts that suffix.
- The trust assumption is the same as for a local node database. A trusted origin and local profile must protect the application and stored commitments. Local checks catch corruption. A party able to replace **both** the state and its local trust record could replace the checkpoint. Never accept a checkpoint and its claimed digest together from an untrusted peer.
- Allow space for the import queue, old and new checkpoints during a swap, and the live working file. The checkpoint covers the verified state at its saved height. It does not retain archival history.

## Paged PsiTri in the live validator

Under **Working storage**, **Auto** selects the origin private file system (OPFS) when the dedicated worker can open a synchronous file handle. The [storage settings](live/README.md) also offer required OPFS, an in-memory database with IndexedDB recovery, and a memory-only test mode. The local file replay panel keeps its existing in-memory engine.

The [storage adapter](storage/rows.rs) uses the pinned [PsiTri radix engine](storage/radix/stage.py) for both pending changes and committed rows in paged mode. Independent snapshots share immutable objects. A single worker owns the [object heap](storage/heap.rs) and exclusive access to its OPFS database. Each read returns an owned key or value. Native traversal code can borrow its operation's copies. A later read can evict any page without invalidating previous results.

The default cache can hold 32 MiB of 64 KiB pages. Frames are allocated as needed. A sparse directory maps addresses within 32 MiB segments. A miss reads the requested page and verifies its SHA-256 digest. Aging frequency counters protect up to three quarters of the cache. Recent accesses get a second chance. Under pressure scans recycle about five percent of the frames.

The [commit path](src/durable.rs) flushes dirty pages without evicting them. It saves the [radix control blocks](storage/radix/image.rs), [root graph](storage/radix/database.rs) and finality record in the same generation. A new worker can resume immediately after the last complete generation, even after a forced termination. It reconstructs the address map and reference counts without reinserting the rows. It reads the head and authorization state on demand. **On reopen** can also warm up to 1 MiB of frequently reused pages.

See the [recovery protocol](live/README.md#working-storage) for the fault model, size limits, migration and fallback behavior. The validator, page cache and control blocks share the 1 GiB linear memory budget. The chain can exceed the cache size.

## Replay paths

Native genesis has height 2. Let H be the height encoded by the trusted block ID.

| Mode | Files from the chosen directory | Final state |
| --- | --- | --- |
| Full replay | 2 through H as `.pssz` signed blocks | Execute and check all blocks through H |
| Replay without claims | 2 through H as signed blocks | Same execution and header checks, trust producers for transaction claim proofs |
| Delta sync | 3 through H as `.header` and 2 through H−1 as `.delta` | Apply verified changes through H−1 |
| Catch up | Delta inputs plus the signed block at H | Apply through H−1, resume execution at H |
| Earlier handoff via the module | Headers through H, deltas through K, signed blocks from K+1 through H | Execute the entire suffix after K |

The module accepts `"transition"` for replay without claims. This uses the native producer-trust switch. Its saved history stays separate from full validation, joined histories and live sessions. Use full replay when transaction claim validity must be checked independently.

Names have at least eight decimal digits, e.g. `00000003.header`. Supply raw canonical PSSZ `SignedBlock` and `BlockHeader` values and native state delta files. Compressed server responses need decoding first. Snapshot recovery is restricted to checkpoints created locally.

The header of N+1 commits to the length and Files identifier of the change set for N. For large deltas this can differ from a plain SHA-256 digest of the bytes. psinodew verifies the complete header path up to the trusted ID before it passes the first delta to the native applier. That path authenticates changes, without re-executing their transactions. Catch up restores the producer and authorization state from the joined revision before executing the suffix. Only a successful terminal check returns results.

## Use from a browser

The reusable generated files are `psinodew.mjs`, `store.mjs`, `worker.js` and `psinodew.wasm`. Use the output of the packager, which combines the storage helper and worker. Package these as trusted program assets, separate from the chain input. The module does not fetch anything. The example below uses the host application's own already-loaded validator bytes, worker text and selected files.

```js
import { createReplayer, plan } from "./psinodew.mjs";

const run = createReplayer(validatorBytes, workerSource);
const byName = new Map(Array.from(selectedFiles, file => [file.name, file]));
const input = plan(chainId, trustedHeadId, "hybrid", name => byName.get(name));
const { head, rows } = await run(input, { signal: abortController.signal });
```

Use `"full"`, `"delta"` or `"hybrid"`. An optional fifth argument to `plan` sets the last height to apply by delta in hybrid mode. Values returned by the file resolver may be browser Files, Blobs or Uint8Arrays. The page reads requested files individually and transfers bytes to the worker. Only the host chooses the validator and pins. The worker receives no expected state, trace hashes or comparison data. Events marked `commit` are emitted after durable commits. Other progress events are provisional. The returned `rows` contain only newly applied blocks, and `lastRow` describes the saved tip on a clean reopen.

```js
const saved = await run.status(chainId, "delta");
const changes = plan(chainId, trustedHeadId, "delta", n => byName.get(n), undefined, saved);
await run(changes, {storage:"durable", progress:event=>console.log(event)});

// After a restart, pass the known chain ID. No file handles are required.
const resumed = await run.resume(chainId, "delta");
console.log(resumed.head.height, resumed.saved.checkpointBytes, resumed.replayed);
```

`run.clear(chainId, mode)` removes that history and pending files. The sample launcher uses the optional session field to remember the last UI selection. Hosts embedding the module choose which chain to open.

The HTML demonstration embeds the three [native examples](corpus/README.md), the same client and worker, and the Wasm. Its content policy denies network connections. It can run in a frame that permits scripts, blob workers and WebAssembly. Keep this validation worker and its storage separate from untrusted app previews.

## Native code boundary

- [prepare.py](prepare.py) extracts immutable Psibase and psio commits to a private build directory. The original checkouts stay untouched. [src/lib.rs](src/lib.rs) calls the node's `fork_db::execute_block`, `set_head_executed`, `build_state_checksum`, `state_deltas::apply_block_delta`, `finish_join`, `BlockHeaderState::from_revision` and `load_auth_state`. The native header, signature, transaction proof, receipt, deployment and delta code runs in the worker.
- The port checks the full verifier code hash and the producer’s listed authorization services, using the current pin’s native claim logic. It runs indexing inline. It drains the native delta write log at completion and calls the original delta builder on that thread. The browser cannot open the node vault, mount local directories or map files. [link.py](link.py) removes unrelated service exports, replaces the excluded JS bindings with traps and limits the module's imports to two clocks and the worker's synchronous page read, write and flush functions. File-only sessions supply disabled pager functions.
- [storage](storage) reuses native cursor, accounting and memory code with pinned PsiTri delta stores and merged cursors. Live paged mode selects the radix backend described above. The temporary revision backend prunes previous revisions after each accepted block. The diagnostic path scans the native and service databases and hashes the entire ordered set of rows after each block. Its work grows with the state size.
- [engine](engine) reuses psizam admission, its type-changing tail-call transformation, host calls, guest limits and the claim-cost schedule. Wasmi executes the services inside the outer Wasm. It rejects the memory16 profile. The guest safety cap of two billion Wasmi fuel units per store is separate from consensus gas. Native Cranelift folding of complex index growth expressions may differ. The equivalence evidence applies to the tested chains.
- The file worker defaults to a five-minute deadline and 128 MiB per input frame, configurable with `timeoutMs` and `maxFrameBytes` in the third argument to `createReplayer`. The validator has a 1 GiB linear memory maximum. A resource or unsupported-feature failure is a local replay failure. It cannot establish that the chain is invalid.

Live verification supports signed CFT and individual-signature BFT. The [five-node test](live/node/MESH.md) covers a change of algorithm and a BFT committee replacement. Fresh delta sync streams a [native attested merged delta set](live/README.md#merged-delta-sync) one IPFS leaf at a time, then follows individual deltas. Aggregate certificates, peer discovery, fork choice and consensus voting remain outside this implementation. The original PsiDE simulator remains the fast test and debugging tool. Neither these vectors nor the replay engine are added to app releases.

## Reproduce

The developer build uses Git, tar, Python 3, Rust 1.100.0 with the wasm32-unknown-unknown target and Binaryen wasm-opt (tested with 133). Supply Psibase and psio repositories containing the pinned commits. The default psio location is inside the Psibase checkout at `external/psio`. The storage adapter needs the psitri source from the node Cargo lock. Set `PSITRI_SRC` to its checkout or use the Cargo Git cache. Cargo commands here run offline and assume the locked dependencies have been fetched. Run from this directory.

```sh
export PSIO_SOURCE=/path/to/psio
export PSITRI_SRC=/path/to/psitri
PIN=/path/to/psibase
OUT=/path/to/new/psinodew-output
./build.sh "$PIN" "$OUT"
cargo +1.100.0 test --locked --offline --release --manifest-path "$OUT/stage/Cargo.toml" -p psinode-storage -p webtri
./engine/test.sh "$OUT/stage/pin"
PSINODEW_STRESS=1 ./corpus/generate.sh "$PIN" "$OUT/native"
for case in vectors signed proofs; do
    diff -qr "corpus/$case" "$OUT/native/$case" || exit 1
done
node tests.mjs "$OUT/psinodew.html" "$OUT/browser.json" "$OUT/native/stress"
```

Only browser automation needs Node, Playwright Core and installed Chromium and WebKit binaries. Set `PW` to the absolute Playwright Core module path if it isn't installed locally. The optional stress directory exercises the file picker and a multi-chunk IPFS delta. The standard test executes every possible delta-to-block handoff in the three bundled examples, compares all reported rows across both engines, and checks negative cases on both sides of the handoff. Timing samples use five more runs of each mode against the service upgrade example, with a new worker each time.

### Persistence tests

Use the [native Psinet harness](psinet/README.md) to generate the full and long histories for the final four commands. These scripts use temporary profiles. On macOS the installed-app harness stages the app, profile, test home, input files and Chrome for Testing under a private directory in `/private/tmp`. It tests offline recovery with the loopback server shut down, kills only its own browser, moves its private source files out of reach and checks two subsequent launches. If necessary set `CHROME` to the executable inside a Chrome for Testing bundle.

```sh
node --test pwa/sw.test.mjs opfs.test.mjs
node persistence-tests.mjs "$OUT/psinodew.html" "$OUT/recovery.json"
node long-recovery.mjs "$OUT/psinodew.html" "$LONG" "$OUT/compaction.json"
node measure.mjs "$OUT/psinodew.html" "$FULL" "$OUT/chromium.json" chromium
node measure.mjs "$OUT/psinodew.html" "$FULL" "$OUT/webkit.json" webkit
node pwa/verify.mjs "$OUT/pwa" "$OUT/installed.json" --real "$FULL"
```

The measurements distinguish logical payload, browser origin usage, files allocated for IndexedDB and Wasm linear memory. Chromium renderer RSS uses process samples and includes the page and worker. Browser process launch time and the supply of local files are outside the worker timer.


### OPFS page benchmarks

Use a [signed large-state capture](live/node/large/README.md) or run the capture script with `--mesh` in a running [five-node fixture](live/node/MESH.md) directory that contains `run/prod/sock` and `run/proof/pin.json`. The mesh must have an attested merged set larger than 8 MiB. Pass `--bft` after the page list for a BFT capture with a certificate at each sampled successor. Choose a new directory for the packaged site.

```sh
node live/opfs-bench.mjs "$OUT/psinodew.wasm" "$CAPTURE" chromium 4 heap > memory.json
node live/opfs-bench.mjs "$OUT/psinodew.wasm" "$CAPTURE" chromium 4 16,32,64,128 > pages.json
node live/opfs-bench.mjs "$OUT/psinodew.wasm" "$CAPTURE" chromium 1 64 --faults > faults.json
node live/opfs-bench.mjs "$OUT/psinodew.wasm" "$CAPTURE" chromium 1 64 --cache-mib=64 > fits.json
python3 pwa/package.py "$OUT/psinodew.html" "$OUT/resume" --network "$CAPTURE/pin.json"
node live/opfs-resume.mjs "$OUT/resume" "$CAPTURE" chromium --quota > resume.json
node live/opfs-resume.mjs "$OUT/resume" "$CAPTURE" chromium --cache-mib=64 > fits-resume.json
```

The isolated scratch pager benchmark rotates page order and defaults to an 8 MiB cache to exercise eviction. Use `--cache-mib=8|32|64|128` to test larger budgets. Each phase with spare capacity must show zero reads, writes, flushes, evictions and scratch bytes. It includes checkpoint proof and transfer, import, two signed tails with root checks, and any required flush of evicted pages. Compilation, setup, additional digest scans and snapshot export are outside the sync timer. Each trial compares the native and service roots and the block ID at both heights. The separate resume test exercises the packaged PWA, including actual OPFS commits, closing the entire browser, offline reopen, delta-only catch-up and a second offline reopen. The optional `--quota` probe forces a flush error in a separate 8 MiB worker and checks that the last committed state survives.

### Persistent reopen benchmark

Use the same signed captures as above. For the multi-producer capture supply `--bft`. The interruption test uses that chain. The image benchmark accepts either chain. Each capture has its own independent native state samples.

```sh
node live/opfs-interrupt.mjs "$OUT/resume" "$CAPTURE" chromium
node live/opfs-image-bench.mjs "$OUT/psinodew.wasm" "$CAPTURE" chromium 5 --bft --cache-mib=8
node live/opfs-image-bench.mjs "$OUT/psinodew.wasm" "$CAPTURE" chromium 5 --bft --cache-mib=32
```

The harness rotates on-demand reads, bounded prefetch and a quiescent full Wasm memory image. Reopens use separate workers and instances with the same compiled module. Timings start inside the worker and include opening the files, instantiation and validating the recovered head. File system caches may be warm. The test measures both an immediate five-delta continuation and a separate run with an initial full root scan. It compares both roots, block IDs and the final export. HTTP transfer is outside the continuation timer.

The experimental memory image is private to the disposable test origin. It requires the exact module and OPFS generation, a quiescent stack and unchanged table, and a trusted parent retaining the image digest. It still needs the database for pages outside memory. The production PWA never saves or restores executable runtime images.
