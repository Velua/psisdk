# Follow a signed Psinet chain

The live PWA starts in **Delta sync** and saves the selected mode per chain. Choose **Full replay** for independent transaction claim checks. **Replay without claims** still verifies signed headers and executes every block. It delegates only transaction proof verification to producers. The local replay panel also offers these choices with in-memory storage for tests.

## Build and run

Start with the [ordinary validator build](../README.md) and a trusted Psinet node. Choose the [five-node BFT harness](node/MESH.md) for committee changes or the [single producer](node/README.md) for CFT. Both use disposable native nodes with separate public genesis settings. The native source at the tested commit needs [the read-only route patch](signed-headers.patch). A stock endpoint giving unsigned headers cannot supply the required producer proof.

Run from the psinodew source directory with the validator build in `$OUT` and the native instance in `$INSTANCE`.

```sh
python3 pwa/package.py "$OUT/psinodew.html" "$OUT/live" --network "$INSTANCE/run/proof/pin.json"
SOCKET="$INSTANCE/run/prod/sock"    # For one producer use "$INSTANCE/run/sock"
python3 -B live/bridge.py serve --socket "$SOCKET" --site "$OUT/live" --port 8774
```

Open [the local PWA](http://127.0.0.1:8774/). Wait for **Ready offline** and the first verified block. Install using the browser’s installation control. The service worker stores the five hashed app resources. On startup the app opens its saved database before contacting the node. If offline, the saved head remains available. Reconnecting, returning to the page or reopening it triggers a new check. A closed or suspended PWA has no continuous execution guarantee. Stay on the same origin and browser profile and allow browser storage. Eviction or clearing site data removes the local checkpoint.

The live PWA uses one same-origin endpoint. The Python bridge accesses a private Unix socket. Do not expose access to the socket, a generic admin proxy or the instance directory. A production host needs the same allowlisted GET routes, an authenticated install and a trusted update path for the shell. To embed the worker on your own trusted origin use the packaged client and worker and call the following after creating a replayer.

```js
const follower = run.follow({chainId, policy}, {
    mode: "delta",
    backend: "auto",
    pageBytes: 64 * 1024,
    cacheBytes: 32 * 1024 * 1024,
    prefetch: false,
    progress: show,
});
window.addEventListener("online", follower.wake);
// When leaving the view, remove the listener and await follower.stop().
```

### Working storage

Choose **Working storage** and **Apply and restart sync** to change the backend. The app remembers durable settings for this chain and genesis policy when browser preferences are available. Each backend has its own saved history. Changing the cache limit or prefetch setting preserves the selected history. The page size applies to new databases.

| Backend | Working state | Recovery |
| --- | --- | --- |
| `auto` (default) | Origin private file system (OPFS) where available. If the API is unavailable or access is denied, the panel reports the fallback. | OPFS where available, otherwise IndexedDB |
| `opfs` | Require a synchronous OPFS handle in the dedicated worker. Stop if it cannot be opened. | OPFS |
| `indexeddb` | Keep the working database in memory. | IndexedDB |
| `memory` | Start a fresh test and keep any retry checkpoint in this worker. | No device history is read or changed. Pausing discards the test. Reloading returns to the previous durable settings. |

OPFS page sizes are 16, 32, **64** or 128 KiB. Cache limits are 8, **32**, 64 or 128 MiB. The bold values are defaults. This budget covers cached pages. Directory entries, decoding buffers and other Wasm memory are additional. **Page cache activity** shows the capacity in use and I/O counters. Progress events include `backend`, `fallback`, `memoryBytes` and, with OPFS, `durable`, `generation`, `databaseBytes`, `manifestBytes` and `pager`. Database size counts both manifests and allocated page slots, including reusable ones.

#### Commit and recovery

1. The [worker](worker.js) opens a database keyed by chain, genesis policy and validation mode. The [OPFS host](../opfs.mjs) acquires exclusive synchronous handles. A bounded retry allows time for termination of a previous worker. A second writer cannot take over. A network failure during a batch discards the speculative validator.
2. Evictions and commits write modified pages into free physical slots. Both published generations keep their slots until replaced. Operation 39 requires a finished replay, drains dirty frames without evicting them and flushes the page file. Operation 42 supplies the list of live logical pages.
3. Only after the verified batch has completed can a new manifest replace the older of two alternating heads. It includes the generation number, logical page map, integrity tags, radix graph, native revision pointers expressed as logical IDs, block IDs and the matching finality record. Each manifest has a SHA-256 checksum. A flush completes publication. No close callback is required.
4. On reopen the highest intact manifest wins. A torn new manifest leaves the prior one usable. The worker checks the schema version and the logical graph and reconstructs ownership and free spans. It checks chain identity, head, consensus, deployment head, replay policy and finality linkage. A loaded page must match its digest. A bad page stops the validator. A media error, eviction of the whole origin or malicious changes to the trusted local application are outside the crash guarantee.
5. Operation 40 reads pages as needed. Operation 41 additionally prefetches previously hot pages, up to a quarter of the frames or 1 MiB, whichever is smaller. Reopening does not scan every row. A complete diagnostic root check uses operation 38 separately.

The first use of an empty OPFS database can import an existing verified IndexedDB checkpoint and journal. The old record is cleared only after publication and a revision check. Later IndexedDB sessions have their own progress. Sync stops on a storage failure. After freeing space, resume with the same backend.

This first version rewrites the control directory each commit. Its size and reopen work scale with live objects. The manifest limits combined application metadata to 64 MiB, the radix directory limits address slots to 4,194,304 and the root graph allows 262,144 root records. Data and metadata also depend on available browser quota. A full Wasm image is used only by the [isolated benchmark](../README.md#persistent-reopen-benchmark).

### What the browser trusts

* Supply a trusted genesis block ID and SHA-256 of the PSSZ genesis Consensus object, both lowercase hex, via the install-time `chainId` and `policy` fields. Verify these through a separate trusted path. The browser never adopts pins from the sync service. A malicious application origin could replace the verifier, and a compromised local profile could replace stored trust records.
* The worker reads an untrusted height hint. Genesis at height 2 is pinned. With a verified delta set, the linked range starts at its successor. Without a set, it begins at genesis or the locally saved head. In each range the worker checks linked header-only SignedBlocks, including producer changes and their authorization code. After genesis the verifier checks producer eligibility on every header in the range and authenticates the range using its signed endpoint. It checks each announcement under the previous authority before loading new verifier code, and verifies each handoff before using the new committee alone. The native header state machine advances the schedule, including joint consensus. The worker checks the consensus commitment, the predecessor link, timestamps, commit bounds and checkpoint continuity.
* Under CFT, the signed producer’s commit height and linked ancestor identify the final block. This assumes crash faults. Under BFT the browser requires a certificate for the exact block ID. The leader’s signature alone cannot establish BFT finality. A signed chain of headers can advance beyond the latest proved block.
* [The build](../extract_bft.py) takes the pinned native consensus message layouts, signing payload, leader selection and proof checks from psinode. [The Rust verifier](../src/finality.rs) checks the consensus commitment at each height and verifies a BlockConfirm against the authorized sets at the committed block. A four-producer set requires three distinct, ordered, valid signatures. In joint BFT consensus, both sets must meet their own thresholds. A common producer may count for both sets. The outgoing authority must certify the transition before the incoming authority acts alone. The finality panel retains the last finalized handoff on restart.
* Ordinary historical BFT headers may omit their own proofs. A later certificate covers their ancestry. The required proof at a BFT handoff cannot be skipped. With no new witness, the worker waits for more headers and retains the last trusted state. Unsigned policies and aggregate finality are unsupported.
* A provider can withhold data or present an old valid prefix to a new install. Previously finalized state anchors future extensions. The UI reports the local time of verification. It cannot prove how fresh a provider’s view is. This follower neither votes nor chooses between forks.

### Data and recovery

| GET under the app origin | Payload |
| --- | --- |
| `sync/status` | A JSON height hint only |
| `sync/proof/BEFORE` | One raw PSSZ DeltaSetProof for a checkpoint strictly below BEFORE |
| `sync/stream/THROUGH` | Streamed directory, indexed IPFS leaves in range order and the checkpoint block’s own delta |
| `sync/set/THROUGH` | Previous buffered layout for older installations and offline test captures |
| `sync/headers/FIRST/COUNT` | Header-only SignedBlock values with producer signatures and optional PSSZ BlockConfirm in auxConsensusData |
| `sync/delta/FIRST/COUNT` | Native state deltas |
| `sync/blocks/FIRST/COUNT` | Complete signed blocks for execution |

The proof is a single unframed object. Every frame in the other binary responses starts with a 32-bit little-endian byte count. Block, header and delta batches cover at most 256 heights. The proof, batches and legacy set require Content-Length and are limited to 32 MiB per response. A streamed set uses chunked HTTP and can span arbitrarily many IPFS leaves subject to the authenticated directory, record and memory bounds below. Use identity encoding. Short responses end at a frame boundary and the next fetch starts at the first missing number. The service worker never caches sync responses. There are no ambient credentials. The default build without `--network` retains its network-denying policy.

The verifier scans up to 2,048 headers per delta window and 320 per execution window. It can continue across windows when proofs are sparse. The local follower limits the commit distance to 256 blocks, using the native light record suffix size as a resource bound. Delta mode bounds retained header bytes at 32 MiB per attempt. Only the finalized prefix advances the database. Delta sync authenticates each change through the next header, so the applied state ends at the finalized height minus one. Both replay modes execute up to the final block. Long batches compute display digests only at the end. State transition validation is unchanged. A finality witness can be newer than the block it finalizes.

### Linked ranges

Each header ID is computed from the exact packed header. The hash chain covers its ancestors, including their consensus commitments and references to previous deltas. The detached signatures and optional commit certificates are separate from the header ID. Between changes a later valid certificate makes earlier detached proofs redundant. The live path keeps one provisional endpoint, checks it when it seals the range and publishes only the proven prefix. The displayed witness is the authenticated carrier even when more headers were downloaded. Full replay and replay without transaction claims still check each executed block’s producer signature.

The Wasm entry point uses operation 21 to begin range verification and operation 10 for a strict audit of every supplied signature. Both take the same chain, policy and anchor. Operation 11 checks the next header link. Operation 17 verifies the pending endpoint and reports whether the anchor can advance. Operation 12 verifies any outstanding endpoint before returning the finality result. Until that succeeds, returned header bytes are provisional. A failed verification discards the in-memory session.

### Merged delta sync

A fresh delta session looks up the newest eligible checkpoint. The read-only bridge uses the native delta-set-proof route and the private state-delta-stream WebSocket. Its binary response omits the redundant history and trailing stream. The PWA never opens the admin socket.

1. [The build](../extract_proof.py) takes the pinned node’s `delta_proof::verify` and `snapshot::light_verify` code. The Wasm worker checks the producer history from the pinned genesis in an isolated temporary database. The proof binds the set identifier and its ending height to the authenticated reveal. A height advertised by the provider cannot authorize a checkpoint.
2. [The importer](../src/merged.rs) checks the directory hash, reads every merged range starting at block 2 and reconstructs the exact UnixFS links from the received bytes. The [native validation code staged by the build](../portable/stream.py) checks the checkpoint block’s own delta against its successor. The importer checks the chain, head and consensus commitments and loads the producer authority for the tail.
3. The successor starts the linked header range. The range must contain the exact proven reveal ID and establish newer finality. Only then can the worker apply the remaining individual deltas and commit one verified local snapshot. No speculative state is exported. Operations 22 and 23 take the pins and proof, then the signed successor. Operations 24–27 import the directory, indexed leaves, final block delta fragments and seal the set. Operation 18 abandons the import.
4. A set that has already been pruned, exceeds the transport bound or lands during a producer change can be skipped. The worker tries at most four progressively earlier checkpoint candidates. Missing proof support or exhaustion returns to ordinary linked-header sync. Invalid proof, directory, file or header bytes stop verification. The full replay modes always execute from their own saved history or genesis.

#### Streaming and memory

The bridge reads native WebSocket payloads in up to 64 KiB pieces. Each application frame starts with its length (little-endian u32, including the tag) and a one-byte tag. HTTP boundaries can fall anywhere. The browser checks the following order and requires clean EOF.

| Tag | Remaining frame contents |
| --- | --- |
| 3 | Authenticated UnixFS directory, at most 8 MiB |
| 4 | File index and leaf index (two little-endian u32s starting at zero), followed by up to 1 MiB of raw bytes. Only the last leaf of a file can be short. |
| 1 | Checkpoint block’s own delta, limited to 1 GiB and fed to Wasm in pieces of at most 1 MiB |

The worker reuses a leaf buffer. The [incremental native reader](../portable/stream.rs) borrows complete records and keeps the last sort key and any unfinished record across calls. An unfinished record over 32 MiB aborts the import. The importer keeps each current file’s leaf digests and lengths and checks the reconstructed link against the signed directory before moving on. A truncated or reordered input cannot publish state.

The delta record format uses the node’s own Reader. PSSZ is used for the signed envelopes, header linkage, proofs and snapshot metadata. The verifier hashes the original packed header slice using the native block-ID rules. It also decodes owned consensus objects through `exact_pssz`, which enforces the pinned node’s canonical encoding. There are copies at the JS/Wasm boundary, for split records, and for committed database values.

For IndexedDB checkpoints and explicit exports, the cursor exports complete records in pages targeting 1 MiB, with a possible overshoot for the last row and metadata. Operations 29–31 open, drain and finish a hashed checkpoint. Operations 32–34 check the expected hash, consume pages and validate the recovered state. A single strict IndexedDB transaction replaces the previous pages and head. One page write is outstanding at a time. A failure rolls back the replacement. A local snapshot is limited to 1 GiB. The validator, resident pages and other Wasm allocations share a 1 GiB linear memory limit. With paging disabled, the full working database must fit as well.

#### Staying current

A saved delta session always extends its own finalized anchor. The bridge overlaps two native reads within each batch and returns complete frames in order. When the live tail is briefly unavailable, an anchored delta session with 32 or fewer blocks outstanding waits for the provider. For a longer gap, a 410 at the start of a batch permits replay of up to 32 signed blocks at a time. The worker checks execution against the authenticated successor’s delta commitment, retries the delta feed and checkpoints the result. Missing headers, required joint certificates or missing blocks for a gap require another source.

The live store key includes the chain, policy and mode. File imports cannot seed these keys. In IndexedDB mode each strict transaction publishes the verified head, successor, finality record and new checkpoint or journal together. The first successful batch writes a checkpoint. Subsequent journals hold fewer than 32 blocks and less than 8 MiB, including authenticated successors for deltas or signed blocks for execution. A restart checks the checkpoint and replays this tail. A failed fetch discards any partially applied working state. Transport failures retry with bounded backoff. A validation failure stops sync, preserving the last durable state. Inspect the provider before selecting **Resume sync**. A stale writer cannot overwrite a newer transaction.

## Reproduce the checks

Use Node with Playwright Core and Chromium and WebKit for the developer tests. The installed-app test uses a disposable Chrome for Testing profile. On macOS it copies the browser and all its inputs to private temporary storage. Node and Python are outside the browser validator.

```sh
node live/verify-native.mjs "$OUT/psinodew.wasm" "$INSTANCE/run/proof"
node live/verify-corpus.mjs "$OUT/psinodew.wasm" corpus
node --test opfs.test.mjs pwa/*.test.mjs
node live/browser-opfs.mjs "$OUT/psinodew.html" chromium
node live/browser-opfs.mjs "$OUT/psinodew.html" webkit
python3 -B live/node/test-bridge.py --socket "$SOCKET" --proof "$INSTANCE/run/proof"
python3 -B live/node/test-batch.py
python3 -B live/node/test-checkpoint.py
PSINODEW_SOCKET="$SOCKET" node pwa/verify.mjs "$OUT/live" installed.json --live http://127.0.0.1:8774/
```

The browser tests migrate a verified IndexedDB checkpoint into OPFS, change cache size, reopen offline and check continuation in all three modes. The [interruption test](opfs-interrupt.mjs) kills dedicated workers after a page write and during a partial manifest write. The [resume test](opfs-resume.mjs) closes and reopens the browser and optionally injects a failed flush. The installed Chrome check independently reads every committed page and verifies its hash while disconnected.

For an installed BFT producer-change test use the [offline gate](node/MESH.md) on the fresh five-node chain. Set `PSINODEW_GATE="$INSTANCE/gate-1"` alongside `PSINODEW_SOCKET` on the installed-app command. The gate signals after the app reopens offline. The controller changes the real producer set and waits for all five nodes before allowing the browser to reconnect. The marker is a test assertion and never enters the validator. Once the native recording finishes, check the signed stream and rejection cases offline.

```sh
node live/verify-bft.mjs "$OUT/psinodew.wasm" "$INSTANCE/run/proof/final" --rotation "$INSTANCE/run/proof/pin.json"
```

For an independent state comparison, capture two native samples one to sixteen blocks apart around a transaction on your disposable chain. Use the native inspector with `python3 -B live/bridge.py inspect --socket "$SOCKET"` and save its JSON before and after. Wait for four more blocks before running the test. Optionally set `PSINODEW_EXPECT_TX` to the transaction ID to require its inclusion and proof trace.

```sh
node live/browser-test.mjs http://127.0.0.1:8774/ before.json after.json chromium.json chromium
node live/browser-test.mjs http://127.0.0.1:8774/ before.json after.json webkit.json webkit
```

The comparison harness limits only the discovery height for positive cases, allowing all three modes to compare with the same native state. Its negative cases alter one response or advertise an older head. The installed-app test uses the continuously advancing feed and cuts off the browser’s entire connection while leaving the producer running.

Set `PSINODEW_EXPECT_BFT=1` for the quorum assertions. Also set `PSINODEW_EXPECT_ROTATION=1` for samples before and after replacement, or `PSINODEW_EXPECT_JOINT=1` if the first sample and its successor are both inside the joint interval. Use heights with direct proofs at the sampled block and its successor. The harness restores each mode independently from its saved database, then reopens it again after the handoff.

### Check merged imports

For a chain with at least two retained sets, use a native `bridge.py inspect` sample taken while its producer was live. Wait until the sample's successor has a direct finality proof. The test fixes only the height hint. It exercises a corrupt proof, a corrupt file, a missing set followed by an older valid set, and normal sync. It compares both roots with the sample and ensures a failed import leaves no saved head.

```sh
node live/browser-merged.mjs http://127.0.0.1:8775/ native.json chromium
node live/browser-merged.mjs http://127.0.0.1:8775/ native.json webkit
```

Run `node live/verify-merged.mjs "$OUT/psinodew.wasm" CAPTURE` for offline verification. Supply the trusted `pin.json` and independently read `native.json` with height H, ID and both state roots. Save the raw proof before H+1 as `proof.bin` and the corresponding framed set through C as `set.bin`. Concatenate unmodified header responses for C+1 through H+1 into `headers.bin`, and delta responses for C+1 through H into `delta.bin`. Use a height where H+1 is directly certified and newer than the reveal. The test compares paged and contiguous checkpoint bytes, restores across arbitrary page boundaries, checks the native state, rejects invalid input and verifies that an abandoned import can start again.

The [large-set reproducer](node/large/README.md) creates a signed test chain with a file over 32 MiB. For an ongoing connection supply at least two independently sampled native heads spanning at least 32 blocks. The browser test rejects block replay, a second bootstrap and any mismatch after reload.

```sh
node live/browser-follow.mjs chromium http://127.0.0.1:8775/ first.json second.json
node live/browser-follow.mjs webkit http://127.0.0.1:8775/ first.json second.json
```
