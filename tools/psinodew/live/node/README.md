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

## Finish

```sh
cd "$INSTANCE"
bash tools/get.sh status
bash tools/stop.sh
```

The producer runs at the native one-second interval. The test keeps confirmations indefinitely and sets a one-bit-per-second minimum sync rate for a long delta pruning grace period. This is a temporary demo, not archival storage. Disk usage grows over time. Stop the node when finished. To resume the same chain, rerun `tools/start.sh` and `tools/check.sh` without booting again. The instance directory includes disposable secret keys and must remain private.
