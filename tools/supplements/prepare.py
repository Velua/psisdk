#!/usr/bin/env python3
"""Build the reviewed third-party units supplement from a locked crate cache.

Maintainer tool. No project manifests, scripts or runtime requests are accepted.
Requires Python 3.12+, Node 22+, Cargo 1.100.0, WASI libc and LLVM.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import tomllib

HERE = Path(__file__).resolve().parent
TARGET = 'wasm32-wasip1'


def check(ok, message):
    if not ok:
        raise ValueError(message)


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def vendor(cache, root):
    packages = tomllib.loads((HERE / 'Cargo.lock').read_text())['package']
    sources = root / 'vendor'
    sources.mkdir()
    for package in packages:
        if package['name'] == 'psisdk-supplements':
            continue
        check(package['source'] == 'registry+https://github.com/rust-lang/crates.io-index',
              'Expected a checksummed crate')
        key = package['name'] + '-' + package['version']
        file = cache / (key + '.crate')
        check(digest(file) == package['checksum'], 'Wrong crate archive for ' + key)
        with tarfile.open(file, 'r:gz') as archive:
            for member in archive:
                check((member.isfile() or member.isdir()) and
                      member.name.startswith(key + '/') and '..' not in Path(member.name).parts,
                      'Unexpected archive entry in ' + key)
                archive.extract(member, path=sources, filter='data')
        (sources / key / '.cargo-checksum.json').write_text(json.dumps({
            'package': package['checksum'], 'files': {}
        }))
    return sources


def generate(root, args):
    # Only the SDK maintainer fixture runs build scripts. Capture their generated
    # source files and static WASI archives. Host rlibs never enter the SDK.
    for filename in ('Cargo.toml', 'Cargo.lock', 'src/lib.rs'):
        target = root / filename
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(HERE / filename, target)
    (root / '.cargo').mkdir()
    (root / '.cargo/config.toml').write_text(
        '[source.crates-io]\nreplace-with = "prepared"\n'
        '[source.prepared]\ndirectory = "vendor"\n'
    )
    env = {k: v for k, v in os.environ.items() if k in (
        'PATH', 'HOME', 'RUSTUP_HOME', 'TMPDIR', 'SystemRoot'
    )}
    env.update(
        CARGO_HOME=str(root / 'cargo-home'),
        CARGO_TARGET_DIR=str(root / 'target'),
        CC_wasm32_wasip1=str(args.llvm / 'clang'),
        AR_wasm32_wasip1=str(args.llvm / 'llvm-ar'),
        WASI_SYSROOT=str(args.sysroot),
        CC_SHELL_ESCAPED_FLAGS='1',
        CFLAGS_wasm32_wasip1=shlex.join(['-fno-ident', '-ffile-prefix-map=' + str(root) + '=/workspace']),
        SOURCE_DATE_EPOCH='946684800',
    )
    rows = subprocess.check_output(
        ['cargo', '+1.100.0', 'check', '--target', TARGET, '--release', '--frozen',
         '--message-format=json-render-diagnostics', '--quiet', '-j', str(args.jobs)],
        cwd=root, env=env, text=True)
    expected = {spec['package']: spec['generated']
                for spec in json.loads((HERE / 'recipe.json').read_text())['crates'].values()
                if 'generated' in spec}
    result = {}
    for line in rows.splitlines():
        record = json.loads(line)
        if record.get('reason') != 'build-script-executed':
            continue
        name = record['package_id'].rsplit('#', 1)[-1].split('@', 1)[0]
        if name not in expected:
            continue
        folder = Path(record['out_dir'])
        for filename, sha in expected[name].items():
            check(digest(folder / filename) == sha, 'Generated input mismatch: ' + name + '/' + filename)
        result[name] = str(folder)
    check(result.keys() == expected.keys(), 'Missing generated inputs: ' + ', '.join(expected.keys() - result.keys()))
    output = root / 'generated.json'
    output.write_text(json.dumps(result))
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk', type=Path, required=True, help='Installed base SDK directory')
    parser.add_argument('--cache', type=Path, required=True, help='Cache containing .crate archives')
    parser.add_argument('--sysroot', type=Path, required=True, help='WASI libc sysroot')
    parser.add_argument('--llvm', type=Path, required=True, help='LLVM bin directory')
    parser.add_argument('--out', type=Path, required=True, help='New directory for manifest and blobs')
    parser.add_argument('-j', '--jobs', type=int, default=4)
    parser.add_argument('--crate', action='append', default=[], help='Prepare only this direct dependency')
    args = parser.parse_args()
    check(not args.out.exists(), 'Choose an unused output directory')
    check(args.jobs >= 1, 'Choose at least one worker')
    args.llvm = args.llvm.resolve()
    args.sysroot = args.sysroot.resolve()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out.parent) as scratch:
        root = Path(scratch).resolve()
        sources = vendor(args.cache, root)
        generated = generate(root, args)
        output = root / 'prepared'
        subprocess.run(['node', '--stack-size=12288', str(HERE / 'compile.mjs'), str(args.sdk),
                        str(sources), str(generated), str(output), *args.crate], check=True)
        output.rename(args.out)


if __name__ == '__main__':
    main()
