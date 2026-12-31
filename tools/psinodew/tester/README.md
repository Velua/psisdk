# The tester for a page

`psitestw.wasm` gives a test module that a page runs the tester's host
functions (the `psibase` imports of a Rust or C++ service test). The code
behind them is Psibase's own: the chains of a test and the bodies of the host
functions are the crate `rust/node/psitest-chain`, which the native tester
(`psitestr`) is built from too. The chain underneath is the browser node's:
the same staged `psinode-native`, storage adapter and engine.

## What is the same as on `psitestr`, and what is not

The same: every host function, its checks of the memory it is handed, how a
failure ends the test and in which words, a fork of a chain, the packages a
chain is booted from, the vault each chain has (Psibase's own
`psinode-vault`).

Not the same:

- The engine. Services run on the browser node's engine with its limits, not
  on the node's. A test that passes here ran on this engine; the proof of a
  service stays `psitestr`.
- No run is cut by time: a page has no thread to watch the clock.
- A chain's state deltas, its compiled code and its vault are kept in memory.
- A failed assert comes without the test module's backtrace.

## Building

    tester/prepare.py PSIBASE STAGE
    cd STAGE && cargo build --locked --offline --release --target wasm32-unknown-unknown -p psitestw
    link.py --tester STAGE/target/wasm32-unknown-unknown/release/psitestw.wasm psitestw.wasm

The tester has a stage of its own, which starts as the node's stage; the
node's stage, lock file and build are not touched by it. `Cargo.lock` here is
the tester's.

`PSITEST_CHAIN_SOURCE` names the crate's folder while the pinned Psibase is
from before the crate existed.

## The page's side

`tester.mjs` binds a test module's `psibase` imports to the tester's exports
of the same names; it knows no function by name. The tester never holds the
test module's memory: it reads and writes it through the imports of module
`guest` (`size`, `read`, `write`), tells a failure through `fail`, writes
through `say`, and draws randomness through `random`: the vault's, and the
bytes a service asks the node for (`getRandom`), which the node reads from
the machine.

A test module for a page:

- exports its memory as `memory` (the native tester takes the first memory
  from its engine; a page can only reach an exported one);
- is compiled without wide arithmetic for as long as a page's engine may
  lack it (Chromium 159 refuses the operators, WebKit 27.2 accepts them; the
  services a test deploys keep it, they run on the chain's engine);
- gets its WASI from the page (the packages it boots a chain from are files
  to it).

`run.mjs` is that page side whole. `runTest` gives one test module the kit's
WASI over files held in memory and the tester's imports, and returns the exit
status the native tester would end with. `openLibrary` does the same for a
test library that has one export for each test and no harness (what an
editor's test panel wants: it runs the tests it is asked for, one at a time):
the chain a test starts from is booted once for the library, and a failed
test ends that library, as it ends a test module. Both are synchronous; a
page calls them from a worker.

A library that boots a chain compresses the code of every module it boots
from, unless its caller names it a code store: a folder in `env`
(`CARGO_PSIBASE_CODE_STORE`, the variable `cargo psibase test` sets), whose
files the caller hands in with `files` and takes back with
`library.files(folder)` to keep for the next library. The files are the
native tester's own, name and bytes: a folder that `cargo psibase test`
filled serves a page, and the other way round. With a full store what is
left of a boot is the chain's own work on this engine.

Such a library is the crate compiled as a test build (`--cfg test`), which is
what makes the service macro export the node's host functions a service's
own code calls; `run.mjs` ties the module's `env` imports to those exports by
name, as the native tool's link step does.

## A project's Rust tests

`psidk test` and the editor's **Tests** run a project's Rust tests on this
tester. `tests/suite.json` names them beside the browser entry:

    "rustTests": { "crates": ["psi-core", "psi"], "packages": ["Tokens", "Psi"] }

- `crates`: the Cargo package names of libraries and services the project
  declares. Ordinary `#[test]` functions without arguments and
  `#[psibase::test_case(packages(...))]` cases of the signature
  `fn case(chain: psibase::Chain) -> Result<(), psibase::Error>` are run;
  `#[ignore]` and `#[should_panic]` are refused. A test build has `cfg(test)`
  and `cfg(pside_test)`.
- `packages`: what every case names in its attribute. The last is the
  project's own package: its services as this checkout builds them and the
  install steps of its `psibase.json` (sent by the app's account when the
  package is installed, as on any install), packed for the test and
  installed nowhere else (`ide/test-package.mjs`). The others come from the
  tester's folder.
- `pages` (may be left out): the name of a second package of the project,
  as in `"pages": "PsiPages"`. It is the project's own package and, with it,
  the app's folder as this checkout builds it: `psibase.json` at its top,
  the pages under `site/`. A case that names it in place of the project's
  own, `packages("Tokens", "PsiPages")`, gets a chain that keeps the folder
  in the account's files as an install does, and can ask the chain for a
  page of the app. A case that names the project's own gets no page. Storing
  the folder takes a case some seconds (about five for a folder of 6 MB), so
  only the cases that ask for a page name it.

A case's chain is made as the attribute makes it under `cargo psibase test`:
the test chain, with TestDefault and the named packages installed. One
library runs a crate's cases, so the chain they fork is booted once; a failed
case ends its library and the next case boots another. The cases run in a
worker of the page (`test-rust-worker.mjs`), outside the frame of the browser
tests: of the project only its test libraries are there, as modules that hold
the tester's imports and the page's WASI over files in memory.

### The tester folder and `tester.lock`

A network builds, from its Psibase commit, one Files folder:

- `psitestw.wasm`, this tester;
- `index.json`, a package index, and each package file it lists: XDefault
  (every test chain's node installs it), TestDefault, and whatever else the
  network's apps may name in `packages`, with all they depend on.

`psidk tester lock FOLDER` prints the folder's lock, `{"format": 1,
"handle": CID}`. A project carries it as `tester.lock`.
`psidk tester install PROJECT --source POOL` takes `POOL/<CID>/` into the
dependency cache (`testers-v1/<CID>`), checked against the lock;
`psidk tester check PROJECT` checks the installed copy. `psidk test` serves
that copy to its own page, which checks the whole folder against the lock
again before a byte of it is used (`ide/tester.mjs`).

A PsiDE that is not that page gets the folder in one of two other ways
(`ide/tester-browser.mjs`): from a copy the developer chose from disk under
Dependencies, kept in the browser; or, where the page is a network's own
PsiDE (`pside.<network>`), from that network's file store, asked for the
folder by its handle through the page's own origin and kept in the browser
after the first read (`networkFolder` in `ide/pinned-folder.mjs`, which a
platform's folder is read by too). Either is checked against the lock in
the same way.

### The page side as one module

    stage.py OUTPUT.mjs [--check]

writes a module whose export `testerGlue` is the text of `run.mjs` with every
module it imports inside it: `native/src/browser_cmd/tests/test-chain.mjs`,
which the worker imports.

## Checking

    node check.mjs psitestw.wasm MODULE.wasm [ARGUMENT...]

runs one test module under Node through `run.mjs` and ends as `psitestr`
would, with the same words on standard error for a failure. The module sees
no file of the machine: the packages `PSIBASE_DATADIR` and
`CARGO_PSIBASE_PACKAGE_PATH` name are copied into memory for it.

    node check-library.mjs psitestw.wasm LIBRARY.wasm PREFIX

runs each export of a test library whose name starts with PREFIX.
`CODE_STORE=FOLDER` gives the library that folder of this machine as its
code store. `GLUE=OUTPUT.mjs` runs it by the text `stage.py` wrote, loaded
the way the worker loads it.
