#!/usr/bin/env python3
"""Migration utility. Extract project data from the last mixed install without running any of its code."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
from pack_units import read

# One-way conversion. Pin the old inventories independently of the new SDK.
PRIOR = {"ide-hashes.json":"ec1e7027296398e53ffd1a64c0c3d143e3300830ecf3f3afd43f8c6f666c066c",
         "units.json":"737c92a67bffa9909f75bf0379b2f8ac4bc2797b308168dc659413ae4e4fdcf4"}


def migrate(root, old, output):
    output.mkdir(parents=True)
    def emit(key,data):
        p=output/key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data if isinstance(data,bytes) else (json.dumps(data,indent=2)+"\n").encode())

    def verified(p,name,sha):
        data=read(p,name)
        if sha256(data).hexdigest()!=sha:
            raise ValueError("Mismatched migration input: "+name)
        return data

    units=json.loads(verified(old,"units.json",PRIOR["units.json"]))
    pins=json.loads(verified(old,"ide-hashes.json",PRIOR["ide-hashes.json"]))
    base=root/"ide"
    unit=root/"profiles"/units['archive']['sha256']/"ide/units"

    def load(path, is_unit=True):
        if not is_unit or path in units["aliases"]:
            name=units["aliases"][path] if is_unit else path
            data=verified(base,name,pins[name])
        else:
            data=verified(unit,path,units['files'][path])
        if is_unit and sha256(data).hexdigest()!=units['files'][path]:
            raise ValueError("Mismatched unit input: "+path)
        return data

    emit("inputs/accounts/cpp-targets.json",load("sdk/cargo/cpp-targets.json"))
    assets=load("sdk/unit-assets.json")
    emit("inputs/bitcoin/unit-assets.json",assets)
    for spec in json.loads(assets).values():
        name=spec['sha256']
        emit("inputs/bitcoin/"+name,load("sdk/unit-assets/"+name))
    for group in ("interfaces","live-interfaces","client-api","accounts"):
        name="sdk/"+group+".json"
        emit("catalog/"+group+".json",load(name,False))
        if name in units["files"]:
            emit("catalog/units/"+group+".json",load(name))
    for is_unit in (False,True):
        cargo="inputs/cargo-unit/" if is_unit else "inputs/cargo/"
        g=json.loads(load("sdk/cargo/manifest.json",is_unit))
        for key in ("targets.json","workspace.json"):
            emit(cargo+key,load("sdk/cargo/"+key,is_unit))
        emit(cargo+"crates.json",{k:g[k] for k in ("crates","packageManifestSha256")})
        for f in g["files"]:
            p=f["path"]
            if p.startswith("/work/kit/"):
                name=p.removeprefix("/work/kit/")
                if name!=Path(name).name: raise ValueError(name)
                emit("inputs/test-chain-kit/"+name,load("sdk/cargo/files/"+f["sha256"],is_unit))
    for path in sorted(pins):
        if path.startswith(("examples/","test/native-ticket-reference/","templates/")):
            emit("starters/"+path,load(path,False))
        if path in ("sdk/test-chain.mjs","sdk/test-chain.wasm","sdk/debug-service.wasm","sdk/live.lock","sdk/nft.wasm","sdk/tokens.wasm","sdk/supervisor.wasm"):
            emit("simulator/"+path,load(path,False))

if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("install",type=Path)
    parser.add_argument("prior_native",type=Path)
    parser.add_argument("output",type=Path)
    args=parser.parse_args()
    migrate(args.install,args.prior_native,args.output)
