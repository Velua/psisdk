#!/usr/bin/env python3
"""Repack the units SDK using verified inputs from this release.

Supply a complete prepared profile, or its extracted ide/units directory
and --base-ide pointing at the matching full installation's ide directory.
Both inputs are checked against the release inventory before packaging.
The common and Rust packs include the dependency notices.
"""
import argparse
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile


REPO = Path(__file__).resolve().parents[1]
CLEAN_SDK = "9867b575fc69f15832564241569bb783c898f356d26cef4faf907df7badafa9e"
CLEAN_INVENTORY = "7eb3f65725d0676a8c246cf5d8a3e781d55cb5132b1b1f33a62ae22d979962e5"
INPUTS = "network/sdk/units-inputs.json"
LOCK = "network/sdk/units.lock"
GRAPH = "sdk/cargo/manifest.json"
COMPILER = "sdk/rust/rustc.wasm"
BLOBS = "sdk/cargo/files/"
# The profile hashes logical inputs, not the forwarders used to resolve
# them. Pin the entire reviewed source closure as well as the lock itself.
INPUTS_SHA = "d3ddedb45c5459c9360b673bb081a4fd5408e3d3cb8aacc3266b42f92541e2aa"
BASE_SHA = "79c72e08b3ea6477dee096bf027d13eabba1ffc1d752e51a412058ba2f2bd6e2"

# Of the logical inputs, network/project.mjs resolves only these from
# network/. All others are read from the top level, even if a module
# with the same name exists in network/.
LOCAL = frozenset("""
    cargo-driver.mjs cargo-schema.mjs cargo.mjs files.mjs
    interface-bindings.mjs pinned.mjs provenance.mjs unit-driver.mjs
    unit-project.mjs unit-web.mjs unit-assets.mjs unit-hosted.mjs unit-interfaces.mjs units.mjs verify.mjs
""".split())
# No recursive include. These are the units entrypoint's ESM dependencies
# and the forwarding modules required by the pinned compiler drivers.
EXTRA = frozenset("""
    build-jobs.mjs cargo-driver.mjs cpp.mjs files.mjs interface-bindings.mjs
    project.mjs rust.mjs rustc-job.mjs network/project.mjs
    network/cargo-opt.mjs network/compiler-cache.mjs network/cpp-service.mjs
    network/cpp.mjs network/engine.mjs network/interface-compat.mjs
    network/interface-project.mjs network/layout.mjs network/macro-host.mjs
    network/native-profile.mjs network/project-libraries.mjs network/rust.mjs
    network/schema-docs.mjs network/schema.mjs network/sdk/input.mjs
    network/sdk/pql/pql-prepare.js network/sdk/pql/pssz.js
    network/sdk/rust/fs.mjs network/sdk/rust/libs.mjs network/sdk/rust/wasi.mjs
""".split())
DIGEST = re.compile("[0-9a-f]{64}")
CREDENTIAL = re.compile(
    rb"-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[a-zA-Z0-9]{32,}|github_pat_[A-Za-z0-9_]{50,}"
)
PREFIX = re.compile(rb"/Users/[a-zA-Z0-9_.-]+/")
# Only match the pinned development kit's source roots. Preserve the
# remainder of each path for compiler diagnostics, and preserve byte
# offsets even for Rust metadata containing directory names on their own.
LOCAL_ROOT = re.compile(
    rb"/src/_+/(?:Documents/Codex/\d{4}-\d{2}-\d{2}/[a-z]+/work[\w-]*"
    rb"|psiserve-rust-wasi)|/(?:private/)?tmp/wasi-runtimes-[\w-]+"
    rb"|/home/[a-zA-Z0-9_.-]+/rust(?=/zlib-rs/)"
)
RESIDUE = (b"/Users/", b"Documents/Codex/", b"psiserve-rust-wasi", b"wasi-runtimes-")


def relocate(data):
    # A public pack must already have portable diagnostic paths.
    data = PREFIX.sub(lambda m: b"/src/" + b"_" * (len(m[0]) - 6) + b"/", data)
    data = LOCAL_ROOT.sub(lambda m: b"/sdk/" + b"_" * (len(m[0]) - 5), data)
    require(not any(token in data for token in RESIDUE), "Unmapped build directory")
    return data


def digest(data):
    return sha256(data).hexdigest()


