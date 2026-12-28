"""Maintainer tool for the Tickets source cache. Consumers need neither git nor Python."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = "https://github.com/gofractally/tickets"
PREFIX = "examples/tickets/"


def digest(data):
    return sha256(data).hexdigest()


def fingerprint(hashes):
    # Same sorted path + SHA-256 pairs as files.mjs and native/src/files.rs.
    return digest(json.dumps(sorted(hashes.items()), separators=(",", ":")).encode())


def git(repo, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", repo, *args])


def snapshot(repo, commit):
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("Provide a full commit ID, never a branch or tag")
    if git(repo, "rev-parse", "--verify", commit + "^{commit}").decode().strip() != commit:
        raise ValueError("Expected a commit")
    # Read blobs directly, independent of local edits, ignored files, filters and line endings.
    listing = git(repo, "ls-tree", "-rlz", commit)
    paths = {}
    size = 0
    for item in listing.rstrip(b"\0").split(b"\0"):
        header, name = item.split(b"\t", 1)
        mode, kind, oid, length = header.split()
        path = name.decode("ascii")
        if (mode != b"100644" or kind != b"blob" or len(path) > 512
                or any(not re.fullmatch(r"[A-Za-z0-9_][-A-Za-z0-9_.]*", part)
                       or part in {"node_modules", "target", "__proto__"} for part in path.split("/"))):
            raise ValueError("Unsupported example entry " + path)
        paths[path] = oid.decode("ascii")
        size += int(length)
    if not paths or len(paths) > 4096 or size > 64 << 20 or len(set(k.lower() for k in paths)) != len(paths):
        raise ValueError("Invalid example inventory")
    files = {name: git(repo, "cat-file", "blob", paths[name]) for name in sorted(paths)}
    hashes = {name: digest(data) for name, data in files.items()}
    source = dict(repository=REPOSITORY, commit=commit, fingerprint=fingerprint(hashes))
    return files, hashes, source


def read_source(checkout, commit):
    if checkout:
        return snapshot(checkout, commit)
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("Expected full commit ID")
    with tempfile.TemporaryDirectory() as tmp:
        git(tmp, "init", "-q")
        git(tmp, "fetch", "--quiet", "--no-tags", "--depth=1", REPOSITORY + ".git", commit)
        return snapshot(tmp, commit)


def entry(catalog):
    item, = [i for i in catalog if i["folder"] == "tickets"]
    return item


def check_cache(editor):
    """Check the complete source before making the common pack, including any extra files."""
    item = entry(json.loads((editor / "examples/index.json").read_bytes()))
    folder = editor / PREFIX
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Missing Tickets cache. Run python3 tools/examples.py")
    hashes = {}
    for f in folder.rglob("*"):
        if f.is_symlink() or not (f.is_dir() or f.is_file()):
            raise ValueError("Unsupported cache entry " + str(f))
        if f.is_file():
            hashes[f.relative_to(folder).as_posix()] = digest(f.read_bytes())
    pin = item["source"]
    if (pin["repository"] != REPOSITORY or not re.fullmatch("[0-9a-f]{40}", pin["commit"])
            or sorted(hashes) != item["files"] or fingerprint(hashes) != pin["fingerprint"]):
        raise ValueError("Tickets cache does not match its pinned source")
    if (folder / "pside.lock").read_bytes() != (editor / "sdk/cargo.lock").read_bytes():
        raise ValueError("Tickets requires a different SDK. Update the lock in gofractally/tickets first.")


def restore(editor, checkout=None, update=None):
    index = editor / "examples/index.json"
    catalog = json.loads(index.read_bytes())
    item = entry(catalog)
    folder = editor / PREFIX
    if folder.exists() or folder.is_symlink():
        check_cache(editor)
        if not update:
            return
        raise ValueError("Move the generated Tickets cache aside before changing its pin")
    files, hashes, pin = read_source(checkout, update or item["source"]["commit"])
    if files["pside.lock"] != (editor / "sdk/cargo.lock").read_bytes():
        raise ValueError("Different SDK. Update pside.lock in gofractally/tickets first.")
    if not update and (item["source"] != pin or item["files"] != list(files)):
        raise ValueError("Unexpected Tickets source")
    with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
        stage = Path(tmp) / "source"
        for key, data in files.items():
            p = stage / key
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
        stage.rename(folder)
    if update:
        item.update(source=pin, files=list(files))
        index.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n")
        # Keep the installed SDK allowlist in sync without re-pinning unrelated inputs.
        inventory = ROOT / "native/ide-hashes.json"
        keys = {k: v for k, v in json.loads(inventory.read_bytes()).items() if not k.startswith(PREFIX)}
        keys.update({PREFIX + name: value for name, value in hashes.items()})
        keys["examples/index.json"] = digest(index.read_bytes())
        inventory.write_text(json.dumps(keys, indent=2, sort_keys=True) + "\n")
        script = ROOT / "tools/pack_units.py"
        script.write_text(re.sub(r'(?m)^BASE_SHA = "[0-9a-f]{64}"$',
                                 f'BASE_SHA = "{digest(inventory.read_bytes())}"', script.read_text()))
    check_cache(editor)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, help="Local Tickets repository for a fully offline restore")
    parser.add_argument("--pin", metavar="COMMIT", help="Update the pin and inventory to a reviewed commit")
    args = parser.parse_args()
    restore(ROOT / "ide", args.checkout, args.pin)
    print("Verified", entry(json.loads((ROOT / "ide/examples/index.json").read_bytes()))["source"])
