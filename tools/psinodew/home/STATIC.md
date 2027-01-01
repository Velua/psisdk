# Host the PsiDE Test Network as static files

This export boots a **test fork** at one signed checkpoint. Use a separate origin family for it. The test accounts and their transactions stay on the device. There is no production transaction relay, account enrollment, or ongoing network sync in this export.

## Try it

Visit the Home origin at `/_node/install`. The first run loads the validator, verifies the signed snapshot, caches the deployed files, and registers a service worker on each required origin. Wait for **Ready to use offline**. Choose a test account and **Open Home**. Open Wallet to send test tokens, or App Store to install an app from the verified catalog. The initial 100.0000 test tokens belong to `alicebob`. Try sending some to `carolbob`. Wallet labels this asset `alicebob.test` because its issuer is `alicebob` and its name is `test`. Each account uses AuthSig with a separate local key.

In Chromium, open Home’s account menu and select the other name. The Supervisor window asks for confirmation. If a browser partitions popup storage or blocks offline popup navigation, reopen the launcher on the same Home origin and use its account selector. Use one test network tab at a time in a regular browser profile. Test in the profile that will be used offline. A different browser origin starts a separate test fork. Clearing site data loses that profile’s fork and keys.

### Install an app offline

1. Once the network is ready, disconnect. As `alicebob`, open **App Store → All apps → Resources** or visit `/@appstore/app/fuel` within Home.
2. Select **Add app**, then **Open**. Approve **Add to Home** if prompted. App Store records membership for the current account. Home saves its launcher grid separately as a private file.
3. Close the network tab and reopen Home offline. Launch Resources from its icon. Switch to `carolbob` to see that installation is per account.
4. To exercise a write from another app, add **Shared accounts** (`/@appstore/app/auth-multi`). Open it, create a new shared account and invite the other actor. Give each new shared account a unique name.

The checkpoint already includes the deployed code. Installing records a choice on the private branch. An uncached package or an external resource still needs a source. Local sessions cannot grant producer privileges or access live services.

### What runs locally

- A dedicated worker opens the verified base in OPFS. A private, non-voting branch accepts signed transactions for deployed services. Native proof checks, Transact authorization and each service’s own rules apply to the entire action list. The original signed state stays separate. Recorded blocks, including subjective execution inputs, are committed to IndexedDB before reporting success and replayed in order at startup. See [worker operations and limits](../live/local-queries.md).
- The package files for Home, Wallet and App Store and the compiled client plugins come from the chain without source changes. A static launcher writes the verified Home document. Origin-scoped workers relay requests to the local node. Cache Storage holds chunks by CID. The Rust validator supplies verified chunks on demand for queries that read Files.
- A **test Supervisor** uses the pinned host and event codec with local session, event and submission adapters. Two browser-generated, nonextractable test signing keys replace live Vault enrollment. The isolated fork does not authorize real accounts or publish keys. Supervisor checks app authority and permissions before the worker signs the exact ordered PSSZ actions for the active actor. Each result is returned to the calling plugin. Requests for a different sender, signing in a role, and plugin-supplied additional claims are refused. The actor and app have separate local sealing keys for private data. Test keys and sealed data stay in this browser profile.
- After the device goes offline, the local transport checks the node and signals availability to same-origin app windows. This lets clients resume writes that their query library paused. Physical connectivity reported by the browser is unchanged.
- Trust the static bootstrap, its operator, and the pinned validator. The signed checkpoint authenticates the base state. The disposable test fork does not have consensus finality.

## Discovery and live updates

The exporter reads the network packages to discover service and site candidates. A numbered service belongs to its primary account. Node-local packages stay out of the export. The launcher verifies the candidate sites against the signed checkpoint. It sets up isolated app origins for main documents from Files. Each deployment’s frame policy still applies. Files sites with only a per-path policy use the native policy for every other route. It also keeps the platform boot services mandatory. A plugin provider without a page does not receive a frame session. A different set of deployments requires a matching new export.

The launcher accepts app pages only from verified Files deployments. Static content comes from CID-checked chunks. The worker passes data requests to the registered query service and returns 404 for unhandled paths. It never uses a data response as a page or asks the retired Sites host to supply missing files. Publish the client plugin and page assets together in the Files directory for the account.

A site published on the private branch is served like a checkpoint site. After each saved block the worker reads the site catalog again at the branch head and fetches only the sites whose folder changed. A file the branch added has no copy on the static host, so its chunks come from the branch's own Files rows and pass the same CID check. Pages wait for that read, as queries wait for a saved block. The two test accounts, `alicebob` and `carolbob`, have app origins from the start, so a site either one publishes opens at its own origin. Any other new account has no origin in this export.

