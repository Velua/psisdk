#!/usr/bin/env python3
"""Reconstruct SDK tree from a pinned public Psibase checkout + prepared binary inputs.

Requires all three SDK data packs. This regenerates the SDK locks and
verifies the prepared inputs. Source compiler and terminal builds are separate.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installation", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--checkout", type=Path, help="optional existing Git checkout of psibase")
    args = parser.parse_args()
    dest = args.output.resolve()
    dest.mkdir()
    kit = args.installation.resolve()
    ref = "aa4856120b383fa9ed389eef5193d2b5895290dd"
    git = args.checkout or dest / "source.git"
    if not args.checkout:
        subprocess.run(["git", "init", "--bare", "-q", git], check=True)
        subprocess.run(["git", "-C", git, "fetch", "--no-tags", "--depth=1",
                        "https://github.com/gofractally/psibase.git", ref], check=True)
    def read_source(key):
        return subprocess.check_output(["git", "-C", git, "show", ref + ":" + key])
    main_path = "packages/user/PsiDE/ide/"
    tree = dest / "kit"
    editor = tree / "ide"
    editor.mkdir(parents=True)
    names = subprocess.check_output(["git", "-C", git, "ls-tree", "-r", "--name-only",
                                     ref, "--", main_path]).decode().splitlines()
    # Use a single archive, with no working-tree or local-filter substitutions.
    import io
    import tarfile
    data = subprocess.check_output(["git", "-C", git, "archive", ref, main_path])
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        for key in names:
            file = editor / key.removeprefix(main_path)
            if not tar.getmember(key).isfile():
                raise ValueError(key)
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(tar.extractfile(key).read())
            if tar.getmember(key).mode & 0o111:
                file.chmod(0o755)
    vectors = Path("doc/consensus/vectors/stored-code.json")
    (tree / vectors).parent.mkdir(parents=True)
    (tree / vectors).write_bytes(read_source(vectors.as_posix()))
    # The bootstrap manifest describes optional host programs too. Preserve the
    # pinned manifest verbatim without requiring those files to be installed.
    # The old --print-manifest always tries to open both programs.
    manifest = kit / "ide/source-setup.json"
    repo = Path(__file__).resolve().parents[1]
    hashes = json.loads((repo / "native/ide-hashes.json").read_text())
    if digest(manifest) != hashes["source-setup.json"]:
        raise ValueError("Unexpected bootstrap manifest")
    pins = json.loads(manifest.read_text())["files"]
    native = json.loads((repo / "inputs.json").read_text())["native"]
    inputs = 0
    for key, record in pins.items():
        if ".." in Path(key).parts or Path(key).is_absolute():
            raise ValueError(key)
        if key.startswith("bin/"):
            if native.get(key.removeprefix("bin/")) != record["sha256"]:
                raise ValueError("Unknown bootstrap metadata " + key)
            continue
        src = kit / "ide" / key
        if src.stat().st_size != record["bytes"] or digest(src) != record["sha256"]:
            raise ValueError("Incorrect prepared input " + key)
        target = editor / key
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)
        inputs += 1
    # The known bootstrap release also relocated debug path prefixes in
    # reference modules. Map the corresponding reference hashes explicitly.
    records = json.loads((kit / "relocation.json").read_text())["changedInputs"]
    ticket = editor / "test/native-ticket-reference/tickets.lock"
    content = ticket.read_text()
    for rec in records:
        content = content.replace(rec["before"], rec["after"])
    ticket.write_text(content)
    from reference import reference
    test, data = reference(editor)
    test.write_bytes(data)
    shutil.copyfile(kit / "relocation.json", tree / "relocation.json")
    shutil.copytree(kit / "notices", tree / "notices")
    for script in ["lock-sdk.mjs", "lock-self.mjs"]:
        subprocess.run(["node", script], cwd=editor, check=True)
    for folder in ["examples", "templates"]:
        for path in (editor / folder).glob("*/pside.lock"):
            profile = json.loads(path.read_text())["profile"].removeprefix("pside-")
            shutil.copyfile(editor / "sdk" / (profile + ".lock"), path)
    shutil.copyfile(manifest, editor / "source-setup.json")
    subprocess.run(["node", "source-setup.mjs", "--check"], cwd=editor, check=True)
    for root in [editor, tree / "doc"]:
        files = {f.relative_to(tree) for f in root.rglob("*") if f.is_file()}
        expected = {f.relative_to(kit) for f in (kit / root.name).rglob("*") if f.is_file()}
        expected -= {Path("ide/bin") / name for name in native}
        if files != expected:
            raise ValueError("Unexpected file inventory " + str(sorted(files ^ expected)[:5]))
        for f in sorted(files):
            if digest(tree / f) != digest(kit / f):
                raise ValueError("Changed output " + str(f))
    print(f"Matched {len(names)} tracked PsiDE files after lock generation, "
          f"{inputs} prepared inputs and the consensus fixture.")


if __name__ == "__main__":
    main()
