# Local service queries and private test transactions

A browser worker with a completed psinodew revision can answer application queries offline. It looks up the registered service via the signed state of `http`, executes the guest's `serveSys` action in a temporary native RPC context, and discards the request's changes. A prepared PQL request goes directly to that guest. For a text query, psinodew reads the published PQL schema at the same revision and uses PSIO to compile the request and decode the response. Some services publish only part of their schema as PQL. If a text query cannot be compiled, psinodew sends the original request to the same guest's GraphQL handler. A refusal or failure after PQL dispatch is final. The text compiler limits input to 64 KiB. Requests carrying a separate media type, including Files chunk reads, go directly to the guest unchanged.

The worker and its broker are trusted application components. The broker assigns the visitor account from its session. It must never copy an app-provided identity into a query. An app frame must not have access to the raw worker operation interface. A user with a local state replica can inspect that replica outside the app. These filters control the app experience and do not provide confidentiality against the owner of the device.

## Files on a delta-synced node

The state delta supplies the committed Files records. The node can still lack a replicated chunk's bytes in the write-only database. When a local RPC looks up a missing leaf, its caller receives `Missing verified chunk <raw CID>`. A caller can load the named chunk from its verified local cache, supply it through operation 49 and retry the request. Limit retries to distinct entries already allowed by that cache. Never treat a guest's error text as a network location.

Operation 49 hashes the bytes and applies the native snapshot loader's `check_named_write_only_row`. This checks the key, tier, state record, length and digest. The bytes live in a revision overlay and stay outside the application's objective state. The browser's content cache provides the persistent copy. Starting a new sync drops the overlay.

## Worker operations

These operations require a completed head and no pending checkpoint import, export, or finality verification. Operation 43 uses a binary envelope in both directions. Each envelope begins with the JSON metadata length as a little-endian u32, followed by the metadata as UTF-8 and the raw payload. A zero-length result indicates a worker error, available through operation 9. The other operations return JSON.

| Op | Input | Result |
| --- | --- | --- |
| 43 | Metadata with `account`, `target`, `method`, optional `contentType`, `ifNoneMatch` and trusted `user`, `via`, `picture`, plus body | Local HTTP response with `status`, `contentType`, `headers`, `compiled`, `height`, `id`, `sandbox` and body |
| 44 | JSON array of application account names | Site catalog from the signed base |
| 45 | Packed `SignedTransaction` without subjective data | Accepted private revision, trace, ordered `answersHex` and journal bytes |
| 46 | JSON with `alicebob` and `carolbob` P-256 public keys as hex DER SPKI | Private fixture revision and signing metadata |
| 47 | The bytes decoded from `journalHex` of an accepted push | Replayed private revision, trace and ordered `answersHex` |
| 48 | Empty | Native diagnostic roots of the private revision |
| 49 | One raw Files leaf | Its canonical `cid` and byte count |
| 50 | JSON with `blockId` and optional trusted `user` | Audience-filtered event bodies for the current private block |
| 51 | JSON with an account, absolute site path and browser network suffix in `root` | Static Sites response framed like operation 43, with the base block identity and expanded page policy |

## Registered routes

After verified static site resolution, the broker can send a GET with the app account and canonical path plus query string to operation 43. The registered guest chooses which routes exist. For example, App Store handles `/listing/tokens/icon`, selects the file, validates the listing and decides whether to return the icon or a conditional response. Missing verified leaves follow the same operation 49 retry flow as queries.

Operation 44 reports Files roots and an independent `legacy` list of verified Sites origins. Operation 51 reads only the Sites contract at that same base. It checks the owner, content hash, MIME type, encoding and content security policy before returning page bytes. The normal data route remains separate. Neither a registered guest's dynamic response nor another origin's proxy supplies scripts or HTML to a page.

For a GET with no registered handler or no answer from that handler, psinodew asks the chain's Sites service when deployed. An explicit response from the registered service, including a 404, is final. The fallback skips PQL schema probes. Sites can decode its own older compressed assets inside the local node. For example, direct requests for Host components return the same Wasm bytes as the signed capture's packages. The normal restrictions on active content, proxy requests and response headers apply to this path too.

Operation 43 refuses node and broker routes, nested proxies, path traversal, node-local services and GET bodies. The fixed Common API routes provide the checker list, signing head, chain ID and account existence. POST is limited to `/pql` and `/graphql`. Execution uses the native RPC database mode with sockets disabled. A query cannot advance the head.

Derive `via` from the calling app's origin for cross-app requests. That removes the visitor before dispatch. Set `picture` only when the browser itself reports an image destination. Proxying serves only allowed data types, including SVG for that image destination, and forces download for binary or ZIP responses. Local documents and scripts belong to the verified static site. A direct signer response carries Wasm bytes and requires a separate decision by the caller before execution.

