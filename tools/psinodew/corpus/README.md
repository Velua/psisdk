# psinodew native replay vectors

These are binary blocks from three disposable local Rust `psinode` databases. The native `ForkDb` produced and saved each block. A second native database replayed the canonical PSSZ bytes with `fork_db::execute_block`. A third joined by applying the state deltas with `state_deltas::apply_block_delta`. After finishing the join it executes the last block and checks the resulting head. The generator compares every service and native row, both state roots, and the producer and replay delta bytes. It also checks that a damaged or repeated delta is refused.

The tests use deterministic developer keys and a controlled workload. They involve no live network, personal account or wallet. Never fund these test identities.

| Folder | Blocks | Transactions | Signed blocks | Transaction proofs | Deltas |
| --- | ---: | ---: | ---: | ---: | ---: |
| `vectors` | 6 | 14 | 0 | 0 | 5 |
| `signed` | 4 | 8 | 3 | 0 | 3 |
| `proofs` | 9 | 18 | 8 | 8 | 8 |

All three chains begin at height 2. The totals include genesis and automatic block-start transactions. Every nonterminal delta is committed by the next block. The final block must be executed to reach the tip. A delta join requires an authenticated header chain or a trusted checkpoint. Checking a file against an untrusted header alone cannot establish which chain it belongs to.

## Coverage

* `vectors` uses the node's own state-delta test service. Its transactions insert, replace, edit and remove rows, including creation and removal inside one block. One producer-side transaction fails after writing. Its writes roll back and the transaction is excluded from the block.
* `signed` boots the pinned Rust system modules, including Transact, Accounts, Producers, SetCode and verify-k1. Alice and Bob sign blocks. They use auth-any to create and read subaccounts.
* `proofs` adds auth-sig and uses signed transactions. Genesis registers a replacement signing key with proof of possession. Block 3 deploys a test service through SetCode. The native producer checks its return value is 1 in block 4. Block 5 upgrades the service, which returns 2 in blocks 6, 8, 9 and 10. In block 7 Alice signs a transaction calling `producers.takeKey` to rotate her producer key. Bob remains on the schedule and signs block 8. Alice signs blocks 9 and 10 with her new key. Both transaction and producer claims name the stored verify-k1 code by its full 32-byte hash. Transaction proofs use the node's held gas budget.

Each negative control is an alternative block to try against the same predecessor before applying the valid block. All three fail native validation with `signature invalid`.

* `badSignature` flips one bit in block 3's producer signature.
* `badProof` flips one bit in a transaction proof in block 3, recomputes the proof hash and transaction root, and signs that block again with the correct producer key. The native generator explicitly checks the body commitments and producer signature before testing the transaction rejection.
* `badOldKey` keeps block 9 and its header intact, with a signature from Alice's retired key.

## File format

Each directory contains `index.json`. Resolve filenames relative to it. The index is a test oracle. Validation should obtain commitments from the blocks themselves.

* `chainId` is the first block ID. Each `block` is PSSZ of `psibase::SignedBlock`. Its `header` is PSSZ of `psibase::BlockHeader`. The wire block contains the producer signature.
* `id`, `serviceRoot` and `nativeRoot` come from the pinned block ID and `fork_db::build_state_checksum`. None of these fixtures has indexed event rows.
* `rowCount` counts service and native rows. For `rowHash`, sort by database number (native 0, service 1), then key bytes. Hash the PSSZ of `Vec<(u32, Vec<u8>, Vec<u8>)>` containing the database number, key and value of each row.
* `traces` contains each packed transaction ID and a hash of the PSSZ transaction trace. Before hashing, recursively clear only `ActionTrace.total_time`. Apply the same normalization to each entry of `proofTraces`, which contains the proof-check trace hashes in execution order.
* `delta` holds canonical PSSD bytes. `deltaId` and `deltaSize` are the IPFS file reference digest and byte length in the next header's `previousDelta`. `deltaHash` is SHA-256 of the raw bytes. The two digests can differ for multichunk files. All four fields are null on the last block.

All hashes use SHA-256 and lowercase hex.

## Reproduce

The generator uses the pinned node's Cargo lock, test Wasms and state-delta test helpers. It extracts both Git commits to a temporary directory and adds only an integration-test target. It does not alter either checkout. It needs Git, tar, Bash, native Rust build tooling and cached Cargo dependencies. The verified toolchain is Rust 1.100.0.

Use a Psibase checkout containing `7bcb9f233ad3e6ac648e6627c89936587731245c` and psio at `c9504032f069cdb49c6d6b7f6cf6a7add4a0413d` under `external/psio`, or set `PSIO_SOURCE` to that separate checkout. Once the locked Cargo dependencies are cached, run from this directory with a new output path.

```sh
./generate.sh /path/to/psibase ./reproduced
for chain in vectors signed proofs; do
    diff -qr "$chain" "reproduced/$chain" || exit 1
done
```

The three vector folders are browser test inputs. Keep `generate.sh`, `oracle.rs` and `production.rs` with the tests for native reproduction. Neither the test databases nor the vector folders belong in an application release.

## Optional multichunk case

Set `PSINODEW_STRESS=1` when running `generate.sh` to also generate `stress/`, using the complete workload from the native state-delta test. It contains six blocks and 17 transactions. Block 3's 2,201,230-byte delta has an IPFS reference digest distinct from its raw SHA-256 digest. The generator asserts that distinction and runs the same replay, delta join and tip checks. This case shares genesis with `vectors/` and then follows a different history. Keep the generated stress files outside the repository and demo.
