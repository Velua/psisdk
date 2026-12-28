#!/usr/bin/env python3
"""Assemble PsiDE from checked-in sources plus this release's prepared inputs.

Use a full installation. The browser SDK locks are regenerated, then the
entire staged tree is checked before any archive can be made from it.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess

from examples import PREFIX, check_cache, restore


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installation", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--tickets-repo", type=Path,
                        help="Restore the pinned Git objects from a local Tickets checkout")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[1]
    kit = args.installation.resolve()
    dest = args.output.resolve()
    dest.mkdir()
    tree = dest / "kit"
    editor = tree / "ide"
    expected = json.loads((repo / "native/ide-hashes.json").read_bytes())
    for key, sha in expected.items():
        if ".." in Path(key).parts or Path(key).is_absolute():
            raise ValueError(key)
        if key.startswith(PREFIX):
            if args.tickets_repo:
                continue
            # Never combine a partial checkout with a different installation.
            base = repo if (repo / "ide" / PREFIX).exists() else kit
        else:
            base = repo if (repo / "ide" / key).is_file() else kit
        source = base / "ide" / key
        test = repo / "native/src/browser_cmd/tests" / key
        if "/" not in key and key.endswith(".mjs") and test.is_file():
            base = repo / "native/src/browser_cmd"
            source = test
        trusted = base / ("tests" if source == test else "ide")
        if (source.is_symlink() or not source.resolve().is_relative_to(trusted)
                or not source.is_file() or digest(source) != sha):
            raise ValueError("Missing or incorrect input " + key)
        output = editor / key
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, output)

    if args.tickets_repo:
        restore(editor, checkout=args.tickets_repo)
    check_cache(editor)

    vectors = tree / "doc/consensus/vectors/stored-code.json"
    vectors.parent.mkdir(parents=True)
    shutil.copyfile(repo / "tools/stored-code.json", vectors)
    shutil.copyfile(repo / "tools/relocation.json", tree / "relocation.json")
    for group in ("cpp", "rust", "optimizer"):
        src = kit / "notices" / group
        if src.is_symlink() or any(p.is_symlink() for p in src.rglob("*")):
            raise ValueError("Unexpected link in " + group)
        shutil.copytree(src, tree / "notices" / group)
    for script in ["lock-sdk.mjs", "lock-self.mjs"]:
        subprocess.run(["node", script], cwd=editor, check=True)
    for folder in ["examples", "templates"]:
        for path in (editor / folder).glob("*/pside.lock"):
            if path.parent == editor / PREFIX:
                continue  # This lock is part of the source commit.
            profile = json.loads(path.read_text())["profile"].removeprefix("pside-")
            shutil.copyfile(editor / "sdk" / (profile + ".lock"), path)
    check_cache(editor)
    subprocess.run(["node", "source-setup.mjs", "--check"], cwd=editor, check=True)
    actual = {p.relative_to(editor).as_posix(): digest(p)
              for p in editor.rglob("*") if p.is_file()}
    if actual != expected:
        names = sorted(k for k in actual.keys() | expected.keys() if actual.get(k) != expected.get(k))
        raise ValueError("Regenerated SDK differs at " + ", ".join(names))
    print(f"Verified {len(expected)} PsiDE inputs and regenerated profile locks")


if __name__ == "__main__":
    main()
