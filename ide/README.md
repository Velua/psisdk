# PsiDE · Psi Development Environment

Start with [Home, Tickets and release verification](Home-and-verification.md) for a complete walkthrough and the terminal equivalents.

## Test a native draft

In **AI**, choose **New app · empty project**. The [agent](AI-assistant.md) can initialize a [Rust service project](templates/skills/psibase/NATIVE.md) with no starter code. It can build and exercise the app with separate accounts and test Wallet approvals. Open the checked copy and select **Test UI** to play with the result. The app console shows output from the isolated view. The build log shows transaction methods. A test-chain reset discards the ledger.

Native projects use `tests/home.json` for browser actions. Run the same file with `psidk test-ui DIR`. For scripted plugin, permission, ledger and live-query checks, run `psidk agent --project DIR --tool chain --path tests/ledger.json` with the local SDK selected.

## Open the app

Run `psidk web` or open PsiDE in Home. For a starter use `psidk new demo --account demo --template rust`. The compiler ships Rust, C++ and React starter projects. Applications and their provider libraries live in their own repositories.

## Local test chain

Clone [Tickets](https://github.com/gofractally/tickets) at a revision compatible with your SDK. Fetch its pinned dependencies once, then open the complete project folder in PsiDE. Use **Tests → Run all** or select a chain scenario. For the same scenarios in the terminal use the native SDK and a supported browser.

```sh
psidk deps fetch tickets --github --out ready
psidk deps check ready
psidk test ready
```

Test fixtures and simulator hosts are pinned by the project. These local scenarios run with simulated accounts. They do not establish live account authority, network consensus or billing.

## Source debugger

Open a Rust or C++ file, choose **Debug**, set a breakpoint with F9 and press F5. Select a call frame to inspect its parameters and locals. Use F10 to step over, F11 to step into and Shift + F11 to return. Standalone functions support live suspension or replay. Test-chain scenarios record a trace you can step through in either direction. The [debugging guide](Debugging.md) covers Tickets, the agent and scripted psidk runs.

## Vim mode

Open **Editor settings → Key bindings** or click **Vim** next to the file name to switch between the standard editor and CodeMirror with Vim bindings. The preference applies across projects and persists in browser storage when available. The status line shows the current mode. Use `i` to insert, Escape for Normal, `v` for Visual, `/` to search, `u` to undo and `Ctrl+R` to redo. Vim also supports commands such as `:%s/old/new/g`. Enter `:w` to save locally or `:build` to build and preview. Both work offline. Project autosave and the regular build shortcut remain active. Each file opens with a fresh undo history. Binary assets stay read-only.

The bundled `vim.mjs` contains the third-party notices. To rebuild only this optional module, run `npm ci --ignore-scripts` then `node bundle.mjs` in `vim-tools/`. To exercise both browser engines with Playwright Core installed, run `node test/vim-browser.mjs` or supply a standalone HTML file as its last argument for an offline run.

## Edit with AI

Click **AI** to work with the current project or **New app · empty project** to start from zero. Inside Home, choose **Connect in AI** to add OpenAI, Claude, Gemini, Grok or local models. Close AI and use **Refresh models** in PsiDE to choose which models to share. Pick one marked **@ai**. Approve requests separately for each app and model, with optional token limits. The [assistant guide](AI-assistant.md) covers the available models, local setup and limits. Review each proposed change and run the checks before opening a separate copy.

In desktop Chrome with the updated Home shell, **Share preview** asks for access to the rendered app. Choose whether to allow optional local model review and how long Home should remember the decision. The browser asks you to choose its source each time you start a new share. See the [image review instructions](AI-assistant.md#share-a-preview-with-a-local-model).

## What each starter contains

- **Rust** runs a small `no_std` Rust 2021 function from a React seating planner. The Wasm rustc uses its own linker.
- **C++** compiles the seating calculation with Wasm Clang and wasm-ld. The freestanding C++20 module runs without system headers or a standard library.
- **React** starts with a TypeScript checklist and a stylesheet. It keeps the original `src/`, `test/ui.json` and `release/` layout.

Use `app.toml` at the root as the source description. The editor and terminal derive the build from the same account, roles and source files. For a Rust or C++ starter named `my-hall`, the UI entry is `ui/MyHall.tsx`. Its `pside:wasm` import loads the helper built from `services/my_hall.rs` or `services/my_hall.cpp`. The helper runs in the browser. When you need an on-chain service, start with a service project such as Tickets or Funding.

Use **Test UI** to exercise `tests/ui.json`, or run `psidk test-ui /path/to/my-hall --json` with Chromium. Review `AGENTS.md`, check `[pages.policy]` in `app.toml` and replace the artwork, screenshots, profile, listing and terms before publishing.

Every starter includes a README, tests, project settings, SDK lock, frontend, site policy, profile, icon, listing and terms. Replace the sample content. Review the complete release directory before sharing it. The separate [Tickets project](https://github.com/gofractally/tickets) uses the Cargo profile with its own pinned dependencies.

## Use PsiDE offline in Home

Install Home as a PWA and open PsiDE once while online. Wait for **Offline ready** in the footer. This saves the editor, local Git and web tools. Import each app and its pinned dependencies before going offline. Online builds load language tools on demand. Open **Offline ready** to install either SDK or both for disconnected builds. The dialog shows the additional storage needed and the requirements of the selected project.

| Project | Offline tools |
| --- | --- |
| React, TypeScript and web builds | Included with the editor |
| Freestanding C++ starter | C++ SDK with Clang and wasm-ld |
| Rust starter, Rust Tickets, funding | Rust SDK with Cargo and the pinned Psibase libraries |
| C++ Tickets | Both SDKs for the C++ ledger, Rust query service, verifier, client plugin and CLI |

Check that the tools you need say **Ready**. Launch Home offline and select **Open PsiDE**, or launch the saved `/@pside/` route directly. Local edits and branches share the same browser storage as your online workspace. Keep the same browser profile. Check readiness again after an SDK update.

The Cargo lock covers both Tickets implementations. It pins the Rust dependency manifest and the hashes of Clang, wasm-ld and the PSIDK service pack. The Rust ledger can build without downloading those C++ binaries. The C++ driver checks their bytes against the pins before compiling.

The Rust offline installation retains every Cargo input in the selected SDK manifest. Builds prefetch the inputs seen in a representative build. Every dependency still has a directory entry and its original size. If the compiler or a macro needs a file outside that set, PsiDE retries the build once in a fresh filesystem with all inputs verified. This saves transfer and memory during typical builds without limiting which files can be read. A dependency can be supplied by a pinned source library. A new prebuilt library or compiler capability requires a compatible profile.

### C++ service support

The C++ starter still builds a freestanding C++20 site module. The Tickets profile uses the network's C++23 PSIDK service pack. It includes target headers for Psibase, PSIO, Boost and libc++, and the service runtime. Provider wrappers come from the project’s verified dependencies. The linker exports the service entry points `start` and `called`.

The compiler uses SDK headers, verified provider headers under `deps/<account>/include` and project headers under `libraries/<name>/include`. The `generated/` prefix in `services/tickets.cpp` selects the schema-derived declarations alongside the provider headers. Changes to either set of inputs invalidate the compiler cache. See [Preparing the dependency SDK](https://github.com/gofractally/psisdk/blob/main/tools/prepared-dependencies.md) for the maintainer steps.

The disconnected editor has no Home session, signing authority, Vault or network access. Review and commit locally. Return to Home when connected for GitHub, the App Store and network AI. Anyone with access to that browser profile can see local projects. Browser storage can be cleared or evicted. Keep a separate backup.

## Work locally and keep history

Click **GitHub** in the footer to inspect a repository's branches and commit graph. **Compare with…** shows two histories together. Open a selected revision as an unlinked copy or switch to the sync controls. See [GitHub setup and history](GITHUB.md).

Browser edits are saved in IndexedDB. Imported folders become browser copies. A folder import does not ingest an existing .git directory. Click **Git** in the footer to commit, restore an older working tree, or export a Git bundle. Use **Branch…** at any revision, **Compare files**, **Merge…** or **Rebase…**. Rewriting local commits creates a backup branch. **GitHub** can fetch and publish the complete ancestry of a selected branch. For projects that use snapshot sync, those controls remain available separately. The author field accepts a name or a name and email. The bundle includes deleted files in previous commits. Review it before sharing. Local storage can be cleared or evicted. Keep a separate backup. A standalone file's storage can vary by browser profile and location.

**Source** downloads the current files, including uncommitted changes. **Release ZIP** exports built files with fixed metadata and the entire source snapshot under source/. Review this public folder for secrets before sharing. **Verify** rebuilds from this snapshot with the trusted local SDK. You can check the most recent build, a ZIP or a public App Store version. Git is optional. Git history's **Build record** becomes available when the last successful locked build matches the committed tree. The detached record includes the SHA-1 Git commit and tree IDs plus independent SHA-256 fingerprints of the source, prepared SDK and build. It has no signing authority. The current App Store does not enforce independent rebuilding or Git IDs.

```sh
git clone hall.bundle hall
git -C hall fsck --full --strict
```

## Compare the two implementations

In **Application** view, expand **Services**. The two @tickets rows open `services/tickets.rs` and `services/tickets.cpp`. Choose the active version from **Service** and press **Build**. Selecting C++ adds `source = "services/tickets.cpp"` under `[service]` in `app.toml`. Selecting Rust removes that override and uses the default crate. Editing either file leaves the other available. The package always contains both sources and a single active event ledger. Switching the service gives the preview a fresh local chain.

The C++23 ledger implements all nine actions with PSIDK dispatch, tables and PSIO reflection. It calls Tokens and NFT directly through typed C++ service wrappers. At compile time, the generated interfaces check the full reflected Tickets API and the methods Tickets uses on Accounts, NFT, Tokens and Transact. Each dependency can add unrelated actions independently. The SDK runs Clang, wasm-ld and Binaryen in Wasm. Both ledgers use the same table layout, RPC service, admission verifier, client plugin, CLI, UI and test scenarios.

Use **Files** to see the physical layout. Cargo finds each Rust library through an explicit path in its manifest. **Generated** opens read-only output files after a build. The editor remembers your view and Vim mode.

## Explore linked accounts

See [Typed dependencies](Dependencies.md) for generated C++ and Rust interfaces, library imports, compatibility checks and CLI examples.

In **Application**, expand **Dependencies** and select **+ Add dependency**. Search the project’s verified provider exports, read an API before adding it, and give the account a purpose for the listing. The picker edits the app manifest and marks the project changed. A rebuild includes the new declaration. Adding an account does not grant it permissions, import a Rust crate or install a service. To remove a declaration, reopen the picker and select **In project**. The sidebar keeps references required by a component or a package.

Try `setState` under **@tokens**. The `DepositPolicy` enum shows what each value means, with the compiled `u8` beside it. **+ Add note** saves Markdown in project source. To document your own service, build Tickets and open **Services → @tickets → API docs**. Search `assign` and follow its source link to a Rust or C++ annotation. Choose **+ Write docs** for supplemental Markdown.

[Service documentation and examples](API-documentation.md) describes the tags, schema checks and generated `schema/tickets.docs.json`. The SDK accepts matching `service/<account>.docs.json` files next to a package’s schema. The project pins the provider reference by Files CID. The listing verifier checks generated documentation when it rebuilds the source. It cannot certify that the prose describes all runtime behavior.

Open **Dependencies → @tokens**, search for `transfer`, expand the action and choose `Address` in its signature to inspect that type. Choose **Client** for plugin calls or **Live queries** for the subscribed view. **Queries** shows the service’s read interface. Available sections depend on the package. Select **Used by** to open a declaring file, or use the back button to return to your previous editor position.

The list merges application component declarations, the account names and purpose strings under `[dependencies]` in `app.toml`, and named Psibase packages and install actions in Cargo manifests. For Tickets this includes @nft, @tokens, @appstore, @home, @accounts, @http, @ipfs and @transact. Its own services appear under **Services**. Pinned provider contracts come from the project and work offline. Use **Review publishers and CIDs** to inspect the package identities. Undeclared runtime calls cannot be discovered from metadata. An unknown account stays visible even if its interface is unavailable.

## How builds work

PsiDE and `psidk` read the same `app.toml` and run Wasm tools against a virtual filesystem. The editor runs compilation in a browser worker. The terminal uses the native Rust executable. The SDK profile, fingerprint and Files handle in `pside.lock` bind the project to the installed toolchain. Optional `locations` help find the content. The SDK generates `psibase.json`, service mappings and site policy in the deployment folder.

* **Rust** uses a Cargo-compatible subset. The driver resolves local source crates, provider exports and supported features against the prepared platform libraries. It orders compiler jobs and runs `rustc` and the pinned procedural macros. General Cargo workspaces and arbitrary `build.rs` scripts are unsupported.
* **C++** uses Clang and the Wasm linker directly. The standalone template builds a freestanding module. For Tickets, Clang and wasm-ld build the service using the pinned PSIDK headers and libraries. There is no CMake configure step.
* **Tickets** first builds the API with an empty schema. The generator reflects the service types and writes the real schemas. A second API pass consumes those bytes. The driver links the services, runs Binaryen, embeds and checks the schemas, prepares PQL queries and bundles the UI with SWC and Rollup.

### Release optimization and reproducibility

Clean builds, cached builds and Verify use the same release flags. Rust passes LLVM bitcode from project crates to its in-process linker. The psinet preview supplies precompiled platform rlibs with Wasm object members, limiting cross-library optimization. The platform LTO regression check requires a separate bitcode-enabled library build. C++ uses full LTO on the application and compatible PSIDK libraries. Both linkers run single-threaded. Independent compiler jobs can still run in parallel. The service pass through Binaryen follows linking, then PsiDE adds the generated schemas. Debug keeps project sources, line information and conventional object files for stepping. SDK libraries and platform-specific assembly can still contain previously compiled code.

An upgraded toolchain has a different SDK digest. Keep the original kit when reproducing an older release. To move a working copy forward, select the matching SDK profile, update its lock deliberately and review a clean build and its tests before publishing.

## Parallel builds and verification in psidk

Run these commands with the materialized checkout. Omit `-j` to select a worker limit automatically.

```sh
psidk build ready --out release -j 4
psidk verify release -j 8 --report json
```

Compiler jobs wait for their inputs. An API can be rebuilt with reflected schemas while independent services link.

## Compiler cache

Builds and AI build/test tools reuse successful compiler outputs across sessions. The log shows hits and misses. Keys include the verified SDK, command, environment and relevant inputs. Rust tracks files actually read, including macro inputs, plus file sizes observed through metadata and the set of available project and generated paths. C++ keys include all mounted sources and headers. The optimizer uses the linked module bytes. The worker also keeps the last service build in memory for UI-only changes.

Browser storage uses IndexedDB for the current origin. The CLI uses the platform cache directory under `PsiDE/compiler-v1`. To relocate it, set `PSIDE_CACHE_DIR` to an absolute directory outside the project and SDK. Each store retains up to 256 MiB or 2,048 entries and evicts the least recently used entries first. Cached artifacts may contain source strings and paths. They stay local and separate from project snapshots. If storage is unavailable, builds can still run.

Choose **Editor settings → Clean build** to bypass both caches once. **Clear cache and rebuild** removes all projects’ compiler entries for this browser origin and repopulates the current build. The CLI equivalents are `psidk build ... --clean` and `psidk build ... --clear-cache`.

**Verify always rebuilds from source** without opening the persistent store or using a previous preview. A local checksum detects damaged cache entries. Anyone with write access to the developer’s profile could replace both bytes and checksum. Use Verify to check the release independently.

Run `node test/compiler-cache-browser.mjs` in a prepared SDK with Playwright and Chrome to test both Tickets variants across browser restarts, AI checks, edits and independent verification. Run `node test/compiler-cache-cli.mjs` for cross-process checks of both language templates, AI tools, corruption recovery and cache controls. Set `CLPSI_VERIFY_BIN` to use a matching native executable on another platform.

## Hosted deployment

In a signed-in PsiDE window inside Home, choose **Deploy** on a site project. Review the icon, banner, description, screenshots and terms. **Edit listing** returns to the source. Use **App Store** in the sidebar for artwork and profile fields.

1. Choose the publishing account. **Choose in Home** changes the active identity. **New primary account** opens Invite. Review the gift, fuel and network fee before creating a separate account for this device. Finish passkey setup, then open PsiDE from that account. You may have to add PsiDE again. Home currently requires a primary account to approve the Files allowance and App Store release. Leave any delegated role before publishing.
2. Choose **Change account and rebuild** if the target differs. PsiDE updates the project and rebuilds its snapshot. Check the destination, the included source and the site this will replace. Keep credentials and private files outside the project.
3. Choose **Deploy @account**. The first upload asks for a Files allowance. The suggested amount covers approximately three builds. The app account also needs fuel. A file may be up to 1 MiB. If the allowance runs out, change it in **Files → Apps → PsiDE**.
4. The App Store presents the exact folder ID and listing. Choose **Publish and list** to activate the site and create or update the card together. Declining leaves the current site in place. Staged content remains in Files.
5. Edit and choose **Deploy** again. PsiDE rebuilds changed files and remembers the target for the next review. **Release ZIP** remains a separate export.

This network’s App Store can publish a site, its client and CLI modules and its source. Installing on-chain service code requires a separate service deployment. Tickets needs its three service accounts, so use its Home preview for local testing. The standalone HTML has no network signing authority. A configured loopback signer is restricted to the account it was started with.

## For maintainers

See [the source guide](SOURCE.md) for restoring a matching installation. Compiler profiles pin the platform libraries. Provider APIs, fixtures and libraries have independent project pins.

## Measure data efficiency

Run a project in the local Home preview. Open **Data efficiency** to inspect the session and download JSON. The Test chain panel also reports the service operations in a scripted replay. The scenario supplied by Tickets uses a fixed reference build. Use the project preview to measure changes to your own compiled code.

Compare the same user actions on the same starting state. Check the first load separately from a warm subscription. A refused transaction may still perform reads. Transaction bytes include action arguments. Proofs, schema responses, PQL bodies, UI and history events, plugin deliveries and live answers are shown separately. Adding these stages together double-counts data. Row writes count the value bytes sent to the database before compression. Equal offsets are a clue to large rewrites, and identical answers can accompany legitimate pending and confirmed updates. The optional gzip number compares compiled service modules only. Disk usage depends on the node's storage engine.

### Run from psidk

Use `psidk efficiency ready --json` on a materialized project containing a Home scenario, with a supported browser installed.

## Compare Tickets implementations

Use a separate copy of the materialized Tickets checkout for each language. In the C++ copy set `source = "services/tickets.cpp"` in the `[service]` table of `app.toml`. Build and verify each project with its own output directory. Compare each implementation against the matching browser release.

## TypeScript and IntelliSense

Open a TypeScript file. **Ctrl+Space** offers completions. Point at a symbol or use **Ctrl+I** for its type and documentation. **F12** follows a definition, **Shift+F12** finds references and **F2** previews a rename. Review the edits before applying them. The shortcuts work with standard editing and Vim. The language service runs in a worker on this device.

The SDK enforces strict TypeScript checks for the editor. The editor, compiler worker, Git and AI adapters, and release explorer have TypeScript sources. Shared runtime libraries use ES modules. Templates and examples are projects in their own right. Open them separately to check them against their own schemas. Editor builds use the pinned compiler without running scripts from the checkout.

### Typed inter-app calls

Keep the exact client contract under `deps/<account>/client-api.json`. Use `import type` for the generated client methods. The SDK checks a project's own pinned client contract against the compiled plugin. For example, PsiDE checks that Git's signing payload and response still match the adapter it calls.

```ts
import type { Methods } from "@psibase/github";
type Authorization = Methods["authorize"]["args"];
const request: Authorization = { repo: "gofractally/pside", write: false };
```

For service calls, pin the service through **Dependencies**. Use the generated `Service` interface inside an authorized adapter. The Tokens service requires a token ID, structured addresses, an integer quantity in base units, a memo, data, flags and terms. Let the caller provide the authorized arguments and policy for the transfer.

```ts
import type { Service } from "@psibase/tokens";
type Transfer = Parameters<Service["transfer"]>[0];

export function transfer(tokens: Pick<Service, "transfer">, args: Transfer) {
  return tokens.transfer(args);
}
```

The type import generates no runtime code or permissions. A client plugin still requests the operation through the normal authorization flow. Validate untrusted input at runtime and test rejected permissions as well as success.

### Agent tools

Use `typecheck` for project diagnostics and `intellisense` for symbol queries. Positions accept one-based line and column or a zero-based UTF-16 offset. Rename returns proposed edits for review. From a materialized PsiDE project run the following commands.

```sh
psidk agent --project . --tool typecheck
psidk agent --project . --tool intellisense \
  --query '{"kind":"diagnostics","path":"ui/desk.mts"}'
```
