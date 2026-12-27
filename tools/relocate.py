#!/usr/bin/env python3
"""Stage an offline, already prepared SDK in a NEW directory.

The initial snapshot contains developer paths in diagnostic data. Validate its
pins, relocate fixed-width diagnostic prefixes, and re-index affected inputs.
Do not use this to modify signed native code, a deployed app, or an old lock.
Future toolchain builds should apply prefix mapping at compile time.
"""
from pathlib import Path
from hashlib import sha256
import argparse, json, re, shutil, gzip, subprocess

def digest(data):
    return sha256(data).hexdigest()

def relocate(data):
    # Preserve offsets and lengths of Wasm data and Rust metadata. This is
    # restricted to the known, trusted bootstrap input and is not a linker.
    def replace(m):
        return b'/src/' + b'_' * (len(m[0]) - 6) + b'/'
    return re.sub(rb'/Users/[a-zA-Z0-9_.-]+/',replace,data)

def mapped(data, changes):
    return re.sub(rb'[a-f0-9]{64}',lambda m:changes.get(m[0],m[0]),data)

def stage(original, dest, native, cpp, optimizer, rust):
    if dest.exists(): raise SystemExit('Use a fresh staging directory')
    original=original.resolve()
    src=original/'ide'
    # The donor is a trusted extracted reference. Never fetch code here.
    subprocess.run(['node','source-setup.mjs','--check','--with-clpsi'],cwd=src,check=True)
    if json.loads((src/'sdk/cargo.lock').read_text())['sdk'] != '5cf375a5865a03aaa8d4ed81c6816fa63f3608d71dbbf00d6145628438576777':
        raise ValueError('Expected the aa4856120b bootstrap kit')
    if any(path.is_symlink() for path in original.rglob('*')):
        raise ValueError('Kit inputs must be regular files')
    dest.mkdir(parents=True)
    root=dest/'ide'
    shutil.copytree(src, root, ignore=lambda path,names:['bin'] if Path(path)==src else [])
    shutil.copytree(original/'doc',dest/'doc')
    shutil.copyfile(original/'LICENSE',dest/'LICENSE')
    changes={}
    records=[]
    def update(p,b,relocate_file=False):
        a=p.read_bytes()
        if a==b: return
        old,new=digest(a),digest(b)
        p.write_bytes(b)
        # If a tool replaces a relocated snapshot, point old manifests
        # straight to the final bytes, including any prior intermediate pin.
        for key, value in list(changes.items()):
            if value == old.encode():
                changes[key] = new.encode()
        changes[old.encode()]=new.encode()
        records.append(dict(path=str(p.relative_to(root)),before=old,after=new))
        if relocate_file:
            if p.name!=old: raise ValueError('Unexpected content-addressed filename')
            p.rename(p.with_name(new))
    for key in sorted(json.loads((src/'source-setup.json').read_text())['files']):
        if key.startswith('bin/'): continue
        p=root/key
        if key=='sdk/cpp/service.pack':
            unpacked=gzip.decompress(p.read_bytes())
            clean=relocate(unpacked)
            if len(clean)!=len(unpacked): raise ValueError('Changed archive offsets')
            if clean!=unpacked:
                from io import BytesIO
                out=BytesIO()
                with gzip.GzipFile(filename='',fileobj=out,mode='wb',compresslevel=5,mtime=0) as f:
                    f.write(clean)
                update(p,out.getvalue())
        elif p.suffix in ('.rmeta','.wasm','.rlib') or key.startswith('sdk/cargo/files/'):
            before=p.read_bytes()
            clean=relocate(before)
            if len(clean)!=len(before): raise ValueError('Changed binary offsets')
            update(p,clean,key.startswith('sdk/cargo/files/'))
    if optimizer:
        update(root/'sdk/cargo/wasm-opt.wasm',(optimizer/'wasm-opt.wasm').read_bytes())
    if rust:
        update(root/'sdk/rust/rustc.wasm',(rust/'rustc.wasm').read_bytes())
    from reference import reference
    update(*reference(root))
    if cpp:
        for name in ('clang.wasm','wasm-ld.wasm'):
            update(root/'sdk/cpp'/name,(cpp/name).read_bytes())
    for key in ('sdk/cargo/manifest.json','sdk/cargo/app-rust.json','sdk/cargo/prefetch.json',
                'sdk/store-rust/manifest.json','sdk/live.lock','sdk/legacy-tickets.json',
                'test/native-ticket-reference/tickets.lock'):
        p=root/key
        update(p,mapped(p.read_bytes(),changes))
    # The release identifies its own local fixtures. Upstream preparation
    # recipes, sdk/client-api.json and deployed package digests identify
    # upstream packages. Never re-pin those to local test fixtures.
    (dest/'relocation.json').write_text(json.dumps({'source':'aa4856120b383fa9ed389eef5193d2b5895290dd','changedInputs':records},indent=2)+'\n')
    (root/'bin').mkdir()
    for name in ('clpsi','vault.wasm'):
        shutil.copyfile(native/name,root/'bin'/name)
    (root/'bin/clpsi').chmod(0o755)
    for script in ['lock-sdk.mjs','lock-self.mjs']:
        subprocess.run(['node',script],cwd=root,check=True)
    for folder in ['examples','templates']:
        for path in (root/folder).glob('*/pside.lock'):
            profile=json.loads(path.read_text())['profile'].removeprefix('pside-')
            shutil.copyfile(root/'sdk'/(profile+'.lock'),path)
    manifest=subprocess.check_output(['node','source-setup.mjs','--print-manifest'],cwd=root)
    (root/'source-setup.json').write_bytes(manifest)
    subprocess.run(['node','source-setup.mjs','--check','--with-clpsi'],cwd=root,check=True)
    print('Updated',len(records),'inputs')

if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('trusted_kit',type=Path)
    ap.add_argument('output',type=Path)
    ap.add_argument('--native',type=Path,required=True)
    ap.add_argument('--cpp',type=Path)
    ap.add_argument('--optimizer',type=Path)
    ap.add_argument('--rust',type=Path,help='Only supply a compatible compiler for the bundled libraries')
    args=ap.parse_args()
    stage(args.trusted_kit,args.output,args.native,args.cpp,args.optimizer,args.rust)
