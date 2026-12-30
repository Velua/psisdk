# Signed large-set fixture

Run from the PsiSDK checkout on a machine with the offline node build inputs described in `tools/psinodew/live/node/README.md` and WABT's `wat2wasm`. Use a new short absolute path on the local disk. The pinned Psinet development package index contains 81 packages. The signed node boots 60 network packages including their UI, using the original package bytes on Psibase 7bcb9f23. The host adds the harness's read-only signed-header routes.

```sh
tools=$(cd tools/psinodew && pwd -P)
instance=$(mktemp -d)/large
bash "$REPRODUCER/run.sh" "$tools" "$PSIBASE" "$PSINET_PACKAGES" "$instance"
(cd "$instance/capture" && shasum -a 256 -c SHA256SUMS)
```

Set `REPRODUCER` to this directory. The runner creates the instance, checks the genesis claim against a newly generated public key and the pinned checker, and leaves one signed CFT producer running on `$instance/run/sock`. Use `psinodew.localhost` with the live harness and copy the two public pins from `$instance/capture/pin.json`. Keep the socket and private instance directory off any web server. Shut down after testing with `(cd "$instance" && bash tools/stop.sh)`.

The only scheduling change is the stock test setting `PSINODE_RS_STATE_DELTA_MERGE=64,1,100000000`, for checkpoints every 64 blocks instead of 512. The ordinary private node fixture retains confirmations and sets the slowest supported download rate to 1 bit/s so old checkpoints remain available. The test service writes four distinct 768 KiB rows per signed call. Thirteen calls add 39 MiB before attestation. A fourteenth adds 3 MiB in the unmerged tail. Values have repeated bytes to simplify inspection. This measures uncompressed wire framing and local memory use, not compressed media throughput.

`capture/` contains the native attestation, streamed frames, legacy bundle for comparison, file sizes, receipts of both native checksums, and length-prefixed block deltas and signed headers. The first tail starts after the attested set. The second under `more/` starts after the first native height. Each header range includes the signed successor, so adjacent ranges overlap by one header. Fresh keys and timestamps change IDs, roots, and heights across runs. The fixture checks for a merged file larger than 32 MiB and captures actual producer results without editing chain records.
