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
through `say`, and draws the vault's randomness through `random`.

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

## For a test frame

A frame that runs tests has no origin and is given its script as text, so it
cannot load `run.mjs` and the modules beside it.

    stage.py OUTPUT.mjs [--check]

writes a module whose export `testerGlue` is the text of `run.mjs` with every
module it imports inside it. A frame imports that text and has `runTest` and
`openLibrary`.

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
the way a frame loads it.
