#!/usr/bin/env python3
"""Package the pinned PsiDE units-v1 build profile alongside the base SDK.

    python3 tools/pack_units.py /path/to/Profiles/PsiDE /new/output
    python3 tools/pack_units.py /path/to/ide/units /new/repack --base-ide /path/to/ide
    cmp /new/output/units.json /new/repack/units.json
    cmp /new/output/psidk-units.tar.xz /new/repack/psidk-units.tar.xz

The first command takes the prepared profile from gofractally/pside
bd33776767573b82718f9f9a99feb1f19cfc4e8e (ui/ plus its SDK inputs).
The release source fingerprint is
0f2f5d5f31f3f682f3d2dcfb0dd8f785e13f9c857ebc99bdb5cd3d4910f5e56f.
The source checkout alone omits the compiler and precompiled dependencies.
All 433 required file hashes are covered by that release's site inventory
and its sdk/self-assets.json, and are checked together by INVENTORY.

The second command takes the extracted extension's ide/units folder plus
a matching common + Rust base installation. It can reproduce both files
without the original maintainer kit. This repacks checked binary inputs.
It does not compile rustc or rebuild the precompiled libraries. Run in a
maintainer environment with Python 3.10+ and lzma support. End users need
only the native installer. The installed Rust tools consume units.json,
which pins the archive, every logical file and its aliases. Package paths
begin at ide/units/. Every alias resolves relative to the base ide/ folder.

Keep the notices in the required common and Rust packs. These include
LICENSE and NOTICE.md for PsiSDK and Psibase, notices/CRATES.txt and
notices/crates.json for the source libraries, notices/rust and
notices/optimizer for the compiler and Binaryen, and ide/sdk/PSIBASE-LICENSE,
ide/sdk/SWC-LICENSE, ide/sdk/ROLLUP-LICENSE.md and ide/sdk/deps/LICENSES.txt
for the runtime and web build. The extension is a delta for these packs.

The default applies the base SDK's fixed-width mapping to home paths.
It also replaces developer project, Rust source and temporary build
roots with /sdk/ roots before regenerating the Cargo graph and lock.
Reviewed upstream CI fixtures remain byte-identical. --local-exact
preserves the old profile byte for byte, including private build paths.
Use that mode only for local comparison. Neither mode changes the input
tree, the base packs, the native inventory or any project's lock file.
"""
import argparse
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import tarfile


REPO = Path(__file__).resolve().parents[1]
CLEAN_SDK = "721549d94692c2e4a9ce1868b68bde664b7f3f2dfe0215bfa647f0628d30f0d1"
CLEAN_INVENTORY = "440cef9a1864917cf474c54bbb3cdc06779adfdd73981c494619c3255c6782a2"
SDK = "52e32e550386701d8106a720a9cc70361896fb400bc4b2fc32837dc5c381b786"
INPUTS = "network/sdk/units-inputs.json"
LOCK = "network/sdk/units.lock"
GRAPH = "sdk/cargo/manifest.json"
COMPILER = "sdk/rust/rustc.wasm"
BLOBS = "sdk/cargo/files/"
# The profile hashes logical inputs, not the forwarders used to resolve
# them. Pin the entire reviewed source closure as well as the lock itself.
INVENTORY = "a4e65a6d12d4d49851c9abf5448019261b1a591667f21c7e735a2f93260cbcfb"
INPUTS_SHA = "6ba1e9d0ac31768f2b4ae500821de1b1a333b74b38829655b58f53b93efe658d"
BASE_SHA = "53de3b415d3a1429cc29605ca5f670b0dff78178bcf61e03e66d414808ceb42e"

# Of the logical inputs, network/project.mjs resolves only these from
# network/. All others are read from the top level, even if a module
# with the same name exists in network/.
LOCAL = frozenset("""
    cargo-driver.mjs cargo-schema.mjs cargo.mjs files.mjs
    interface-bindings.mjs pinned.mjs provenance.mjs unit-driver.mjs
    unit-project.mjs unit-web.mjs units.mjs verify.mjs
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
    # Match tools/relocate.py for anonymous, shareable Cargo inputs.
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
    require(profile in (SDK, CLEAN_SDK), "Unknown profile")
    require(lock == dict(format=1, profile="pside-units",
                         algorithm="sha256-file-list-v1", sdk=profile)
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
    expected = INVENTORY if profile == SDK else CLEAN_INVENTORY
    require(digest(canonical(files)) == expected, "Unknown units dependency tree")
    return names, files, graph, lock


def generate(source, output, exact, base_ide=None):
    base = (REPO / "native/ide-hashes.json").read_bytes()
    require(digest(base) == BASE_SHA, "Unexpected base SDK inventory")
    base_pins = json.loads(base)

    def load(key):
        if base_ide and key in base_pins and not (source / key).exists():
            data = read(base_ide, key)
            require(digest(data) == base_pins[key], "Wrong base SDK input " + key)
            return data
        return read(source, key)

    names, files, graph, lock = validate(load)
    require(not exact or lock["sdk"] == SDK, "A relocated pack cannot restore private paths")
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
        final = data if exact else clean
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
    if exact:
        require(hashes == files, "Exact reproduction failed")
    else:
        require(lock["sdk"] == CLEAN_SDK and digest(canonical(hashes)) == CLEAN_INVENTORY,
                "Unexpected relocated profile")
    meta = dict(format=1, profile=lock["profile"], sdk=lock["sdk"],
                files=hashes, aliases=aliases)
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
    (output / "units.json").write_bytes(pretty(meta, sort=True))
    print(json.dumps(meta["archive"], sort_keys=True))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path, help="prepared profile directory with network/ and sdk/")
    parser.add_argument("output", type=Path, help="new output directory")
    parser.add_argument("--base-ide", type=Path, help="resolve omitted aliases in this base ide/")
    parser.add_argument("--local-exact", action="store_true",
                        help="retain original build paths for local comparisons only")
    args = parser.parse_args()
    if args.local_exact:
        print("For local use only. This profile contains developer paths.")
    generate(args.source.resolve(), args.output, args.local_exact, args.base_ide)
