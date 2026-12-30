#!/usr/bin/env python3
"""Save native checkpoints and signed headers for an offline client oracle."""
import base64
import concurrent.futures
import hashlib
import json
from pathlib import Path
import struct
import subprocess as sp
import sys
import time
from mesh import RUN, NODE, SEATS, status, get, write


def checksum(name):
    roots = json.loads(get(name, "state-checksum"))
    height = int(roots["blockId"][:8],16)
    return name, {"height":height, "id":roots["blockId"].lower(),
                  "serviceRoot":roots["serviceRoot"].lower(), "nativeRoot":roots["nativeRoot"].lower()}


def measure(label):
    if not label.isalnum():
        raise ValueError("Use an alphanumeric run label")
    path=RUN/"proof"/label
    path.mkdir()
    for name in SEATS:
        public=(RUN/name/"block.pub").read_bytes().splitlines()
        (RUN/"proof"/(name+".spki")).write_bytes(base64.b64decode(b"".join(public[1:-1]),validate=True))
    for i in range(20):
        with concurrent.futures.ThreadPoolExecutor(len(SEATS)) as pool:
            roots=dict(pool.map(checksum,SEATS))
        if len({v["height"] for v in roots.values()})==1:
            if len({tuple(v.values()) for v in roots.values()})!=1:
                raise RuntimeError("Mismatched oracle checksums")
            break
        time.sleep(.3)
    else:
        raise RuntimeError("Could not get one height from all nodes")
    write(path/"roots.json", roots)
    tip=roots["prod"]
    for _ in range(120):
        states={n: status(n) for n in SEATS}
        if min(v["irreversible"]["blockNum"] for v in states.values())>=tip["height"]:
            break
        time.sleep(.25)
    else:
        raise TimeoutError("Observed state has yet to finalize")
    write(path/"status.json",states)
    raw=bytearray()
    for n in range(2,tip["height"]+1,128):
        count=min(tip["height"]-n+1,128)
        raw.extend(get("prod", f"state-delta/{n}/signed-headers/{count}"))
    (path/"headers.pssz").write_bytes(raw)
    result=sp.check_output([NODE.parent/"mesh-headers"], input=raw)
    (path/"headers.jsonl").write_bytes(result)
    entries=[json.loads(line) for line in result.splitlines()]
    if entries[-1]["id"] != tip["id"]:
        raise ValueError("Inspector and installed header ID differ")
    length=0
    for header in entries:
        size,=struct.unpack_from("<I",raw,length)
        length+=4
        if "set" in header or "proof" in header and header["proof"]["next"]:
            (path/f'{header["height"]}.signed-header').write_bytes(raw[length:length+size])
        length+=size
    if length!=len(raw):
        raise ValueError("Bad header batch")
    result={"tip":tip,"records":len(entries),"bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest(),
            "proofs":sum(1 for e in entries if "proof" in e),
            "joint":sum(1 for e in entries if e.get("proof",{}).get("next")),
            "changed":[e["height"] for e in entries if "set" in e]}
    write(path/"summary.json",result)
    print(json.dumps(result))


if __name__=="__main__":
    measure(sys.argv[1])
