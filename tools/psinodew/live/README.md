# Follow a signed Psinet chain

The live PWA starts in **Delta sync** and saves the selected mode per chain. Choose **Full replay** for independent transaction claim checks. **Replay without claims** still verifies signed headers and executes every block. It delegates only transaction proof verification to producers. The local replay panel also offers these choices with in-memory storage for tests.

## Build and run

Start with the [ordinary validator build](../README.md) and a trusted Psinet node. The [private producer harness](node/README.md) prepares a disposable native chain and verifies its public genesis settings. The native source at the tested commit needs [the read-only route patch](signed-headers.patch). A stock endpoint giving unsigned headers cannot supply the required producer proof.

Run from the psinodew source directory with the validator build in `$OUT` and the native instance in `$INSTANCE`.

```sh
python3 pwa/package.py "$OUT/psinodew.html" "$OUT/live" --network "$INSTANCE/run/proof/pin.json"
python3 -B live/bridge.py serve --socket "$INSTANCE/run/sock" --site "$OUT/live" --port 8774
```

Open [the local PWA](http://127.0.0.1:8774/). Wait for **Ready offline** and the first verified block. Install using the browser’s installation control. The service worker stores the five hashed app resources. On startup the app checks IndexedDB before contacting the node. If offline, the saved head remains available. Reconnecting, returning to the page or reopening it triggers a new check. A closed or suspended PWA has no continuous execution guarantee. Stay on the same origin and browser profile and allow browser storage. Eviction or clearing site data removes the local checkpoint.

The live PWA uses one same-origin endpoint. The Python bridge accesses a private Unix socket. Do not expose access to the socket, a generic admin proxy or the instance directory. A production host needs the same allowlisted GET routes, an authenticated install and a trusted update path for the shell. To embed the worker on your own trusted origin use the packaged client and worker and call the following after creating a replayer.

```js
const follower = run.follow({chainId, policy}, {mode: "delta", progress: show});
window.addEventListener("online", follower.wake);
// Call follower.stop() to dispose of the worker.
```

### What the browser trusts

* Supply a trusted genesis block ID and SHA-256 of the PSSZ genesis Consensus object, both lowercase hex, via the install-time `chainId` and `policy` fields. Verify these through a separate trusted path. The browser never adopts pins from the sync service. A malicious application origin could replace the verifier, and a compromised local profile could replace stored trust records.
* The worker reads an untrusted height hint, then fetches linked header-only SignedBlocks, including producer changes and their authorization code. Genesis at height 2 is pinned. From block 3 onward the native verifier checks producer eligibility and signatures with the preceding authority. The native header state machine advances the schedule, including joint consensus. The worker checks the consensus commitment, the predecessor link, timestamps, commit bounds and checkpoint continuity.
* Finality uses the signed CFT producer’s commit height and the corresponding linked ancestor ID. The producer model assumes crash faults. It cannot protect against a producer violating that model. The provider can withhold data or present an old but valid prefix to a fresh install. A previously verified final head becomes the minimum anchor for extensions. The UI shows when the last signed update was accepted. This is a local time, not a network freshness proof.
* Unsigned policies, BFT, aggregate finality and auxiliary consensus data are rejected. Switching to these requires a compatible verifier. A history gap or a provider that pruned old deltas requires an alternate source or a new trusted bootstrap. The bridge offers no remote checkpoint import. The validator does not produce, vote or pick between forks.

### Data and recovery

| GET under the app origin | Payload |
| --- | --- |
| `sync/status` | A JSON height hint only |
| `sync/headers/FIRST/COUNT` | Signed header-only blocks with PSSZ signatures |
| `sync/delta/FIRST/COUNT` | Native state deltas |
| `sync/blocks/FIRST/COUNT` | Complete signed blocks for execution |

Each binary frame starts with a 32-bit little-endian size. Requests take at most 256 records, with a 32 MiB total response limit and a required Content-Length. Use identity encoding. Short responses end at a frame boundary and the next fetch starts at the first missing number. The service worker never caches sync responses. There are no ambient credentials. The default build without `--network` retains its network-denying policy.

Batches cover up to 320 heights, allowing room for the native 256-block finality distance. Only the finalized prefix advances the database. Delta sync authenticates each change through the next header, so the applied state ends at the finalized height minus one. Both replay modes execute up to the final block. Long batches compute display digests only at the end. State transition validation is unchanged. A finality witness can be newer than the block it finalizes.

The live store key includes the chain, policy and mode. File imports cannot seed these keys. Each strict IndexedDB transaction publishes the verified head, successor, finality record and new checkpoint or journal together. The first successful batch writes a checkpoint. Subsequent journals hold fewer than 32 blocks and less than 8 MiB, including authenticated successors for deltas or signed blocks for execution. A restart checks the checkpoint and replays this tail. A failed fetch discards any partially applied working state. Transport failures retry with bounded backoff. A validation failure stops sync, preserving the last durable state. Inspect the provider before selecting **Resume sync**. A stale writer cannot overwrite a newer transaction.

## Reproduce the checks

Use Node with Playwright Core and Chromium and WebKit for the developer tests. The installed-app test uses a disposable Chrome for Testing profile. On macOS it copies the browser and all its inputs to private temporary storage. Node and Python are outside the browser validator.

```sh
node live/verify-native.mjs "$OUT/psinodew.wasm" "$INSTANCE/run/proof"
node live/verify-corpus.mjs "$OUT/psinodew.wasm" corpus
node --test pwa/sw.test.mjs pwa/local-network.test.mjs
PSINODEW_SOCKET="$INSTANCE/run/sock" node pwa/verify.mjs "$OUT/live" installed.json --live http://127.0.0.1:8774/
```

For an independent state comparison, capture two native samples one to sixteen blocks apart around a transaction on your disposable chain. Use the native inspector with `python3 -B live/bridge.py inspect --socket "$INSTANCE/run/sock"` and save its JSON before and after. Wait for four more blocks before running the test. Optionally set `PSINODEW_EXPECT_TX` to the transaction ID to require its inclusion and proof trace.

```sh
node live/browser-test.mjs http://127.0.0.1:8774/ before.json after.json chromium.json chromium
node live/browser-test.mjs http://127.0.0.1:8774/ before.json after.json webkit.json webkit
```

The comparison harness limits only the discovery height for positive cases, allowing all three modes to compare with the same native state. Its negative cases alter one response or advertise an older head. The installed-app test uses the continuously advancing feed and cuts off the browser’s entire connection while leaving the producer running.
