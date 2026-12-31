# Run the private signed producer

This test harness boots a fresh single-producer CFT development chain, serves psinode over an owner-only Unix socket, and checks the onboarding pins against local inputs. The browser receives the two public pins independently of the bridge. Never use this test configuration or these keys with a real network.

## Prerequisites

* The Psibase Git history at `7bcb9f233ad3e6ac648e6627c89936587731245c`, the engine specified by Psinet `92cf6329e0a8674b1d72574d48a568707819d618`. The only runtime change is the adjacent read-only HTTP patch. A separate Rust binary checks the returned records.
* The psio Git history at `c9504032f069cdb49c6d6b7f6cf6a7add4a0413d` under Psibase's `external/psio`, or specify `PSIO_SOURCE`. Use a recent Rust toolchain compatible with the pinned workspaces and a populated offline Cargo cache. Git, Bash, Python 3 and curl with Unix socket support are required.
* The same full package directory as the offline Psinet corpus, including `index.json` with SHA-256 `7901ea41fe78bae412f09e7872f337bc972c3be9c7264a60cded076a9995bdc6` and the 81 indexed packages. This prebuilt development inventory was recorded under Psinet `2c95c0320b62d3966ac943c5cf0333b6cacd8663` and uses base packages from `7c5cb13a14bc1841c935dbe57b0d503233a7c828`. The node runs 60 resolved network packages including installed UI assets. The 21 node-local packages do not become on-chain code. This exercises existing package bytes on the newer engine. Rebuilding all the packages at the engine pin is a separate test.

## Start

From the `live` directory, choose a new, short, private instance path outside any repository. The preparation script uses Git archives, preserves both lockfiles, and builds the binaries offline. A trusted existing CLI can be supplied via `PSIBASE_CLI`. Set `CARGO_TARGET_DIR` to a private warmed node build cache if available.

```sh
live=$(pwd -P)
bash node/prepare.sh "$PSIBASE" "$PSINET_PACKAGES" "$INSTANCE"
cd "$INSTANCE"
bash tools/start.sh
bash tools/boot.sh
bash tools/check.sh
python3 -B tools/test-bridge.py --bridge "$live/bridge.py"
cat run/proof/pin.json
```

The native node has no TCP listener or peers. The launcher uses test mode to allow local administrative reads without sign-in. Do not expose this socket, the instance directory, or the `run` tree via a web server. The bridge serves only the static app and selected sync records. Run it separately with `--socket "$INSTANCE/run/sock"`.

The verifier compares the genesis producer claim with the locally generated public key and the checker digest from the pinned VerifyK1 package. It verifies the four subsequent producer signatures, links the headers and compares the single-record and range encodings. Genesis at height 2 has no prior signer. Transfer only `run/proof/pin.json` through a trusted path. The policy is SHA-256 of the PSSZ genesis consensus. The chain ID is the native genesis block ID. A new boot generates new keys, timestamps, policy and chain ID.

## A network's own package set

The steps above expect the recorded development inventory. To capture a chain booted from a set a network's own build assembled (Psinet's `out/set/share/psibase/packages`, 99 packages at Psibase `da4c197db4`), state four things:

* `PSINODEW_INDEX_SHA256`: the SHA-256 of that set's `index.json`, taken from the build's receipt (`setIndexSha256` in Psinet's `out/playground-build.json`), not computed from the directory being checked. `setup.sh` refuses any other index.
* `PSINODEW_PROFILE=release` for `prepare.sh`. The programs are copied to `scratch/bin` in either profile.
* `PSINODEW_BOOT`: a boot client that gives a large set time. `psibase boot` gives every transaction one expiry 120 seconds after it starts, and a set of 211 boot transactions (284 MB) does not finish in that time on either build profile. Psinet builds its own client (`tools/prepare-boot.sh`, the example `psinet_boot`), which takes the same arguments and sizes the window by the bytes it sends. `boot.sh` runs it in place of `kit/psibase boot` when the variable names it.
* `--any-size` for `large/capture.py`. Its bar of one merged file above 32 MiB belongs to the large-set fixture, which fills state on purpose. Psinet's whole booted state is about 16 MiB.

A boot of that size takes more than 64 blocks. Under the large capture's merge setting the node has by then folded block 2's own delta into a merged file and answers 404 for it. `check.sh` says so and goes on: only `verify-native.mjs` reads that file, and the large capture does not. An instance that has booted is resumed with `tools/start-large.sh` and `tools/check.sh`, without a second boot.

Measured on one such run: boot 211 of 211 transactions in about 4 minutes 20 seconds (release build), checkpoint at block 319 with merged files of 15,077,280, 54,022, 69,921, 594,693 and 3,893 bytes, tails to 324 and 329.

## Finish

```sh
cd "$INSTANCE"
bash tools/get.sh status
bash tools/stop.sh
```

The producer runs at the native one-second interval. The test keeps confirmations indefinitely and sets a one-bit-per-second minimum sync rate for a long delta pruning grace period. This is a temporary demo, not archival storage. Disk usage grows over time. Stop the node when finished. To resume the same chain, rerun `tools/start.sh` and `tools/check.sh` without booting again. The instance directory includes disposable secret keys and must remain private.
