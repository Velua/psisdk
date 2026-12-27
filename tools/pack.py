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
        if path not in ("ide/bin/clpsi", "ide/bin/vault.wasm"):
            raise ValueError("Unexpected host artifact")
        return "linux-x86_64"
    if (path.startswith(("ide/sdk/cargo/", "ide/sdk/rust/"))
            and path != "ide/sdk/cargo/psidk.json"):
        return "rust"
    if (path.startswith("ide/sdk/cpp/")
            and path not in ("ide/sdk/cpp/fs.mjs", "ide/sdk/cpp/wasi.mjs")):
        return "cpp"
    return "common"


def package(source, dest, family, only):
    subprocess.run(["node", "source-setup.mjs", "--check", "--with-clpsi"],
                   cwd=source / "ide", check=True)
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for key in ("ide", "doc", "notices"):
            src = repo if key == "notices" else source
            if any(p.is_symlink() for p in (src / key).rglob("*")):
                raise ValueError("No symlinks in SDK input")
            shutil.copytree(src / key, root / key)
        for file in ("LICENSE", "psidk", "NOTICE.md"):
            source_dir = repo / "tools" / "rc1" if file == "psidk" else repo
            shutil.copyfile(source_dir / file, root / file)
        (root / "psidk").chmod(0o755)
        shutil.copyfile(source / "relocation.json", root / "relocation.json")
        for key in ("cpp", "rust", "optimizer"):
            dst = root / "notices" / key
            if family:
                start = family / "licenses" / key if key == "optimizer" else family / "build" / key / "licenses"
            else:
                start = source / "notices" / key
            shutil.copytree(start, dst)
        groups = {"common": [], "cpp": [], "rust": [], "linux-x86_64": []}
        for f in root.rglob("*"):
            if not f.is_file():
                continue
            if f.name in (".DS_Store", ".env", ".netrc") or ".git" in f.parts:
                raise ValueError("Unintended input " + f.name)
            key = f.relative_to(root).as_posix()
            groups[group(key)].append(key)
        for key, files in groups.items():
            if only and key not in only:
                continue
            name = ("clpsi-" if key.startswith("linux") else "psisdk-") + key + ".tar.xz"
            rec = archive(root, files, dest / name)
            write_json(dest / (key + ".json"), rec)
            print(key, json.dumps(rec), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("input", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--toolchain", type=Path, help="checkout of the matching wasm-toolchain for notices")
    p.add_argument("--only", choices=["common", "cpp", "rust", "linux-x86_64"], action="append")
    a = p.parse_args()
    package(a.input, a.out, a.toolchain, a.only)
