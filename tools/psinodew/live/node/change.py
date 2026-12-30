#!/usr/bin/env python3
"""Use real signed account actions to prepare and change the producer set."""
import base64
import json
import subprocess
import sys
import time
from mesh import RUN, HOST, BASE, SEATS, FIRST, SECOND, cli, status, write


def ready(minimum=0, seats=None, wait=180):
    for _ in range(wait*2):
        entries = {k:status(k) for k in SEATS}
        hi = max(s["irreversible"]["blockNum"] for s in entries.values())
        lo = min(s["irreversible"]["blockNum"] for s in entries.values())
        if (lo>=minimum and hi-lo<=2 and all(
            s["readyPeers"] >= len(SEATS)-1 and (not seats or (
                s["algorithm"].lower()=="bft" and all(n in s["producers"] for n in seats) and
                all(n not in s["producers"] for n in SEATS if n not in seats)))
            for s in entries.values())):
            return entries
        time.sleep(.5)
    raise TimeoutError(f"Mesh has not agreed on the requested set (low {lo}, high {hi})")


def once(label, action):
    marker=RUN/"receipts"/(label+".json")
    if marker.exists():
        return json.loads(marker.read_text())
    result=action()
    write(marker,result)
    return result


def push(name, actions):
    return cli("prod", "push", "-s", RUN/name/"account.key", data=actions, tx=True)


def register(name):
    pem=(RUN/name/"block.pub").read_bytes()
    public=base64.b64decode(b"".join(pem.splitlines()[1:-1]), validate=True)
    verifier=json.loads((RUN/"proof/trust.json").read_text())["verifier"]
    claim={"verifier":verifier, "rawData":public.hex()}
    payload=json.dumps({"account":name,"claim":claim})
    response=subprocess.check_output(["curl","-q","-fsS","--noproxy","*","--unix-socket",RUN/name/"sock",
                "--max-time","20","-H","Content-Type: application/json","--data-binary","@-",
                f"http://x-admin.{HOST}/native/admin/keys/prove"],input=payload.encode())
    response=json.loads(response)
    if response["account"]!=name or len(bytes.fromhex(response["proof"]))!=64:
        raise ValueError("Missing proof of candidate key")
    return push(name,[{"sender":name,"service":"producers","method":"regCandidate",
            "data":{"endpoint":"","claim":claim,"proof":response["proof"]}}])


def prepare():
    ready(minimum=25)
    for name in SEATS[1:]:
        once("create-"+name,lambda:cli("prod","create","--key-of","prod","-s",RUN/"prod/account.key",
                                      "--key",RUN/name/"account.pub",name,tx=True))
    for name in SEATS[1:]:
        once("register-"+name,lambda:register(name))


def decide(label, seats, voters):
    proposal={"Set":{"bft":True, "producers":seats}}
    for voter in voters:
        action = {"sender":voter, "service":"producers", "method":"propose", "data":{"change":proposal}}
        receipt=once(label+"-"+voter, lambda:push(voter,[action]))
    accepted=receipt["block"]["number"]
    network=ready(minimum=accepted+4,seats=seats)
    floor=min(s["irreversible"]["blockNum"] for s in network.values())
    result={"proposalBlock":accepted,"proposalId":receipt["block"]["id"].lower(),
            "height":floor,"producers":seats}
    write(RUN/"proof"/(label+"-network.json"),network)
    write(RUN/"proof"/(label+".json"),result)
    print(json.dumps(result),flush=True)
    return result


def replace():
    ready(seats=FIRST)
    return decide("replace",SECOND,FIRST[:3])


def offline(gate):
    folder=BASE/gate
    if not folder.is_dir() or folder.resolve().parent!=BASE or not gate.startswith("gate-"):
        raise ValueError("Expected a local gate-N folder")
    if (folder/"go").exists() or (folder/"failed").exists():
        raise ValueError("Stale gate result")
    for _ in range(2400):
        if (folder/"offline-ready").is_file():
            break
        time.sleep(.25)
    try:
        checkpoint=json.loads((folder/"offline-ready").read_text())
        if not 2<=checkpoint["finalized"]<=status("prod")["head"]["blockNum"]:
            raise ValueError("Bad offline checkpoint")
        expected = json.loads((RUN/"proof/pin.json").read_text())
        if (checkpoint["chain"] != expected["chainId"] or checkpoint["consensus"] != "bft"
                or sorted(checkpoint["producers"]) != sorted(FIRST)):
            raise ValueError("Different chain or committee")
        result=replace()
        if result["proposalBlock"]<=checkpoint["height"]:
            raise ValueError("Checkpoint did not precede replacement")
        write(folder/"go", result)
    except Exception as exc:
        write(folder/"failed",{"error":type(exc).__name__})
        raise


if __name__=="__main__":
    step,*args=sys.argv[1:]
    if step=="prepare":prepare()
    elif step=="activate":decide("bft",FIRST,["prod"])
    elif step=="replace":replace()
    elif step=="offline":offline(*args)
    else: raise SystemExit("Use prepare, activate, replace, or offline gate-N")
