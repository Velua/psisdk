"""Recover prepared Rust provenance from retained records, without a build.

python3 -B recover-bindings.py REQUESTS_JSON SDK_LIBS PINNED_LIBS SDK_SOURCE > bindings.json

SDK_LIBS supplies Cargo's compiler log, target tree and final-pack inventory.
PINNED_LIBS supplies the replacement platform plan, archives and clean checksum
table. SDK_SOURCE supplies tools/pack_units.py, the release's actual diagnostic
path relocation. These are trusted maintainer artifacts. No project code runs.
"""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import sys


def check(ok, message):
    if not ok:
        raise ValueError(message)


def load(path):
    return json.loads(path.read_bytes())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('requests', 'cargo', 'platform', 'sdk'):
        parser.add_argument(key, type=Path)
    options = parser.parse_args()
    cargo, platform = options.cargo, options.platform
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(options.sdk / 'tools'))
    from pack_units import relocate

    required = {}
    for item in load(options.requests):
        if item['bound']:
            continue
        key = item['used']
        pair = item['crate'], item['sha256']
        check(required.setdefault(key, pair) == pair, 'Conflicting input ' + key)
    check(required, 'No unbound requirements')

    graph = load(cargo / 'final-pack/manifest.json')
    target = graph['target']
    originals = {f['path']: f['sha256'] for f in graph['files']}
    versions = {}
    for log in ('build.log', 'build2.log'):
        for name, version in re.findall(r'Compiling ([\w-]+) v(\S+)', (cargo / log).read_text()):
            versions.setdefault(name, set()).add(version)
    plan = load(platform / 'release-plan.json')
    replaced = {v['filename'] for v in plan['crates'].values()}
    rows = {}
    for line, text in enumerate((cargo / 'rustc.jsonl').read_bytes().splitlines(), 1):
        record = json.loads(text)
        args = record['args']
        if record['kind'] != 'compiler' or record['exit_code'] != 0 or '--target' not in args:
            continue
        if args[args.index('--target') + 1] != target or '--out-dir' not in args or '--crate-name' not in args:
            continue
        folder = Path(args[args.index('--out-dir') + 1])
        symbol = args[args.index('--crate-name') + 1]
        key = f'lib{symbol}-{folder.parent.name}.rlib'
        if key not in required or key in replaced:
            continue
        check(folder.name == 'out' and folder.parent.parent.parent.name == 'build', key)
        package = folder.parent.parent.name
        suffix = folder.parent.name
        check('extra-filename=-' + suffix in args and not record.get('source_overlay'), key)
        # Derive relative coordinates from the invocation, never dereference an
        # absolute output or source filename embedded in an old compiler log.
        out = cargo / 'target' / target / 'release/build' / package / suffix
        fp = load(out / 'fingerprint' / ('lib-' + symbol + '.json'))
        features = sorted(json.loads(fp['features']))
        flags = [value for i, value in enumerate(args) if i and args[i-1] == '--cfg']
        check(features == sorted(v[9:-1] for v in flags if v.startswith('feature="')), key)
        # Registry source path identifies the actual selected version even
        # when multiple versions of the package occur in the workspace lock.
        matches = {m.group(1) for arg in args if (m := re.search(
            r'/registry/src/[^/]+/' + re.escape(package) + r'-([^/]+)/.*\.rs$', arg))}
        candidates = matches or versions.get(package, set())
        check(len(candidates) == 1, 'Ambiguous build version ' + key)
        version, = candidates
        check(package not in versions or version in versions[package], key)
        raw = (out / 'out' / key).read_bytes()
        check(digest(raw) == originals['/deps/' + key], 'Original archive mismatch ' + key)
        rows[key] = dict(package=package, version=version, features=features,
                         target=target, sha256=digest(relocate(raw)), compilerRecord=f'rustc.jsonl:{line}')

    # The platform refresh supersedes the earlier Cargo archives of the
    # same name. Its target was specified in the build driver, not the plan.
    with (platform / 'clean-libraries.tsv').open() as f:
        moved = {r['input']: r['new_sha256'] for r in csv.DictReader(f, delimiter='\t')}
    driver = (platform / 'build-libs.mjs').read_text()
    check(f'const target = "{target}"' in driver and '"--target=" + target' in driver,
          'Different platform target')
    for name, spec in plan['crates'].items():
        key = spec['filename']
        if key not in required:
            continue
        check(name in ('psibase', 'psibase_service'), 'Check platform version for ' + key)
        check(key in (platform / 'library-build.log').read_text(), 'No build record for ' + key)
        raw = (platform / 'rlib' / key).read_bytes()
        value = digest(relocate(raw))
        check(value == moved['/deps/' + key], 'Replaced library mismatch ' + key)
        features = sorted(v[9:-1] for v in spec['cfg'] if v.startswith('feature="'))
        rows[key] = dict(package=name, version=plan['env']['CARGO_PKG_VERSION'], features=features,
                         target=target, sha256=value, compilerRecord='release-plan.json:' + name)

    for key, (symbol, expected) in required.items():
        check(key in rows and rows[key]['package'].replace('-', '_') == symbol,
              'Missing or inconsistent record ' + key)
        check(rows[key]['sha256'] == expected, 'Installed digest mismatch ' + key)
    print(json.dumps(dict(sorted(rows.items())), indent=2))


if __name__ == '__main__':
    main()
