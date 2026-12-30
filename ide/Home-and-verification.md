# Testing Tickets in PsiDE

Start with a compatible checkout of [Tickets](https://github.com/gofractally/tickets). Run `psidk web` and open the project folder, or open it in PsiDE inside Home. The checkout supplies the app, its tests and its dependency lock.

Under **Dependencies → Locked provider exports** choose **Review publishers and CIDs**. Fill missing folders from an approved cache, Files or public GitHub exports. For the local editor use `psidk web --github` or `psidk web --network https://network.example` to enable the relevant source. See [typed dependencies](Dependencies.md) for the terminal commands.

Choose **Check compatibility**, then **Build**. Allow time for the first compiler run. Use **Expand** to give Home the full preview window.

## Compare the two implementations

In **Application** view, expand **Services**. The two @tickets rows open `services/tickets.rs` and `services/tickets.cpp`. Choose the active version from **Service** and press **Build**. Selecting C++ adds `source = "services/tickets.cpp"` under `[service]` in `app.toml`. Selecting Rust removes that override and uses the default crate. Editing either file leaves the other available. The package always contains both sources and a single active event ledger. Switching the service gives the preview a fresh local chain.

The C++23 ledger implements all nine actions with PSIDK dispatch, tables and PSIO reflection. It calls Tokens and NFT directly through typed C++ service wrappers. At compile time, the generated interfaces check the full reflected Tickets API and the methods Tickets uses on Accounts, NFT, Tokens and Transact. Each dependency can add unrelated actions independently. The SDK runs Clang, wasm-ld and Binaryen in Wasm. Both ledgers use the same table layout, RPC service, admission verifier, client plugin, CLI, UI and test scenarios.

Use **Files** to see the physical layout. Cargo finds each Rust library through an explicit path in its manifest. **Generated** opens read-only output files after a build. The editor remembers your view and Vim mode.

## Explore linked accounts

In **Application**, expand **Dependencies** and select **+ Add dependency**. Search the project’s verified provider exports, read an API before adding it, and give the account a purpose for the listing. The picker edits the app manifest and marks the project changed. A rebuild includes the new declaration. Adding an account does not grant it permissions, import a Rust crate or install a service. To remove a declaration, reopen the picker and select **In project**. The sidebar keeps references required by a component or a package.

Try `setState` under **@tokens**. The `DepositPolicy` enum shows what each value means, with the compiled `u8` beside it. **+ Add note** saves Markdown in project source. To document your own service, build Tickets and open **Services → @tickets → API docs**. Search `assign` and follow its source link to a Rust or C++ annotation. Choose **+ Write docs** for supplemental Markdown.

[Service documentation and examples](API-documentation.md) describes the tags, schema checks and generated `schema/tickets.docs.json`. The SDK accepts matching `service/<account>.docs.json` files next to a package’s schema. The project pins the provider reference by Files CID. The listing verifier checks generated documentation when it rebuilds the source. It cannot certify that the prose describes all runtime behavior.

Open **Dependencies → @tokens**, search for `transfer`, expand the action and choose `Address` in its signature to inspect that type. Choose **Client** for plugin calls or **Live queries** for the subscribed view. **Queries** shows the service’s read interface. Available sections depend on the package. Select **Used by** to open a declaring file, or use the back button to return to your previous editor position.

The list merges application component declarations, the account names and purpose strings under `[dependencies]` in `app.toml`, and named Psibase packages and install actions in Cargo manifests. For Tickets this includes @nft, @tokens, @appstore, @home, @accounts, @http, @ipfs and @transact. Its own services appear under **Services**. The references come from the project’s locked exports and work offline. Use **Review publishers and CIDs** to inspect the package identities. Undeclared runtime calls cannot be discovered from metadata. An unknown account stays visible even if its interface is unavailable.

## What happens before deployment

The build runs in a worker. The first Tickets build compiles the application’s Rust crates, derives the schemas, links three services, builds the client plugin and terminal view, and then compiles the PQL and React site. Allow several minutes for a cold build and use a desktop browser with enough free memory for the Wasm compiler. The build log shows the current crate. **Cancel** stops a build. Editing just the web page can reuse the Rust results in the current worker. **Verify** always starts the application build from source.

The Home frame uses `iframe.srcdoc` and a sandbox that gives the page an opaque browser origin. PsiDE embeds the site assets as data URLs and passes a private `MessageChannel` to its preview transport. The app can call the local supervisor, request approvals and receive LiveQuery updates. It needs neither a DNS name nor a real account. A separate release build omits this transport. Relative assets beyond the preview’s supported bundle, production cookie and origin rules, service workers, camera permissions and installed PWA behavior need testing on a real origin. Use the browser’s developer tools for the page. There is no integrated Rust breakpoint debugger.

To prove a service edit reaches the page, open `services/tickets.rs`, add `let title = format!("Local Rust · {}", title);` immediately before `let data = Event {`, choose **Build** and start the sample event. Look for **Local Rust · Winter market**. Undo the edit and rebuild before running the standard script.

## Try a purchase and check-in

1. Choose **@bob**. Open **Winter market** and buy one seat. Approve receipt of the NFT and the payment. Check the transaction in Build output and wait for **Ready offline**.
2. Open **Show entry code**. Close the pass so the simulated camera can use that QR. It contains a signed, timestamped presentation. The private key stays with the holder. Refresh an expired code from the buyer’s account.
3. Switch to **@door**. Choose **Check in → Winter market → Start camera** and scan the saved code. Expect **Admit one**. Scan the same code again within its 60-second lifetime and expect **Already used**. Switch back to Bob and look in **My tickets**.
4. Try **@alice** to organize events and appoint Ushers. Use **@carol** to accept a transfer and offer the ticket for resale. **Reset** clears the local ledger and passes. It offers either the sample event or an empty event list.

Each of the five accounts starts with 100.00 of token #1. A guest can browse. Account changes retain the ledger and create a fresh app session. Project changes, reloads and closing the editor discard test state. Project files and the **Editor settings → Key bindings → Vim** preference use browser storage. Back up valuable changes via **Source** or **Git** before clearing browser data. Older example copies keep local edits. If needed, export those changes before using **Restore example**.

## Script what a user does

**Test UI** runs the active Tickets project’s `tests/home.json`. Confirm to start a fresh sample chain. The included script has 22 steps and checks both the screen and broker receipts for the purchase and check-in. Change a step, rebuild, then run **Test UI** again. Each step has one operation, a 15-second deadline and no access to the real wallet. A script may contain 1 to 128 steps.

| Step | What it checks or changes |
| --- | --- |
| `{"as":"bob"}` | Opens the app as this test account. Use an empty string for a guest. |
| `{"click":"Buy for"}` | Clicks a visible link or button by exact label, then by substring. |
| `{"fill":{"name":"title","value":"Night concert"}}` | Matches an input or textarea by name, placeholder or accessible label. |
| `{"approve":"nft"}` or `{"decline":"tokens"}` | Answers the named local plugin approval. |
| `{"receipt":"tickets.buy"}` | Waits for the action in the ordered list of successful broker receipts. |
| `{"pass":"capture"}` or `{"pass":"scan"}` | Saves a displayed test code or presents it to the virtual camera. |
| `{"see":"Already used"}` | Waits for text in the app frame. |

Use a receipt check for each important state change. A page can display any text it wants. An expected refusal is also worth testing against the ledger. **Test chain → Run tests** runs a separate, repeatable scenario from `tests/chain.json`. The reference matches native psitest for 22 transactions with 14 expected refusals, 97 ledger changes, 59 events and 13 query checks. See `tests/README.md` in the Tickets checkout to edit this scenario.

## How close is the simulation?

| Exercised here | Still needs a network or device test |
| --- | --- |
| Tickets React page in a sandboxed Home iframe, Home message routing, ClientHost and supervisor Wasm | Full Home navigation, real login, persistent wallet, multiple active apps and account sessions |
| Tickets, NFT and Tokens plugins, cross-app requests, decisions and transaction receipts | The complete NFT and wallet pages, persistent grants and other apps’ integration |
| Locally built Tickets services and client, pinned Psibase 0.29.0 dependencies and PQL servers, local LiveQuery updates and rollback | Network timing, disconnects, reconnection, consensus, billing and production authorization |
| Signed pass, scanner decoding, admission proof and replay rejection | Hardware cameras, permission prompts, device clock differences and cold PWA launch on real phones |

The interactive host runs a project-pinned simulator. Check its version before interpreting a test. The UI preview can run locally rebuilt service modules. Recorded chain tests use their fixture. A project edit does not change a recorded deployment automatically.

## Run the same tests from psidk

Use one materialized checkout in both tools. If all files are present, skip the fetch and replace `ready` with your project folder. The fetch shown here assumes public GitHub locations in the project lock.

```sh
psidk deps fetch tickets --github --out ready
psidk deps check ready
psidk test ready --list
psidk test ready --suite tests/chain.json --json
psidk test ready --json
psidk test-ui ready --json
```

The dedicated chain scenario runs without Chrome. The web suite and Home script use Chrome or Chromium in a temporary profile. Set `CHROME` to an absolute executable path if discovery fails. The UI runner imports the checkout and exercises its Home or preview script. A failing check exits with an error.

## Verify a release

Use **Verify** in the footer. Select **Current build**, **Release ZIP**, or **App Store** and enter a public network with an app account or folder CID. Save the JSON report or open an independent source copy. App Store mode resolves the version and rechecks the folder CID. It requires public reads and browser access to that network. A login-gated Files service can prevent retrieval. In that case use a release ZIP from the publisher.

Every new **Release ZIP** includes the project under `source/`. Review it for sensitive data before publishing. Git history is optional and stays separate. A local Git bundle preserves changes across versions. Use the SDK you trust, independently of the app publisher, to rebuild and compare file paths and bytes. Verification uses a fixed compiler pipeline. It runs the SDK’s compiler and Wasm macros. A freshly compiled schema helper invokes Rust reflection in isolated Wasm with no filesystem, signing or network access. Verification never starts the supplied app binaries or runs project build scripts. As with any untrusted compilation, resource exhaustion is possible.

| Report | Interpretation |
| --- | --- |
| Verified | Every expected output matches under this SDK. This establishes reproducibility. Code behavior still warrants review. |
| Partial verification | At least one generated file could only be copied, for example a supplied client binary in a legacy project. It does not qualify as verified. |
| Mismatch | At least one output changed, was omitted or was added. Inspect its path and hashes. |
| Unable to verify | The source, SDK, network data or a required build operation is unavailable. |

Tickets uses the Cargo profile. The release contains the three service modules, the client plugin, the CLI view, schemas, website, listing and complete source. Verification compares the output with a clean build.

`pside.lock` selects the compiler profile. The project’s `dependencies.lock` identifies the external source, API contracts and test fixtures. A provider can change without forcing a new SDK. Review the replacement pin and run the compatibility checks before using it. A new toolchain or unsupported external crate may still require a different profile.

```sh
psidk build ready --out tickets-release --zip tickets.zip
psidk verify tickets.zip --report json
psidk verify tickets-release --report json
psidk verify @tickets --network https://network.example
```

Use a new output path. Local verification works with the matching installed tools and source. For an App Store lookup the CLI uses the active clpsi session and can offer sign-in in an interactive terminal. Check the publisher and live deployment separately.

## Publish a site from Home

In a signed-in PsiDE window inside Home, choose **Deploy** on a site project. Review the icon, banner, description, screenshots and terms. **Edit listing** returns to the source. Use **App Store** in the sidebar for artwork and profile fields.

1. Choose the publishing account. **Choose in Home** changes the active identity. **New primary account** opens Invite. Review the gift, fuel and network fee before creating a separate account for this device. Finish passkey setup, then open PsiDE from that account. You may have to add PsiDE again. Home currently requires a primary account to approve the Files allowance and App Store release. Leave any delegated role before publishing.
2. Choose **Change account and rebuild** if the target differs. PsiDE updates the project and rebuilds its snapshot. Check the destination, the included source and the site this will replace. Keep credentials and private files outside the project.
3. Choose **Deploy @account**. The first upload asks for a Files allowance. The suggested amount covers approximately three builds. The app account also needs fuel. A file may be up to 1 MiB. If the allowance runs out, change it in **Files → Apps → PsiDE**.
4. The App Store presents the exact folder ID and listing. Choose **Publish and list** to activate the site and create or update the card together. Declining leaves the current site in place. Staged content remains in Files.
5. Edit and choose **Deploy** again. PsiDE rebuilds changed files and remembers the target for the next review. **Release ZIP** remains a separate export.

This network’s App Store can publish a site, its client and CLI modules and its source. Installing on-chain service code requires a separate service deployment. Tickets needs its three service accounts, so use its Home preview for local testing. The standalone HTML has no network signing authority. A configured loopback signer is restricted to the account it was started with.

For a private development CA, pass `--ca /absolute/path/to/ca.pem` with the explicit network address. A trusted certificate identifies the server connection. Access to a restricted release still requires sign-in.
