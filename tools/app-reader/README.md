# Temporary app.toml reader

Use this for the migration trial until Psibase supplies its reader as a Wasm module in the SDK. Replace the module and its adapter together. Keep one reader.

```js
import {createReader} from './reader.mjs'
const read = createReader(wasmBytes)
const plan = read(files.get('app.toml'), files.keys())
const generatedManifest = new TextEncoder().encode(plan.manifest)
const crates = plan.units.filter(u => u.language === 'rust')
  .map(u => read.cargo(files.get(u.source + '/Cargo.toml')))
```

`files` is a map of regular project-relative file names to UTF-8 or binary bytes. The SDK supplies the module bytes. The module has no imports and receives only the requested document and file names. It cannot read the local machine, run commands or fetch from the network. The JavaScript adapter uses a private, length-prefixed binary call frame. See [the typed interface](../../ide/reader.d.mts). A missing description names the converter. A fault attributable to a line has a one-based `line` on `AppTomlError`. A whole-document fault has a null line.

## Changes from the reference

The source is adapted from [gofractally/psibase at 8816592cb4](https://github.com/gofractally/psibase/tree/8816592cb489119680efa758d715ec80da942f3b/rust/app-build/src). The manifest writer is byte-identical to the original source. The reference's project reader produces the structured plan. The human-readable plan printer runs only in the native reference test.

* A sorted set of names replaces filesystem inspection. Empty directories have no representation. Hidden files do not participate in recursive C++ discovery. The adapter rejects backslashes, NULs and ambiguous file names and normalizes dot segments in source paths.
* The Rust source is a folder with Cargo.toml. The kit checks the package name after reading the crate document as data. The second Wasm entry point accepts nested tables, arrays, strings, booleans, finite floats and safe integers. Dates and integers outside JavaScript's exact range produce an error. Parsing Cargo data does not resolve a dependency or promise support for a particular crate.
* A page entry point is relative to the project root. A source folder supplies static assets. A declaration may include both explicitly. Entry alone does not implicitly copy a site folder. With neither, the usual site folder applies. The former command and output keys and any implementation selector are errors. Policy directive names and separators are checked.
* The revised brief replaces outside-library git, commit and sha256 with a required handle and optional locations. The reader checks the shape of these fields. The kit verifies content through the Files core. Locations are fetch hints for provisioning and cannot trigger a build-time request.
* The application's own source description is app.toml. The kit rejects retired source files. The only generated deployment manifest is psibase.json.

## Reproduce

Run from this directory with Node 25 or compatible. Browser tests require installed Playwright Core with Chromium and WebKit. Set `PLAYWRIGHT_MODULE` to an absolute path to an installed `playwright-core/index.mjs` if it is outside the local module search path.

```sh
node tests/check.mjs
node tests/check.mjs --browsers
node tests/reference.mjs /path/to/psibase
```

The reference test reads a local git archive at the specified pin and verifies source hashes. It compiles the original read, plan and manifest functions with their own 57 tests in a temporary directory. It compares the Wasm manifest against the native writer for every one of the seven apps. Three upstream page commands are replaced in memory with their real entry files. Two old C++ pins are replaced with a sample handle from Ipfs/FORMAT.md for the parser check only. Neither archive is fetched or compiled.

`./build.sh` is for rebuilding the SDK component itself with the checked-in Cargo.lock, cached dependencies and Rust 1.100.0 with wasm32-unknown-unknown. Application builds take the prebuilt reader.wasm directly.
