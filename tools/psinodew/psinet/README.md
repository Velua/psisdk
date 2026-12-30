# Native Psinet replay corpus

This offline harness creates a new signed development chain using the native package installer, producer and validator. The signed blocks are generated locally. They are independent of any public chain, running node, credentials or wallet. The producer key is deterministic public test material. Never fund it or use it on a live network.

## Inputs

Psinet `92cf6329e0a8674b1d72574d48a568707819d618` pins Psibase `7bcb9f233ad3e6ac648e6627c89936587731245c`. The generator builds **that native engine** from a fresh Git archive, with psio `c9504032f069cdb49c6d6b7f6cf6a7add4a0413d` and the unchanged node Cargo.lock (SHA-256 `9e1c292d332670af9fd1d8854bf2ba241b416a0b30f49d7cc21d845cd6354f82`). It uses the same `create_boot_transactions_as` path as Psinet's `tools/local-boot.rs`, a fixed clock and a single test producer. The pin records no official set of package bytes. The two **package inventories** below are separate, prebuilt development inputs.

* **small and long** use the unmodified 94-entry Psibase development inventory built for `667421352818a4148d87aa33d0eacd1963769065`. Its `index.json` SHA-256 is `c91c69d4344f8c5b700f04eede7514500ad6517155cfc493323ae5f9911253d1`. Resolve Producers, SetCode, TransactService, VerifyK1, Packages and AuthDelegate with their dependencies. The result contains 35 packages. Optional UI installation is off. Both chains have identical signed blocks through height 17. The longer chain provides the next commitment to the delta at 17.
* **full** uses the unmodified 81-entry Psinet development set recorded in its `FROM` receipt under Psinet `2c95c0320b62d3966ac943c5cf0333b6cacd8663`. Its actual base package set is `7c5cb13a14bc1841c935dbe57b0d503233a7c828`. Its final `index.json` SHA-256 is `7901ea41fe78bae412f09e7872f337bc972c3be9c7264a60cded076a9995bdc6`. ProdDefault and VerifyK1 resolve to 60 network packages including Fuel, Invite, Home, Supervisor, Vault, App Store, Tokens and NFT. The UI sites are installed in Files. The remaining 21 packages are node-local. They do not become on-chain code. This exercises the complete historical set on the current native validator. It does not establish a fresh build of every app at the newer pin.

## Why the full corpus includes six signed blocks

The full boot enables CPU billing. At the pinned source, `packages/system/Transact/src/Transact.cpp` reads `cpuLimit.getCpuTime()` and passes `cpuNs` to the billing service. The producer records this subjective result in the block. A validator reads the recorded result in `rust/node/psinode-native/src/transaction_context.rs`. Two local productions agreed through block 26. The same transaction at block 27 measured 886,917 ns in one run and 1,143,458 ns in the other. Its recorded measurement changed the billed state and subsequent block IDs. Both signed chains validated independently.

For exact comparison, `full` re-creates the boot through height 26. It then imports the original six signed blocks in `witness/` through native `ForkDb::insert_block` and `async_switch_fork`. The generator checks the parent, height and selected head, runs every block again in the independent validator, and computes all deltas locally. The witness contains no private key, expected state, trace or delta. Keep these files in native test tooling only, outside PWA and app bundles. The six files total 4,284 bytes. Their concatenated SHA-256 in height order is `d1b678031c70c53e01378077800c8d31aed66b143c891c23a801246c36e31003`.

The separate `full-fresh` mode creates all 31 signed blocks from scratch with native billing on this machine. Its final six blocks should be compared with their own regenerated manifest. The compact and long modes use no witness and produce all blocks.

The generator checks the chosen index digest and validates the SHA-256 of every named package before resolving dependencies from a private copy. It uses the package's stored checker-code hash for both the producer and the transaction signer. The quick encoder used in synthetic fixtures can yield a different checker ID.

## Reproduce offline

Use Bash, Git, tar, a Rust toolchain compatible with the pinned node and an already populated Cargo cache. Supply the exact package folder containing `index.json` and all its `.psi` files. The large packages, Cargo cache and generated blocks are external test inputs. The generator does not download them.

```sh
# Set PSIBASE, BASE_PACKAGES and PSINET_PACKAGES to the inputs described above.
# Set PSIO_SOURCE if the psio Git repository is outside PSIBASE/external/psio.
./generate.sh "$PSIBASE" "$BASE_PACKAGES" small ./check-small
./generate.sh "$PSIBASE" "$BASE_PACKAGES" long ./check-long
./generate.sh "$PSIBASE" "$PSINET_PACKAGES" full ./check-full
shasum -a 256 ./check-*/index.json

# Optional independent producer run with new CPU measurements
./generate.sh "$PSIBASE" "$PSINET_PACKAGES" full-fresh ./fresh-full
```

Each output directory must be new. Cargo runs with `--locked --offline`. To exercise another trusted development inventory, use `full-fresh` and supply its independently authenticated `PSINODEW_PACKAGE_INDEX_SHA256` explicitly. Record new chain anchors for that run. Even a different compression result can change chain identity. The pinned references below were generated on arm64 macOS.

| Mode | Heights | Boot heights | Blocks (bytes) | Deltas (bytes) | Traces | Tx proofs | Final rows |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| small | 2–17 | 2–4 | 5,580,754 | 5,512,927 | 33 | 13 | 661 |
| long | 2–97 | 2–4 | 5,636,914 | 5,546,227 | 193 | 93 | 741 |
| full | 2–32 | 2–26 | 26,177,298 | 12,913,583 | 63 | 6 | 5,985 |

Expected SHA-256 values for the generated manifests follow.

```text
2ce7c0f2c8485594d2fbfc89982aed5a1fd06825b67cbf123ba783c0f2c94207  check-small/index.json
de0d128c83285762b83fc212bc9cdd19715d9d3fe2c96e05cb6856b47c4b2ea8  check-long/index.json
98f906f2d48b014f5123ca68ff3aba1feb76c4a02f3b2358efb0ea823817d661  check-full/index.json
```

## Scope of the checks

The native ForkDb produces the boot and one authorized `accounts.getAccount` call per subsequent block. Trace counts include genesis and automatic block-start transactions. A separate database executes each signed block with `execute_block`. The oracle compares ordered service/native rows with the producer, records both state roots, hashes each trace after removing timing, and checks the raw state deltas against those of the producer and each following header. It rejects a changed producer signature and corrupt or repeated deltas. It applies the committed deltas to a third database and executes the last block normally. A further database closes after a delta join five blocks below the tip, reopens and executes the five remaining signed blocks. These checks exercise native validation and storage, independent of networking, fork choice among remote peers, multi-producer agreement and UI rendering.

The output uses the same reference format as the smaller synthetic corpus. `index.json` lists the chain ID, canonical signed blocks, PSSZ headers, PSSD deltas, expected roots and trace digests. A delta needs the next authenticated header. The final block has no delta file. A consumer must pin a trusted chain ID and head independently of the untrusted delivery source.

## Test competing histories in the browser

After creating both full directories above, pass the directory containing the generated client modules and both corpora. The test saves the first history immediately after the fork. Both Chromium and WebKit must reject an extension from the second history, retain the saved head, then accept the extension from the first history and recover it after closing the worker.

```sh
node fork-test.mjs "$OUT" ./check-full ./fresh-full
```
