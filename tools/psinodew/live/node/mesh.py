#!/usr/bin/env python3
"""Local five-node Psinet demo. No TCP listeners, remote keys or wallets."""
import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess as sp
import sys
import time
import zipfile

BASE = Path.cwd().resolve()
RUN = BASE / "run"
KIT = BASE / "kit"
PACKAGES = KIT / "share/psibase/packages"
NODE = BASE / "scratch/target/debug/psinode-rs"
HOST = "psinodew.localhost"
SEATS = ["prod", "alpha", "bravo", "charlie", "delta"]
FIRST = SEATS[:4]
SECOND = SEATS[:3] + ["delta"]
os.umask(0o077)


def write(path, obj):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(obj, sort_keys=True) + "\n")
    temp.replace(path)


def env(name):
    root = RUN / name
    return {"PATH": os.environ["PATH"], "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"), "PSINODE_RS_PREFIX": str(KIT),
            "PSINODE_RS_STATE_DELTA_SLOWEST_RATE": "1"}


def cli(name, cmd, *options, data=None, tx=False, network=True):
    if name not in SEATS:
        raise ValueError("Unknown local node")
    argv = [KIT / "psibase", cmd]
    if network:
        argv.extend(["-a", f"http://{HOST}/", "--proxy", "unix:" + str(RUN/name/"sock")])
    argv.extend(options)
    if tx:
        argv.extend(["--trace", "reply"])
    result = sp.run(argv, input=json.dumps(data).encode() if data else b"",
                    env=env(name), capture_output=True, timeout=250)
    if result.returncode:
        if network:
            (RUN/"last-error.txt").write_bytes(result.stderr + result.stdout)
        raise RuntimeError(f"psibase {cmd} on {name} failed; see private logs")
    if tx:
        reply = json.loads(result.stdout)
        if reply.get("outcome") != "ok" or reply.get("level") != "final":
            raise RuntimeError("Expected a finalized transaction")
        receipt = {k: reply[k] for k in ("id", "block", "outcome", "level")}
        where = RUN/"receipts"/f'{reply["id"]}.json'
        write(where, receipt)
        print(f'{name} {cmd} #{reply["block"]["number"]} {reply["id"]}', flush=True)
        return receipt
    return result.stdout


def init():
    index = (PACKAGES/"index.json").read_bytes()
    if hashlib.sha256(index).hexdigest() != "7901ea41fe78bae412f09e7872f337bc972c3be9c7264a60cded076a9995bdc6":
        raise ValueError("Unexpected Psinet development inventory")
    for p in json.loads(index):
        f = PACKAGES/p["file"]
        if f.is_symlink() or hashlib.sha256(f.read_bytes()).hexdigest() != p["sha256"] or p["name"]=="AuthAny":
            raise ValueError("Wrong package")
    RUN.mkdir(mode=0o700)
    for folder in ("receipts", "proof"):
        (RUN/folder).mkdir()
    (RUN/"proof/checker.wasm").write_bytes(zipfile.ZipFile(PACKAGES/"VerifyK1.psi").read("service/verify-k1.wasm"))
    for name in SEATS:
        d = RUN/name
        if len(os.fsencode(d/"sock")) >= 104:
            raise ValueError("Use a shorter directory")
        for folder in ("", "home", "tmp", "chain"):
            (d/folder).mkdir()
        for role in ("account", "block"):
            path = d/f"{role}.key"
            cli(name, "key", "generate", "--type", "k1", "-o", path, network=False)
            pem = cli(name, "key", "show", path, network=False)
            if not pem.startswith(b"-----BEGIN PUBLIC KEY-----"):
                raise ValueError("Expected public key")
            (d/f"{role}.pub").write_bytes(pem)
            if name == "prod" and role == "block":
                (RUN/"proof/producer.spki").write_bytes(base64.b64decode(b"".join(pem.splitlines()[1:-1]), validate=True))
        (d/"first-start").touch()
        (d/"chain/config").write_bytes(b"key = " + (d/"block.key").read_bytes() + b"\n")


def get(name, suffix):
    if name not in SEATS:
        raise ValueError("Unknown local node")
    return sp.run(["curl", "-q", "-fsS", "--noproxy", "*", "--max-time", "30", "--unix-socket", RUN/name/"sock",
                   f"http://x-admin.{HOST}/native/admin/rs/{suffix}"],
                  capture_output=True, check=True).stdout


