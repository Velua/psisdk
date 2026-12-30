# Local service queries and the Tokens test fork

A browser worker with a completed psinodew revision can answer application queries offline. It looks up the registered service via the signed state of `http`, executes the guest's `serveSys` action in a temporary native RPC context, and discards the request's changes. A prepared PQL request goes directly to that guest. For a text query, psinodew reads the published PQL schema at the same revision and uses PSIO to compile the request and decode the response. Services without a published schema can handle the text themselves.

The worker and its broker are trusted application components. The broker assigns the visitor account from its session. It must never copy an app-provided identity into a query. An app frame must not have access to the raw worker operation interface. A user with a local state replica can inspect that replica outside the app. These filters control the app experience and do not provide confidentiality against the owner of the device.

## Files on a delta-synced node

The state delta supplies the committed Files records. The node can still lack a replicated chunk's bytes in the write-only database. When a local RPC looks up a missing leaf, its caller receives `Missing verified chunk <raw CID>`. A caller can load the named chunk from its verified local cache, supply it through operation 49 and retry the request. Limit retries to distinct entries already allowed by that cache. Never treat a guest's error text as a network location.

Operation 49 hashes the bytes and applies the native snapshot loader's `check_named_write_only_row`. This checks the key, tier, state record, length and digest. The bytes live in a revision overlay and stay outside the application's objective state. The browser's content cache provides the persistent copy. Starting a new sync drops the overlay.

## Worker operations

These operations require a completed head and no pending checkpoint import, export, or finality verification. Operation 43 uses a binary envelope in both directions. Each envelope begins with the JSON metadata length as a little-endian u32, followed by the metadata as UTF-8 and the raw payload. A zero-length result indicates a worker error, available through operation 9. The other operations return JSON.

| Op | Input | Result |
| --- | --- | --- |
| 43 | Metadata with `account`, `target`, `method`, optional `contentType` and trusted `user`, plus body | Local HTTP response with `status`, `contentType`, `compiled`, `height`, `id`, `sandbox` and body |
| 44 | JSON array of application account names | Site catalog from the signed base |
| 45 | Packed `SignedTransaction` without subjective data | Accepted private revision, trace and journal bytes |
| 46 | JSON with `alicebob` and `carolbob` P-256 public keys as hex DER SPKI | Private fixture revision and signing metadata |
| 47 | The bytes decoded from `journalHex` of an accepted push | Replayed private revision |
| 48 | Empty | Native diagnostic roots of the private revision |
| 49 | One raw Files leaf | Its canonical `cid` and byte count |

## Scope of the private fork

The fork starts at the verified base. Its fixed bootstrap invokes the chain's AuthSig and Tokens actions to make two local accounts, issue 100.0000 test tokens to the first and enable both to receive transfers. These setup calls run with test harness authority. The test accounts must be unused on the base. Each subsequent operation 45 runs the native proof checker and the Transact service, with a single transfer of this test token between the two accounts, signed for the private head. The fork advances by one block and one second per successful push. It cannot be exported or sealed as a signed checkpoint and cannot continue real network sync. It publishes nothing to the chain.

Persist the accepted public bootstrap inputs and journal bytes in order, keyed to the base chain and exact base block. Only acknowledge a push after its journal write commits. On failure discard the worker and reopen from the last committed journal. During recovery open the original signed checkpoint first, recreate the fixture with operation 46 and run operation 47 for each accepted transaction. Check height and block ID against each saved receipt. Native replay rechecks the signed proofs and consumes the producer's actual subjective observations, including billed time. Re-submitting only the original signed request can change the resulting block ID.

The journal contains transaction data and proofs. Protect it as application data and keep signing keys separate. The private branch has no independent consensus or producer signatures. Its local block IDs and roots are for consistency checks.

## Regression

Run from `tools/psinodew` using a signed merged capture as described in [the capture guide](README.md). The optional cache directory contains raw leaf files named by CID.

```sh
node live/verify-merged.mjs /path/to/psinodew.wasm /path/to/capture --sandbox \
    --cid-cache /path/to/home/sync/cid
```

The test verifies the native reference roots, creates ephemeral browser-compatible test keys, exercises queries under different visitors, checks refusal cases, transfers one token, reloads from the signed checkpoint, compares block IDs and state roots, and submits a further signed transfer. With the cache present it also exercises the App Store card query, retries missing leaves and checks that materializing them leaves the objective roots unchanged. Run without either flag for the standard signed snapshot and merged-delta regression.