A folder somebody stored in an account's files before the capture (a plain folder, no app's site) is read by its CID through the account's own `/proxy/ipfs/ipfs/` address, as on a network. Its chunks are not fetched when the test network opens. When a query first needs one, the worker asks the static host for that one chunk by the CID the chain named, takes at most one chunk of bytes, keeps it only if the bytes hash to that CID, and reads it from the browser afterwards. Give the exporter each such folder with `--files`: the chain names what it wants, so a file the chain does not hold is never asked for, and a folder the exporter was not given answers as missing.

The file store answers a file of more than one chunk with the rows that hold it, for the node to send (`X-Psibase-Send-Rows`). The browser node sends them by the pinned node's own plan: `prepare.py` takes `rust/node/psinode-http/src/rows.rs` into the build unchanged. A page gets the whole file, or 304 for a tag it already holds. No `Range` reaches this path. The body is put together in the node's memory, so a file longer than 256 MiB is refused.

A site's file is at most 128 MiB, stored and decoded: the worker decodes a compressed file in a decoder of its own with that bound.

Supervisor uses its PSSZ event-socket protocol in process. A saved local block posts its height and ID to the Supervisor origin. Each active adapter obtains the native validator's event bodies for its test actor, filters service, mask and kind, and delivers them to subscribed plugins. This needs neither a network WebSocket nor periodic query polling. Only the latest block's events are retained. Queries that lag by more than one block request a fresh local snapshot. This is event delivery on the local fork, not a WebSocket server for outside clients.

## Coverage on the local test chain

- Profile publishes its page, client plugin and App Store listing through Files. The test edits a name and bio, uploads a picture, checks the image and its CID after an offline restart, removes it and reopens again. The Profile query service resolves the public avatar from its own Files storage.
- A tile in Home can refer to a producer-controlled account with no deployment. Bridge and Relay have no site, code or App Store listing at this checkpoint. The browser does not synthesize pages for them or rewrite Home’s settings.
- The older Sign-in & Security page uses synchronous cross-origin requests in its plugin host. These can fail offline. The test network keeps real Vault and operator authentication separate.

## Build once

Run from `tools/psinodew`. Use the same source revision for the browser validator, the Supervisor adapter and the signed network capture. Keep the chain ID and finality policy in a trusted pin outside any untrusted download. Use a disposable public test network whose checkpoint and website files are safe to redistribute.

- `SITE` is the [built validator](../README.md) with `worker.js`, `psinodew.wasm` and `pwa/icon-{192,512}.png`.
- `PSIBASE_SOURCE` for the test Supervisor must be the host sources of the Supervisor the captured chain deploys. A network that builds its own Supervisor (Psinet applies `supervisor/sites.patch` and `supervisor/host.patch` to the pin's sources, and its broker answers in PSSZ where the pin's answers in JSON) needs the adapter bundled from those patched sources, with the modules they import (Psinet's `home/ui/src`, the pin's `packages/user/Vault/ui/src`). An adapter bundled from the unpatched pin loads, and then every live read fails with "is not valid JSON".
- Only sites kept in Files are served. Psibase `da4c197db4` still installs Host, HostLoginPrompt, Profiles, Branding and Sites into the retired site store (`data/` in the package; `packages/user/Ipfs/SITES.md` lists them). On a capture of such a set the Profile client plugin and page answer 404, and `live/verify-sandbox.mjs` stops at `checkFiles`, whose list and digests are those of the earlier capture in which five packages had been repacked by hand.
- `STAGE` is the clean release stage. `PSIBASE_SOURCE` is the matching Psibase checkout.
- `CAPTURE` is the [signed merged checkpoint capture](../live/README.md). Include `proof.bin`, `stream.bin`, `files.json`, `native.json`, `headers.bin` and `delta.bin`. The checkpoint needs 1–2048 subsequent state deltas and one additional signed header.
- `PACKAGES` contains matching public service archives. The exporter includes every `site/` file from every `.psi` in this directory. Supply only public archives.
- `OUTPUT` is an empty directory or a previous export. Keep the generated inventory there for incremental builds.

```sh
python3 -B home/decoder.py --stage "$STAGE" --output "$SITE/assets.mjs"
node home/build-test-host.mjs "$PSIBASE_SOURCE" "$SITE/test-host.js" "$NODE_MODULES"
python3 -B home/export.py --site "$SITE" --capture "$CAPTURE" \
  --packages "$PACKAGES" --pin "$TRUSTED_PIN" \
  --network test.example.org --output "$OUTPUT"
```

Add `--files FOLDER` for each plain folder the captured chain holds besides its packages' sites.

The Supervisor adapter uses esbuild at build time. An exported site needs only ordinary static HTTP serving. No compiler, node connection, package files, signing keys or build tools go on the server. The browser trusts the installed validator and network pin, verifies signed state and checks every app against the Files publication at that revision. It verifies even locally cached chunks before decoding them.

## Serve over HTTPS

