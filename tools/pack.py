#!/usr/bin/env python3
"""Assemble an SDK distribution from an already prepared tree or full installation."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from archive import archive, write_json

repo = Path(__file__).resolve().parents[1]


def group(path):
    # Keep this filter in sync with source-setup.mjs in the pinned PsiDE.
    if path.startswith("ide/bin/"):
        if path not in ("ide/bin/clpsi", "ide/bin/vault.wasm", "ide/bin/supervisor.wasm"):
            raise ValueError("Unexpected host artifact")
        # Older prepared trees can have a separate terminal installed.
        return None
    if (path.startswith(("ide/sdk/cargo/", "ide/sdk/rust/"))
            and path != "ide/sdk/cargo/psidk.json"):
        return "rust"
    if (path.startswith("ide/sdk/cpp/")
            and path not in ("ide/sdk/cpp/fs.mjs", "ide/sdk/cpp/wasi.mjs")):
        return "cpp"
    return "common"


def check_inputs(source):
    subprocess.run(["node", "source-setup.mjs", "--check"],
                   cwd=source / "ide", check=True)


def check_platform(ide):
    # An unneeded app folder would still be distributed to every developer.
    # Keep this guard independent from the compiler lock validation.
    for name in ("git-clients.lock.json","test-funding.mjs","pass-tools","test-chain.sh",
                 "examples.mjs","profile-cargo.mjs","scratch-test.mjs"):
        if (ide/name).exists():
            raise ValueError("Move application helpers out of SDK: "+name)
    examples=ide/"examples"
    if (examples/"index.json").exists() and json.loads((examples/"index.json").read_bytes()) != []:
        raise ValueError("Application examples belong in their own repositories")
    for path in examples.glob("*"):
        if path.name != "index.json":
            raise ValueError("Application examples belong in their own repositories")
    for path in (ide/"templates").glob("*"):
        if path.name not in ("react","rust","cpp","react.json","rust.json","cpp.json","skills"):
            raise ValueError("Unexpected SDK template "+path.name)
    for name in ("store/deps.json","store/declarations.json","unit-assets","unit-assets.json","cargo/workspace.json","cargo/targets.json",
                 "cargo/cpp-targets.json","test-chain.wasm","debug-service.wasm","tokens.wasm","nft.wasm","supervisor.wasm"):
        if (ide/"sdk"/name).exists():
            raise ValueError("Move application inputs out of SDK: "+name)


def package(source, dest, family, only):
    check_platform(source / "ide")
    check_inputs(source)
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for key in ("ide", "doc", "notices"):
            src = repo if key == "notices" else source
            if any(p.is_symlink() for p in (src / key).rglob("*")):
                raise ValueError("No symlinks in SDK input")
            shutil.copytree(src / key, root / key)
        # Current packs are data only. The native installer supplies itself.
        for file in ("LICENSE", "NOTICE.md"):
            shutil.copyfile(repo / file, root / file)
        shutil.copyfile(source / "relocation.json", root / "relocation.json")
        for key in ("cpp", "rust", "optimizer"):
            dst = root / "notices" / key
            if family:
                start = family / "licenses" / key if key == "optimizer" else family / "build" / key / "licenses"
            else:
                start = source / "notices" / key
            shutil.copytree(start, dst)
        groups = {"common": [], "cpp": [], "rust": []}
        for f in root.rglob("*"):
            if not f.is_file():
                continue
            if f.name in (".DS_Store", ".env", ".netrc") or ".git" in f.parts:
                raise ValueError("Unintended input " + f.name)
            key = f.relative_to(root).as_posix()
            pack = group(key)
            if pack is not None:
                groups[pack].append(key)
        for key, files in groups.items():
            if only and key not in only:
                continue
            name = f"psisdk-{key}.tar.xz"
            rec = archive(root, files, dest / name)
            rec["handle"] = subprocess.check_output(
                ["node", repo / "tools/handles.mjs", dest / name], text=True).strip()
            write_json(dest / (key + ".json"), rec)
            print(key, json.dumps(rec), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("input", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--toolchain", type=Path, help="checkout of the matching wasm-toolchain for notices")
    p.add_argument("--only", choices=["common", "cpp", "rust"], action="append")
    a = p.parse_args()
    package(a.input, a.out, a.toolchain, a.only)