The input field `ifNoneMatch` carries the validator. Forward the returned `headers` with the content type and status. These preserve ETag and Cache-Control, apply the local sandbox and nosniff policies, and set Vary or Content-Disposition where needed. Use an empty HTTP body for 304.

## Local event delivery

After each private block the worker applies the native UI event validator to service emissions in order, then appends the native public block event. Operations 45 through 47 return the public `events` as hex-encoded PSSZ `UiEventBody` records. Operation 50 returns the same public stream plus the service events whose readers include the broker-authenticated visitor. The accompanying `eventServices` is a sorted set of names. Use the event bodies for ordering and type masks.

A broker can push that stream after the journal write succeeds. It must derive `user` from the subscriber's session, never from the subscription payload. The worker retains only the most recent block's events. On a stale cursor reset the subscription and refresh the affected queries. A reload can reproduce those events through private journal replay. Historical network deltas alone do not contain a live event stream.

## Scope of the private fork

The fork starts at the verified base. Its fixed bootstrap invokes the chain's AuthSig and Tokens actions to make two local accounts, issue 100.0000 test tokens to the first and enable both to receive transfers. These setup calls run with test harness authority. The test accounts must be unused on the base.

Operation 45 accepts signed transactions targeting any deployed service. Each claim must name a key provisioned for this private fork and its checker. The native proof checker verifies signatures for the private head. Transact invokes the relevant account's authorization checks for every action. The browser's signer additionally requires each top-level action to use the selected local account. A failure in a later action aborts the whole transaction, including its writes and pending events.

Operations 45 through 47 report `maxBlockSize` from the chain configuration. This also bounds the signed envelope accepted from the local broker. Journal entries include extra producer observations. Each successful push advances the private fork by one block and one second. The branch cannot be exported or sealed as a signed checkpoint and cannot continue real network sync. It publishes nothing to the chain.

The result for an applied transaction includes `answersHex`, one hex string per action in order, with an empty string when the action returned nothing. The list is decoded from the single Transact root's return value using the same convention as psicl and Supervisor. The broker must return to a plugin only the answers for the actions it submitted. Never hand an app the raw transaction, full trace or other plugins' answers.

Installing an existing app changes App Store membership for the acting account. Its files come from the verified base's site catalog. Operation 44 continues to resolve that catalog. Deploying new website files into the fork would require a separate catalog and content lifecycle.

Persist the accepted public bootstrap inputs and journal bytes in order, keyed to the base chain and exact base block. Only acknowledge a push after its journal write commits. On failure discard the worker and reopen from the last committed journal. During recovery open the original signed checkpoint first, recreate the fixture with operation 46 and run operation 47 for each accepted transaction. Check height and block ID against each saved receipt. Native replay rechecks the signed proofs and consumes the producer's actual subjective observations, including billed time. Re-submitting only the original signed request can change the resulting block ID.

The journal contains transaction data and proofs. Protect it as application data and keep signing keys separate. The private branch has no independent consensus or producer signatures. Its local block IDs and roots are for consistency checks.

## Regression

Run from `tools/psinodew` using a signed merged capture as described in [the capture guide](README.md). The optional cache directory contains raw leaf files named by CID.

```sh
node live/verify-merged.mjs /path/to/psinodew.wasm /path/to/capture --sandbox \
    --cid-cache /path/to/home/sync/cid
```

The test verifies the native reference roots, creates ephemeral browser-compatible test keys and transfers one token. It installs a listed app, hides a preinstalled app, then reverses both changes in the same transaction as another token transfer. It checks action results, per-account visibility, audience-filtered events, block IDs and state roots after journal replay. It writes a synthetic Home preferences payload using the deployed Files service, then verifies the PQL folder grant, GraphQL path and tier, and exact chunk bytes after replay. Negative cases include unauthorized claims and senders, a duplicate installation, and rolling back a successful transfer when a later action fails.

The test checks all eleven Host component digests against the captured network's Host and HostLoginPrompt packages. It exercises ETags, refusal through a proxy and missing paths on the older Sites route. These checks require no network or external content cache.

With the cache present it also exercises the App Store card query, retries missing leaves and checks that materializing them leaves the objective roots unchanged. It compares the Tokens icon and banner and the verify-384 signer against independent Files resolution and Brotli decoding and verifies both conditional responses and proxy restrictions. This capture contains no screenshots, so the screenshot cases cover missing images and invalid numbers. Run without either flag for the standard signed snapshot and merged-delta regression.