Prefer a separate registrable domain for public tests. Use a dedicated DNS suffix with TLS coverage for the individual origins, for example `*.test.example.org`. Sibling origins isolate IndexedDB but can receive parent-domain cookies. Keep production sessions host-only and production passkeys scoped to the production Vault hostname. The test host disables passkey creation and use via Permissions Policy in supporting browsers. A wildcard one DNS level higher does not cover these names. Preserve the origin boundary when assigning document roots.

| Host | Directory |
| --- | --- |
| `home.test.example.org` | `home/` |
| `supervisor.test.example.org` | `supervisor/` only |
| Other app hosts such as `tokens.test.example.org` | `frame/` |

- Publish only the contents of each assigned directory. Never serve the parent, list directories, or use these origins for a production chain.
- Apply the generated `_headers` rules or their equivalents. Serve the extensionless `/_node/install` and `/_node/link` as HTML, JavaScript as `text/javascript`, Wasm as `application/wasm`, and the manifest as `application/manifest+json`. Keep the worker at `/sw.js` on each origin.
- On Home, serve `index.html` for `/` and `/@…` without a redirect. A sample rule is in `_redirects`. Return 404 on missing files everywhere else. Turn off response transformation and automatic compression under `/sync/`. Its preframed checkpoint and raw CID bytes must arrive exactly as written.
- Use an atomic deployment of all roots. Keep the origin and pin fixed across reopens of an installed test network. Use a new deployment origin for an unrelated checkpoint.

## Link from PsiDE

Stage a hosted copy of the editor with a separate Home address. The packaging step verifies the installed SDK before adding the link under **Tests**. The launch opens another tab without carrying a production session or project files. It does not deploy the open project.

```sh
node ../stage-pages.mjs "$FULL_INSTALL" "$EDITOR_SITE" --psinodew https://home.test.example.org
```

Keep the browser node under `home.psinode.<network>` and the ordinary node under `home.<network>`. For example, the local browser node uses `home.psinode.devchain.localhost`. The static server refuses the direct chain hostname `home.devchain.localhost` and isolates the frame policy by suffix. The analogous production DNS names would be `home.psinode.psiber.net` and `home.psiber.net`. Use separate HTTPS origins and test keys only.

For the local test server use `--psinodew http://home.psinode.devchain.localhost:8786` and pass `--editor "$EDITOR_SITE"` to the server. The editor address is then `http://pside.psinode.devchain.localhost:8786/`.

## Test locally

```sh
node --test home/assets.test.mjs home/journal.test.mjs home/sites.test.mjs home/stored-leaf.test.mjs
python3 -B home/test_export.py
python3 -B home/test-static.py --root "$OUTPUT" --port 8786
```

Visit [Home on loopback](http://home.psinode.devchain.localhost:8786/) in a browser supporting localhost subdomains, service workers and OPFS. Wait for the initial verified load before installing or testing offline. The test server binds only to IPv4 loopback and serves exported files. It never connects to a chain. Rerun the export command to refresh changed assets. Close all tabs belonging to the old installation before checking updates, or use a fresh test profile.

## Repeat the offline check

Use the Playwright module selected by `PW` (an absolute module path), or an installed playwright-core. The test starts a temporary static server, exits that process before sending any tokens, and restarts the browser repeatedly with the same offline profile. It checks subscription delivery, both balances, App Store membership, a public review, and a new shared account. It saves Resources to Home through Files, evicts the disposable profile’s local grid copy, reopens offline and launches the app from the restored grid. Its driver never intercepts network traffic or signs a transaction. WebKit uses the launcher selector for switching. The Chromium test uses the Home menu and Supervisor confirmation window.

```sh
PSIBASE_SOURCE="$PSIBASE_SOURCE" NODE_MODULES="$NODE_MODULES" node --test home/test-session-policy.mjs home/test-events.test.mjs
node home/browser-test.mjs "$OUTPUT" "$EVIDENCE/chromium"
PSINODEW_BROWSER=webkit node home/browser-test.mjs "$OUTPUT" "$EVIDENCE/webkit"
node live/verify-merged.mjs "$SITE/psinodew.wasm" "$CAPTURE" --sandbox --cid-cache "$OUTPUT/home/sync/cid"
```

`--sandbox` adds the private fork's regression and holds for any capture. `--cid-cache` adds a check of site files against digests written into the test (`checkFiles`, `hydrate` in `live/verify-sandbox.mjs`): the modules of Host and HostLoginPrompt and Profiles' listing, as the package set of an earlier Psibase commit had them. For a capture of another package set leave `--cid-cache` out.

For each stored folder given with `--files`, read it back through the node and compare every file with the one on this computer. `HANDLE` is the folder's CID:

```sh
node live/verify-stored.mjs "$SITE/psinodew.wasm" "$CAPTURE" "$OUTPUT/home/sync/cid" "$HANDLE=$FOLDER"
```
