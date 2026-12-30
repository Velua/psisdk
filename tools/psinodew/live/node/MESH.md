# Signed five-node test network

Use the same inputs as the [single producer](README.md). This test runs five independent native psinode processes on one machine. Each has a private database, an account key and a different block key. They peer with each other over owner-only Unix sockets. There is no public network listener. The test never relies on an open account. The keys are disposable and must stay inside the private instance directory. The harness uses local administrative test mode. Never expose its sockets or serve the working directory.

## Boot and activate BFT

From `live`, choose an unused, short absolute path for `INSTANCE`. A Unix socket name has a strict length limit. Prepare a new network once.

```sh
live=$(pwd -P)
PSINODEW_MESH=1 bash node/prepare.sh "$PSIBASE" "$PSINET_PACKAGES" "$INSTANCE"
cd "$INSTANCE"
python3 -B tools/mesh.py start
python3 -B tools/mesh.py boot
python3 -B tools/mesh.py check
python3 -B tools/change.py prepare
python3 -B tools/change.py activate
python3 -B tools/record.py initial
```

The first signer `prod` boots a one-producer CFT chain. The private launcher permits each newly generated signer to start once without the consensus-record recovery delay. A restart keeps the ordinary recovery rules. The first host name serves the web client, while the `psibase.localhost` alias lets the native peer connector reach the same Unix sockets.

The check binds the public producer claim and verifier to the bootstrap key and the pinned package inventory. Deliver only `run/proof/pin.json` to the web client through the trusted onboarding path. Use `--socket "$INSTANCE/run/prod/sock"` for the separate loopback bridge. The preparation step registers four real account keys through AuthSig. Each candidate's own node signs a proof of possession of its block key. The candidate registers that proof with Producers. The initial producer then proposes a change to BFT with prod, alpha, bravo and charlie. Delta stays synchronized as an observer.

## Exercise a committee change

For a direct test, run `python3 -B tools/change.py replace` and then `python3 -B tools/record.py final`.

For an installed-app offline test, **use the following commands instead**. Let the installed-app harness use the empty directory `$INSTANCE/gate-1` while the second command waits.

```sh
mkdir -m 700 gate-1
python3 -B tools/change.py offline gate-1
python3 -B tools/record.py final
```

The offline client signals readiness by writing `offline-ready` atomically with its chain, consensus, producers, applied height and finalized height. Prod, alpha and bravo each sign and submit the same proposal to put delta in charlie's seat. The service counts three votes on one decision. Each transaction must return a final receipt. The controller records a `go` marker only after all five processes report the new set and their lowest irreversible height is at least four blocks after the decisive vote. Its `proposalId` is the ID of the **block** holding that vote. The individual transaction IDs are in `run/receipts/replace-*.json`.

The recorder samples all five state checksums at the same height and waits for all five nodes to finalize it. Under `run/proof/initial` and `run/proof/final`, it saves the exact roots, statuses, signed header stream from genesis and native decoded rows. It checks each header link and the producer and commit signatures against local public keys with the native verifier. The independent client enforces quorum membership, transitions and finality. Do not compare the exact subsets of signers across nodes. Different valid quorums may arrive first. This is a process-level interoperability test on one host. It does not measure wide-area networking.

## Stop and resume

```sh
cd "$INSTANCE"
python3 -B tools/mesh.py status
python3 -B tools/mesh.py stop
# On the next run use this same instance directory.
python3 -B tools/mesh.py start
python3 -B tools/mesh.py check
python3 -B tools/mesh.py status
```

The native interval is one second. All nodes keep confirmations and extend the delta pruning grace period for the demo. Storage grows as they advance. Stop the processes when finished. Do not boot, prepare, or initialize a second time on an existing instance.