def canonical(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


def pretty(obj, *, sort=False):
    return (json.dumps(obj, indent=2, sort_keys=sort) + "\n").encode()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(root, name):
    path = root
    for part in name.split("/"):
        require(part and not part.startswith(".") and "\\" not in part, "Bad SDK path")
        path = path / part
        require(not path.is_symlink(), "Unexpected symlink in " + name)
    require(path.is_file(), "Expected regular file " + name)
    return path.read_bytes()


def location(key):
    return "network/" + key if key in LOCAL else key


def fingerprint(names, hashes):
    # network/files.mjs hashes an array of sorted logical names and hashes.
    return digest(canonical([[p, hashes[location(p)]] for p in sorted(names)]))


def validate(load):
    listing = load(INPUTS)
    require(digest(listing) == INPUTS_SHA, "Unknown units input list")
    names = json.loads(listing)
    paths = {location(p) for p in names} | EXTRA | {INPUTS, LOCK, COMPILER}
    files = {path: digest(load(path)) for path in sorted(paths)}
    lock = json.loads(load(LOCK))
    profile = lock["sdk"]
    require(profile == CLEAN_SDK, "Unknown profile")
    require(lock == dict(format=2, profile="pside-units", handle=lock["handle"], sdk=profile)
            and re.fullmatch("b[a-z2-7]{58}", lock["handle"])
            and fingerprint(names, files) == profile, "Wrong units SDK")
    graph = json.loads(load(GRAPH))
    require(graph["compilerSha256"] == files[COMPILER], "Wrong Rust compiler")
    for entry in graph["files"]:
        key = entry["sha256"]
        require(DIGEST.fullmatch(key), "Invalid dependency digest")
        path = BLOBS + key
        data = load(path)
        require(len(data) == entry["size"] and digest(data) == key,
                "Incorrect Cargo dependency " + path)
        files[path] = key
    expected = CLEAN_INVENTORY
    require(digest(canonical(files)) == expected, "Unknown units dependency tree")
    return names, files, graph, lock


def generate(source, output, base_ide=None):
    base = (REPO / "native/ide-hashes.json").read_bytes()
    require(digest(base) == BASE_SHA, "Unexpected base SDK inventory")
    base_pins = json.loads(base)

    installed_aliases = json.loads((REPO / "native/units.json").read_bytes())["aliases"]

    def load(key):
        if base_ide and not (source / key).exists() and key in installed_aliases:
            target = installed_aliases[key]
            data = read(base_ide, target)
            require(digest(data) == base_pins[target], "Wrong base SDK input " + key)
            return data
        if base_ide and (REPO / "units" / key).is_file():
            return read(REPO / "units", key)
        return read(source, key)

    names, files, graph, lock = validate(load)
    output.mkdir(mode=0o700, parents=True)

    index = {v: k for k, v in sorted(base_pins.items(), reverse=True)
             if k.startswith("sdk/") or "/" not in k}
    reviewed = json.loads((REPO / "tools/reviewed.json").read_bytes())
    stage = output / "stage/ide/units"
    stage.mkdir(parents=True)
    hashes, aliases, moved = {}, {}, {}

    def put(key, data):
        value = digest(data)
        require(key not in hashes or hashes[key] == value, "Conflicting input " + key)
        hashes[key] = value
        if value in index:
            aliases[key] = key if base_pins.get(key) == value else index[value]
        else:
            dest = stage / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

    for path, expected in sorted(files.items()):
        if path in (GRAPH, LOCK):
            continue
        data = load(path)
        require(digest(data) == expected, "Changed input " + path)
        # Equal length preserves Wasm section and rlib metadata offsets.
        clean = relocate(data)
        require(len(clean) == len(data), "Relocation changed file size")
        if CREDENTIAL.search(data):
            # Only the reviewed RustCrypto PEM documentation is expected.
            key = digest(clean)
            require(path.startswith(BLOBS) and
                    reviewed.get("ide/" + BLOBS + key, {}).get("sha256") == key,
                    "Review sensitive input " + path)
        require(data == clean, "Nonportable input " + path)
        final = data
        if path.startswith(BLOBS):
            moved[expected] = digest(final)
            path = BLOBS + moved[expected]
        put(path, final)

    for entry in graph["files"]:
        entry["sha256"] = moved[entry["sha256"]]
    graph["compilerSha256"] = hashes[COMPILER]
    put(GRAPH, pretty(graph))
    lock["sdk"] = fingerprint(names, hashes)
    put(LOCK, pretty(lock))
    require(hashes == files, "Profile bytes changed while packing")
    meta = dict(format=1, profile=lock["profile"], sdk=lock["sdk"],
                files=hashes, aliases=aliases)
    # The materialized routing table cannot name itself. The native
    # release manifest verifies this last asset; its entries list the
    # exact SDK assets the offline installer must copy or alias.
    put("network/sdk/unit-inventory.json", pretty(meta, sort=True))
    (output / "stage.json").write_bytes(pretty(meta, sort=True))
    print("Profile", lock["sdk"], "inputs", len(hashes), "aliases", len(aliases), flush=True)
    archive = output / "psidk-units.tar.xz"
    paths = sorted(hashes.keys() - aliases.keys())
    require(len(paths) == len({hashes[p] for p in paths}), "Duplicate archive payload")
    total = 0
    with tarfile.open(archive, "x:xz", format=tarfile.USTAR_FORMAT, preset=2) as tar:
        for key in paths:
            data = read(stage, key)
            require(digest(data) == hashes[key], "Stage changed at " + key)
            info = tarfile.TarInfo("ide/units/" + key)
            info.mtime, info.mode, info.size = 946684800, 0o644, len(data)
            tar.addfile(info, io.BytesIO(data))
            total += info.size
    meta["archive"] = dict(name=archive.name, bytes=archive.stat().st_size,
                           expanded=total, files=len(paths), sha256=digest(archive.read_bytes()))
    meta["archive"]["handle"] = subprocess.check_output(
        ["node", REPO / "tools/handles.mjs", archive], text=True).strip()
    (output / "units.json").write_bytes(pretty(meta, sort=True))
    print(json.dumps(meta["archive"], sort_keys=True))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path, help="prepared profile directory with network/ and sdk/")
    parser.add_argument("output", type=Path, help="new output directory")
    parser.add_argument("--base-ide", type=Path, help="resolve omitted aliases in this base ide/")
    args = parser.parse_args()
    generate(args.source.resolve(), args.output, args.base_ide)