def status(name):
    return json.loads(get(name, "status"))


def snapshot():
    for name in SEATS:
        try:
            s = status(name)
            print(name, s["head"]["blockNum"], s["irreversible"]["blockNum"], s["algorithm"], s["producers"],
                  "peers", s["peers"], s["readyPeers"], s.get("lastPeerError"), s.get("blockStartFailure"))
        except sp.CalledProcessError:
            print(name, "stopped")


def start(name):
    d = RUN/name
    if name not in SEATS:
        raise ValueError("Unknown local node")
    if (d/"sock").exists() or (d/"pid").exists():
        raise RuntimeError("Use a new or cleanly stopped instance")
    # Native peer dials over Unix use x-peers.psibase.localhost.
    args = [NODE, d/"chain", "--listen", d/"sock", "--host", HOST, "--host", "psibase.localhost", "--producer", name, "--p2p",
            "--confirm-retention", "0", "--service-threads", "2", "--query-threads", "1", "--insecure-test-mode"]
    # One-use only for a brand new, isolated signer. A restart must
    # honor psinode's wait even if its consensus record has been lost.
    if (d/"first-start").exists() and not (d/"chain/state").exists():
        (d/"first-start").unlink()
        args += ["--skip-consensus-record-wait"]
    for peer in SEATS[:SEATS.index(name)]:
        args.extend(["--peer", RUN/peer/"sock"])
    with (d/"log").open("ab") as log:
        p = sp.Popen(args, env=env(name), cwd=BASE, stdin=sp.DEVNULL, stdout=log,
                     stderr=log, start_new_session=True)
    (d/"pid").write_text(str(p.pid))
    for i in range(120):
        if p.poll() is not None:
            raise RuntimeError(f"{name} exited")
        if (d/"sock").is_socket():
            try:
                status(name)
                print(f"{name} ready on {d}/sock", flush=True)
                return
            except sp.CalledProcessError:
                pass
        time.sleep(.5)
    raise TimeoutError(name)


def stop(name):
    if name not in SEATS:
        raise ValueError("Unknown local node")
    d = RUN/name
    if not (d/"pid").is_file():
        return
    pid = int((d/"pid").read_text())
    executable = sp.check_output(["ps", "-ww", "-p", str(pid), "-o", "comm="], text=True).strip()
    if pid < 2 or (executable != str(NODE) and Path(f"/proc/{pid}/exe").resolve() != NODE):
        raise RuntimeError("Refusing to stop other process")
    os.kill(pid, signal.SIGTERM)
    for i in range(180):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            if (d/"sock").is_socket():
                (d/"sock").unlink()
            (d/"pid").unlink()
            return
        time.sleep(.5)
    raise TimeoutError(name)


def boot():
    if status("prod")["head"]["blockNum"] != 1:
        raise RuntimeError("Already booted")
    cli("prod", "boot", "--producer", "prod", "--block-key", RUN/"prod/block.pub",
        "--account-key", RUN/"prod/account.pub", "--package-source", PACKAGES,
        "-z", "11", "ProdDefault", "VerifyK1")
    snapshot()


def check():
    proof = RUN/"proof"
    for n in range(2, 7):
        for route, ext in [("signed-block","pssz"), ("signed-header","signed-header")]:
            (proof/f"{n:08}.{ext}").write_bytes(get("prod", f"state-delta/{n}/{route}"))
    (proof/"range.pssz").write_bytes(get("prod", "state-delta/2/signed-headers/5"))
    trust = json.loads(sp.check_output([NODE.parent/"psinodew-check"], cwd=proof))
    if (proof/"trust.json").exists():
        if trust != json.loads((proof/"trust.json").read_text()):
            raise ValueError("Chain anchor changed")
    write(proof/"trust.json", trust)
    pin = {k:trust[k] for k in ("chainId", "policy")}
    write(proof/"pin.json", pin)
    print(json.dumps(pin))


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    if command == "start":
        for name in args or SEATS: start(name)
    elif command == "stop":
        for name in args or reversed(SEATS): stop(name)
    else:
        {"init":init,"check":check,"boot":boot,"status":snapshot}[command]()
