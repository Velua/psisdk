# The app.toml reader

PsiDE and psidk read an app's description with Psibase's own reader,
`rust/app-reader`, built as a WebAssembly module with no imports. No copy of
its source is kept here. `ide/reader.wasm` is what Psibase's
`rust/app-reader/module.sh` builds, and `ide/reader.mjs` is the adapter: it
carries bytes in and reads the answer by the module's layout, which the
reader's own `src/wire.rs` describes. Every rule of `app.toml` is the
module's; there is one reader.

| | |
|---|---|
| Psibase commit | a915cfd741972455475b70e73aa1d6a01ac59d22 |
| Compiler | Rust 1.100.0, `wasm32-unknown-unknown` |
| `ide/reader.wasm` | 328,273 bytes, sha256 `4e1a1cfa6a29145463c9afbe83976051b6ecac521795a6e22645880aca66905e` |

```js
import {createReader} from './reader.mjs'
const read = createReader(wasmBytes)
const plan = read(files.get('app.toml'), files.keys())
const generatedManifest = new TextEncoder().encode(plan.manifest)
const crates = plan.units.filter(u => u.language === 'rust')
  .map(u => read.cargo(files.get(u.source + '/Cargo.toml')))
```

`files` is a map of regular project-relative file names to UTF-8 or binary
bytes. The SDK supplies the module bytes. The module has no imports and
receives only the requested document and file names. It cannot read the local
machine, run commands or fetch from the network. See
[the typed interface](../../ide/reader.d.mts).

`plan.manifest` is `psibase.json` as a build writes it, byte for byte. An
app's install steps (`[[install]]`) are in that text and nowhere else.

## What the SDK does not build yet

The reader reads `[module.NAME]` (a wasm for the page) and `[pages.scripts]`
(a script of the site besides the entry). This SDK builds neither yet:
`readApp` in `ide/app-kit.mjs` refuses an app that has one, by the table's
name, before anything is built.

## Reproduce

```sh
sh tools/app-reader/module.sh /path/to/psibase /path/to/an/empty/folder
node tools/app-reader/tests/check.mjs
node tools/app-reader/tests/check.mjs --browsers
```

`module.sh` runs Psibase's own `rust/app-reader/module.sh` at the checkout
given, with Rust 1.100.0, and says whether `ide/reader.wasm` is the bytes it
built; with `--write` as a third argument it replaces the file. The browser
tests need Playwright Core with Chromium and WebKit; set `PLAYWRIGHT_MODULE`
to an absolute path to an installed `playwright-core/index.mjs` if it is
outside the local module search path.
