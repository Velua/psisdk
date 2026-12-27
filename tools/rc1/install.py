#!/usr/bin/env python3
"""Install selected GitHub Release packs into a new directory. Python 3.10+."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.parse
import urllib.request

PROJECT = "psisdk"


def allow(url):
    u = urllib.parse.urlsplit(url)
    if u.scheme != "https" or u.netloc not in (
        "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"
    ):
        raise ValueError("Unexpected release host")
    return url


class Redirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return super().redirect_request(req, fp, code, msg, headers, allow(newurl))


def acquire(record, tag, scratch, local):
    name = record["name"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]+\.tar\.xz", name):
        raise ValueError("Invalid archive name")
    target = scratch / name
    h = hashlib.sha256()
    total = 0
    url = f"https://github.com/gofractally/{PROJECT}/releases/download/{tag}/{name}"
    source = (local / name).open("rb") if local else urllib.request.build_opener(Redirects()).open(allow(url), timeout=120)
    with source, target.open("xb") as f:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            total += len(block)
            if total > record["bytes"]:
                raise ValueError("Oversized download " + name)
            h.update(block)
            f.write(block)
    if total != record["bytes"] or h.hexdigest() != record["sha256"]:
        raise ValueError("Release checksum mismatch " + name)
    return target


def extract(archive, record, tree):
    total = count = 0
    with tarfile.open(archive, "r:xz") as src:
        for m in src:
            parts = m.name.split("/")
            if (m.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or m.issparse()
                    or m.size < 0 or len(m.name) > 1024
                    or any(p in ("", ".", "..") or "\\" in p or ":" in p for p in parts)):
                raise ValueError("Unsafe archive entry " + m.name)
            count += 1
            total += m.size
            if count > record["files"] or total > record["expanded"]:
                raise ValueError("Expansion exceeds inventory")
            dest = tree.joinpath(*parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            with src.extractfile(m) as raw, dest.open("xb") as f:
                shutil.copyfileobj(raw, f)
            dest.chmod(0o755 if m.mode & 0o111 else 0o644)
    if count != record["files"] or total != record["expanded"]:
        raise ValueError("Incomplete archive")


def install(args, keys, release):
    dest = args.dest.absolute()
    if os.path.lexists(dest):
        raise FileExistsError(f"Choose a new destination. {dest} already exists.")
    tag = release["tag"]
    if (release["repository"] != f"gofractally/{PROJECT}" or release["format"] != 1
            or not re.fullmatch(r"v[0-9][0-9a-zA-Z._-]+", tag)):
        raise ValueError("Incorrect release manifest")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        scratch = Path(tmp)
        tree = scratch / "new"
        tree.mkdir()
        for key in keys:
            record = release["packs"][key]
            print("Checking", record["name"], record["sha256"], flush=True)
            path = acquire(record, tag, scratch, args.offline)
            extract(path, record, tree)
            path.unlink()
        check = ["node", "source-setup.mjs", "--check", "--sdk", args.sdk]
        if args.with_clpsi:
            check.append("--with-clpsi")
        subprocess.run(check, cwd=tree / "ide", check=True)
        if os.path.lexists(dest):
            raise FileExistsError(dest)
        tree.rename(dest)
    print("Installed", tag, "at", dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dest", type=Path, required=True, help="new directory")
    parser.add_argument("--offline", type=Path, help="use archives in this directory instead of GitHub")
    parser.add_argument("--sdk", choices=["rust", "cpp", "both"], default="both")
    parser.add_argument("--with-clpsi", action="store_true", help="include Linux x86-64 native CLI and Vault")
    args = parser.parse_args()
    keys = ["common"] + (["cpp", "rust"] if args.sdk == "both" else [args.sdk])
    if args.with_clpsi:
        if (platform.system(), platform.machine()) != ("Linux", "x86_64"):
            parser.error("Native pack requires x86-64 Linux. Omit --with-clpsi for the portable SDK.")
        keys.append("linux-x86_64")
    release = json.loads((Path(__file__).resolve().parents[2] / "release.json").read_text(encoding="utf-8"))
    install(args, keys, release)


if __name__ == "__main__":
    main()
