"""Deploy and exercise a signed test service on the disposable CFT node."""
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path.cwd()
RUN = ROOT / "run"


def tx(cmd, *args, actions=None):
    argv = [ROOT / "kit/psibase", cmd, "-a", "http://psinodew.localhost/",
            "--proxy", "unix:" + str(RUN / "sock"), "-s", RUN / "account.key",
            "--trace", "reply", *args]
    env = {"PATH": os.environ["PATH"], "HOME": str(RUN / "home"), "TMPDIR": str(RUN / "tmp")}
    reply = json.loads(subprocess.check_output(
        argv, input=json.dumps(actions).encode() if actions else b"", env=env, timeout=60))
    if reply["outcome"] != "ok" or reply["level"] != "final":
        raise RuntimeError(f"Expected a finalized {cmd} receipt")
    record = {k: reply[k] for k in ("id", "block", "outcome", "level")}
    with (RUN / "receipts.jsonl").open("a") as log:
        print(json.dumps(record), file=log)
    print(cmd, record["block"]["number"], record["id"])
    return record["block"]["number"]


def fill(batch):
    return tx("push", actions=[dict(sender="streamtest", service="streamtest",
                                    method="fill", data={"batch": batch})])


def wait_for(route, condition):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        if condition(json.loads(subprocess.check_output(["bash", "tools/get.sh", route]))):
            return
        time.sleep(0.4)
    raise TimeoutError(route)


if __name__ == "__main__":
    if not (RUN / "booted").exists() or (RUN / "receipts.jsonl").exists():
        raise SystemExit("Expected a fresh disposable boot")
    tx("deploy", "--create", "--key-of", "prod", "--key", RUN / "account.pub",
       "streamtest", RUN / "fill.wasm", RUN / "fill.json")
    # Keep the 39 MiB in one merge interval even on a slower boot.
    wait_for("status", lambda r: r["head"]["blockNum"] % 64 <= 27)
    for i in range(1, 14):
        last = fill(i)
    wait_for("delta-set-attested", lambda r: r["attested"] and r["attested"]["through"] >= last)
    fill(14)  # Signed state change in the ordinary, unmerged tail
