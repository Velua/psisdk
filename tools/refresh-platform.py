#!/usr/bin/env python3
"""Refresh both disposable SDK trees from one reviewed prepare-platform.mjs output."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re

# Cargo's smaller graph shares these dependencies with the units profile.
SHARED = {"psibase_client_plugin"}


def emit(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def refresh(folder, platform, units):
    libraries = json.loads((platform / "manifest.json").read_bytes())
    manifest = folder / "sdk/cargo/manifest.json"
    graph = json.loads(manifest.read_bytes())
    for key in ("target", "compilerSha256"):
        if graph[key] != libraries[key]:
            raise ValueError("Mismatched " + key)
    if SHARED != libraries["bindings"].keys():
        raise ValueError("Expected only the platform client runtime")
    names = SHARED
    entries = {f["path"]: f for f in graph["files"]}
    outputs = {f["path"]: f for f in libraries["files"]}
    digests = {}
    for name in sorted(names):
        if not re.fullmatch(r"[a-z][a-z0-9_]*", name):
            raise ValueError("Invalid crate name " + name)
        old, = [f for p, f in entries.items() if re.fullmatch(
            r"/deps/lib" + name + r"(?:-[0-9a-f]{16})?\.rlib", p)]
        binding, = libraries["bindings"][name]
        filename = binding["filename"]
        new = outputs["/deps/" + filename]
        if not re.fullmatch(r"[0-9a-f]{64}", new["sha256"]):
            raise ValueError("Invalid digest for " + name)
        data = (platform / "files" / new["sha256"]).read_bytes()
        digest = sha256(data).hexdigest()
        if (digest != new["sha256"] or len(data) != new["size"] or
                filename != "lib" + name + "-" + digest[:16] + ".rlib"):
            raise ValueError("Unverified compiler input " + name)
        if units:
            prior, = graph["bindings"][name]
            if (prior["filename"] != old["path"].split("/")[-1] or
                    prior["version"] != binding["version"] or prior["features"] != binding["features"]):
                raise ValueError("Review the changed binding for " + name)
            graph["bindings"][name] = [binding]
        (manifest.parent / "files" / digest).write_bytes(data)
        digests[old["sha256"]] = digest
        del entries[old["path"]]
        entries[new["path"]] = new
    graph["files"] = [entries[k] for k in sorted(entries)]
    prefetch = manifest.with_name("prefetch.json")
    if prefetch.exists():
        emit(prefetch, [digests.get(h, h) for h in json.loads(prefetch.read_bytes())])
    emit(manifest, graph)
    for digest in digests.keys() - {entry["sha256"] for entry in graph["files"]}:
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("Invalid old compiler entry")
        (manifest.parent / "files" / digest).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", type=Path)
    parser.add_argument("ide", type=Path, help="Full disposable ide directory")
    parser.add_argument("units", type=Path, help="Full disposable units directory, with aliases materialized")
    args = parser.parse_args()
    refresh(args.ide, args.platform, False)
    refresh(args.units, args.platform, True)
