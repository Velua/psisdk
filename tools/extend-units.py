"""Assemble the reviewed supplemental graph outside the user build.

Each supplement supplies manifest.json and files/<sha256>. Inputs must target
the installed compiler. The resulting graph is fingerprinted by pack_units.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


def sha(data):
    return hashlib.sha256(data).hexdigest()


def put(dest, data):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.is_file() or dest.read_bytes() != data:
        dest.write_bytes(data)


def emit(dest, data):
    put(dest, (json.dumps(data, indent=2) + "\n").encode())


# These four crates form a single versioned set in the pinned base SDK.
# rustc cannot link two incompatible instances of the client runtime.
CLIENT_SET = ("psibase_client_plugin", "client_picture", "nft_client_api", "tokens_client_api")


def replace_clients(graph, entries, original, bindings, supplied):
    if "psibase_client_plugin" not in supplied:
        return
    missing = set(CLIENT_SET) - supplied
    if missing:
        raise ValueError("Rebuild all runtime consumers: " + ", ".join(sorted(missing)))
    changes = {}
    for symbol in CLIENT_SET:
        if len(original.get(symbol, [])) != 1 or len(bindings[symbol]) != 1:
            raise ValueError("Expected one client runtime binding for " + symbol)
        before = original[symbol][0]
        after = bindings[symbol][0]['filename']
        if before != after:
            changes[before] = after
            del entries["/deps/" + before]
    for unit in graph["crates"].values():
        for key, value in unit["externs"].items():
            if value in changes:
                unit["externs"][key] = changes[value]
    for symbol in CLIENT_SET:
        candidates = [path for path in entries if re.fullmatch(
            r'/deps/lib' + symbol + r'(?:-[0-9a-f]{16})?\.rlib', path)]
        if candidates != ["/deps/" + bindings[symbol][0]["filename"]]:
            raise ValueError("Conflicting client library " + symbol)


def assemble(base, root, sources, fixture=None, assets=()):
    graph = json.loads(base.read_bytes())
    cargo = root / "sdk/cargo"
    if sha((root / "sdk/rust/rustc.wasm").read_bytes()) != graph["compilerSha256"]:
        raise ValueError("Rust compiler and library graph do not match")
    entries = {f['path']: f for f in graph['files']}
    bindings = dict(graph.get('bindings', {}))
    original = {}
    for path in entries:
        m = re.fullmatch(r"/deps/(lib(\w+)(?:-[0-9a-f]{16})?\.rlib)", path)
        if m:
            original.setdefault(m[2], []).append(m[1])

    def blob(path, data):
        digest = sha(data)
        record = dict(path=path, sha256=digest, size=len(data))
        if path in entries:
            if entries[path] != record:
                raise ValueError("Conflicting compiler input " + path)
            return
        put(cargo / "files" / digest, data)
        entries[path] = record

    supplied = set()
    for src in sources:
        lib = json.loads((src / 'manifest.json').read_bytes())
        for key in ('target', 'compilerSha256'):
            if lib[key] != graph[key]:
                raise ValueError(f"{key} differs in {src.name}")
        for f in lib['files']:
            name, digest = f['path'], f['sha256']
            if not re.fullmatch(r"/deps/(?:lib)?[a-zA-Z0-9_]+(?:-[0-9a-f]{16})?\.(?:rlib|wasm)", name):
                raise ValueError("Unexpected supplement path " + name)
            if not re.fullmatch("[0-9a-f]{64}", digest):
                raise ValueError("Invalid supplemental library digest")
            data = (src / 'files' / digest).read_bytes()
            if sha(data) != digest or len(data) != f['size']:
                raise ValueError("Invalid supplemental library " + name)
            blob(name, data)
        declared = lib.get('bindings', {})
        if set(declared) != set(lib['direct']):
            raise ValueError("Supply explicit version and feature bindings for each direct crate")
        for symbol, filename in lib['direct'].items():
            choices = declared[symbol]
            if (not re.fullmatch(r'[a-z][a-z0-9_]*', symbol)
                    or not isinstance(choices, list) or not choices
                    or filename not in [c.get('filename') for c in choices]):
                raise ValueError("Invalid direct binding for " + symbol)
            if symbol in bindings and bindings[symbol] != choices:
                raise ValueError("Conflicting bindings for " + symbol)
            for c in choices:
                features = c.get("features")
                if (not re.fullmatch(r'lib' + symbol + r'(?:-[0-9a-f]{16})?\.rlib', c['filename'])
                        or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', c.get("version", ""))
                        or not isinstance(features, list)
                        or not all(isinstance(x, str) and x for x in features)
                        or len(set(features)) != len(features)):
                    raise ValueError("Invalid direct binding metadata for " + symbol)
                if '/deps/'+c['filename'] not in entries:
                    raise ValueError("Missing direct binding for " + symbol)
            bindings[symbol] = choices
            supplied.add(symbol)
    replace_clients(graph, entries, original, bindings, supplied)
    for name, files in original.items():
        if len(files) == 1 and name not in bindings and any(
            p.startswith('/deps/lib'+name+'-') and p != '/deps/'+files[0] for p in entries
        ):
            bindings[name] = files[0]
    if fixture:
        # The simulator uses the same compressed service bytes as the SDK.
        # Validate the complete declared set before recording any fixture.
        expected = Path(__file__).resolve().parent / "simulator/kit"
        for source in expected.glob("*.json"):
            if (fixture/source.name).read_bytes() != source.read_bytes():
                raise ValueError("Unexpected simulator metadata " + source.name)
        streams = json.loads((expected/"streams.json").read_bytes())
        actual = {p.stem:sha(p.read_bytes()) for p in fixture.glob("*.z")}
        if actual != streams:
            raise ValueError("Simulator services differ from the pinned package set")
        for f in sorted(fixture.iterdir()):
            if f.is_file() and re.fullmatch(r"[a-z0-9_+-]+\.(?:json|z)", f.name):
                blob('/work/kit/'+f.name, f.read_bytes())
    graph['files'] = [entries[k] for k in sorted(entries)]
    graph['bindings'] = dict(sorted(bindings.items()))
    emit(cargo / 'manifest.json', graph)
    items = {}
    for path in assets:
        data = path.read_bytes()
        if not data.startswith(b'\0asm\x01\x00\x00\x00') or path.name != sha(data):
            raise ValueError("Runtime dependency must be Wasm named by its SHA-256")
        handle = subprocess.check_output(['node', str(Path(__file__).with_name('handles.mjs')), str(path)], text=True).strip()
        items[handle] = dict(sha256=path.name, bytes=len(data))
        put(root/'sdk/unit-assets'/path.name, data)
    emit(root/'sdk/unit-assets.json', items)
    print('Compiled inputs',len(entries),'explicit bindings',len(bindings),'assets',len(items))


if __name__ == '__main__':
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument('base',type=Path)
    args.add_argument('root',type=Path)
    args.add_argument('sources',nargs='+',type=Path)
    args.add_argument('--fixture',type=Path)
    args.add_argument('--asset',dest='assets',action='append',type=Path,default=[])
    assemble(**vars(args.parse_args()))
