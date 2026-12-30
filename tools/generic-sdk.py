#!/usr/bin/env python3
"""Prepare an isolated, application-independent SDK from signed-off compiler inputs.

Use the old pin only for the one-way extraction of compiler inputs. Never rely on
the SDK being compiled to authenticate itself. A partial donor can be completed
by passing --cpp with an installation containing the three missing C++ assets.
"""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import tomllib
from archive import archive, digest as file_digest, write_json
from pack import group, check_platform
from pack_units import (REPO, BLOBS, COMPILER, EXTRA, GRAPH, INPUTS, LOCK, canonical,
                        digest, fingerprint, location, pretty, read, require)
from split_headers import split

PRIOR = 'fb32253178f147aba56d58278e5bc60442ff6ece'
APP_CRATES = set('''client_picture nft_client_api tokens_client_api ai_client_api
 appstore_client_api git_client_api github_client_api ipfs ipfs_client_api ipfs_core
 profiles profiles_core r_ipfs tickets_core xfiles_client_api'''.split())
REMOVE = {'pack-browser.mjs','assemble.mjs','examples.mjs','profile-cargo.mjs','test-funding.mjs',
          'test-chain.sh','scratch-test.mjs','git-clients.lock.json',
          'app-rust.mjs','appstore-rust.mjs','.gitignore','sdk/store/deps.json','sdk/store/declarations.json','sdk/cargo/targets.json','sdk/cargo/workspace.json','sdk/cargo/cpp-targets.json',
          'sdk/unit-assets.json','sdk/live.lock','sdk/tokens.wasm','sdk/nft.wasm',
          'sdk/test-chain.wasm','sdk/debug-service.wasm','sdk/supervisor.wasm','import-tickets.mjs'}
EMPTY = {'sdk/interfaces.json':{}, 'sdk/live-interfaces.json':{}, 'examples/index.json':[],
         'sdk/accounts.json':{'version':1,'accounts':{},'aliases':{}},
         'sdk/client-api.json':{'format':1,'accounts':{}}}
PROVIDERS = {'provider-cid.mjs','provider-packages.mjs','provider-cache.mjs'}
INVENTORY = 'network/sdk/unit-inventory.json'


def baseline(name):
    return json.loads(subprocess.check_output(['git','show',PRIOR+':'+name],cwd=REPO))


def put(root, name, data):
    out = root/name
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)


def guest_inputs(root):
    if root is None:
        return {}
    recipe = json.loads(read(REPO/'tools', 'guest-platform.json'))
    artifacts = {}
    for spec in recipe['crates'].values():
        name = spec['filename']
        data = read(root,name)
        require(len(data)==spec['size'] and digest(data)==spec['sha256'],
                'Guest library differs from the reviewed pin '+name)
        artifacts['/deps/'+name] = data
    return artifacts


def graph_inputs(load, guest):
    graph = json.loads(load(GRAPH))
    del graph['packageManifestSha256'],graph['crates']
    for field in ('bindings','libraryProfiles'):
        for app in APP_CRATES:
            graph.get(field,{}).pop(app,None)
    files, blobs, replaced = [], {}, {}
    for spec in graph['files']:
        path = spec['path']
        if path.startswith('/work/'):
            if path != '/work/Cargo.toml':
                continue
            workspace = load(BLOBS+spec['sha256']).decode().split('[workspace.package]')[1].split('[workspace.dependencies]')[0]
            data = ('[workspace]\nresolver = "2"\n\n[workspace.package]'+workspace.rstrip()+"\n").encode()
            graph['workspace'] = {'package':tomllib.loads(data.decode())['workspace']['package']}
            spec = dict(path=path,sha256=digest(data),size=len(data))
        else:
            require(path.startswith(('/deps/', '/sysroot/')), 'Unclassified dependency '+path)
            crate = Path(path).name.removeprefix('lib').split('-')[0].split('.')[0]
            if crate in APP_CRATES:
                continue
            if path in guest:
                data = guest[path]
                replaced[spec['sha256']] = digest(data)
                spec = dict(path=path,sha256=replaced[spec['sha256']],size=len(data))
            else:
                data = load(BLOBS+spec['sha256'])
        require(digest(data)==spec['sha256'] and len(data)==spec['size'],'Invalid prepared library '+path)
        files.append(spec)
        blobs[BLOBS+spec['sha256']] = data
    graph['files']=files
    require('workspace' in graph,'No platform workspace')
    require(len(replaced)==len(guest),'Guest library missing in the input graph')
    return pretty(graph), blobs, replaced


def materialize(base, cpp, kit, guest):
    pins = baseline('native/ide-hashes.json')
    unitpins = baseline('native/units.json')
    donor = base/'profiles'/unitpins['archive']['sha256']/'ide/units'
    ide = kit/'ide'

    def load(path, unit=False):
        if unit and path not in unitpins['aliases']:
            data = read(donor,path)
        else:
            key = unitpins['aliases'][path] if unit else path
            root = base if (base/'ide'/key).is_file() else cpp
            data = read(root/'ide',key)
            require(digest(data)==pins[key],'Invalid baseline '+key)
        if unit:
            require(digest(data)==unitpins['files'][path],'Invalid units baseline '+path)
        return data

    for name in ['LICENSE','NOTICE.md','relocation.json']:
        put(kit,name,read(base,name))
    for name in ['doc','notices']:
        for p in (base/name).rglob('*'):
            if p.is_file():
                key = p.relative_to(base).as_posix()
                put(kit,key,read(base,key))
    graph,blobs,replaced = graph_inputs(load,guest)
    for name,data in blobs.items():
        put(ide,name,data)
    runtime = {n for n in ('provider-github.mjs',) if (REPO/'ide'/n).is_file()}
    for key in sorted(pins.keys() | PROVIDERS | runtime):
        if key in EMPTY:
            data = pretty(EMPTY[key])
        elif key.startswith(("templates/cpp","templates/rust","templates/react")):
            data = read(REPO/'ide',key)
        elif key in ('templates/skills/psibase/SKILL.md','templates/skills/psibase/NATIVE.md'):
            data = read(REPO/'ide',key)
        elif key in REMOVE or key.startswith(('prepare-',BLOBS,'sdk/unit-assets/','templates/','examples/','test/','pass-tools/')):
            continue
        elif key == 'sdk/cpp/service.pack':
            data = split(load(key))
            print('service.pack',digest(data),flush=True)
        elif key == GRAPH:
            data = graph
        elif key == 'sdk/cargo/prefetch.json':
            workspace = next(f['sha256'] for f in json.loads(graph)['files'] if f['path']=='/work/Cargo.toml')
            hints = {replaced.get(n,n) for n in json.loads(load(key))}
            data = pretty(sorted({n for n in hints if BLOBS+n in blobs} | {workspace}))
        elif '/' not in key and key.endswith('.mjs') and (REPO/'native/src/browser_cmd/tests'/key).is_file():
            data = read(REPO/'native/src/browser_cmd/tests',key)
        elif (REPO/'ide'/key).is_file():
            data = read(REPO/'ide',key)
        else:
            data = load(key)
        put(ide,key,data)
    del blobs
    for driver in ['lock-sdk.mjs','lock-self.mjs']:
        subprocess.run(['node',driver],cwd=ide,check=True)
    for name, profile in [('react','web'), ('cpp','cpp'), ('rust','rust')]:
        put(ide,'templates/'+name+'/pside.lock', read(ide,'sdk/'+profile+'.lock'))
    setup = json.loads(load('source-setup.json'))
    setup['files'] = {k:v for k,v in setup['files'].items() if k.startswith('bin/')}
    indexes = {}
    for p in sorted(ide.rglob('*')):
        if not p.is_file(): continue
        key = p.relative_to(ide).as_posix()
        indexes[key] = digest(p.read_bytes())
        if key.startswith(('sdk/','client/','cli/')):
            setup['files'][key] = dict(bytes=p.stat().st_size,sha256=indexes[key])
    put(ide,'source-setup.json',pretty(setup))
    indexes['source-setup.json'] = digest(read(ide,'source-setup.json'))
    check_platform(ide)
    subprocess.run(['node','source-setup.mjs','--check'],cwd=ide,check=True)
    unit = kit.parent/'profile/ide/units'
    graph,blobs,_ = graph_inputs(lambda path:load(path,True),guest)
    local_names = json.loads(load(INPUTS,True))
    names = sorted({n for n in local_names if n not in REMOVE and n not in EMPTY and not n.startswith('sdk/unit-assets/')} | PROVIDERS)
    paths = {location(n) for n in names} | EXTRA | {COMPILER,INPUTS} | blobs.keys()
    hashes,aliases = {},{}

    def save(key,data):
        hashes[key] = digest(data)
        if indexes.get(key)==hashes[key]:
            aliases[key] = key
        else:
            put(unit,key,data)
    for key in sorted(paths):
        if key == GRAPH:
            data = graph
        elif key == INPUTS:
            data = pretty(names)
        elif key in blobs:
            data = blobs[key]
        elif (REPO/'units'/key).is_file():
            data = read(REPO/'units',key)
        elif key.startswith(("sdk/deps/", "sdk/rust/")) and key in unitpins["files"]:
            # A profile's JS entrypoints refer to exact chunk names, and Rust
            # metadata belongs with its own standard library. Compare bytes
            # before deduplicating paths shared with a different profile.
            data = load(key,True)
        elif key in indexes:
            data = read(ide,key)
        else:
            data = load(key,True)
        save(key,data)
    del blobs
    script = """
      import {readFileSync as read} from 'node:fs';
      import {profileIdentity} from './sdk-identity.mjs';
      const entries = JSON.parse(read(0, 'utf8'));
      console.log(JSON.stringify(await profileIdentity('units',new Map(entries.map(([k,p])=>[k,read(p)])))));
    """
    entries = [[n,str((ide if location(n) in aliases else unit)/location(n))] for n in names]
    lock = json.loads(subprocess.check_output(['node','--input-type=module','-e',script],cwd=ide,input=canonical(entries)))
    require(lock['sdk']==fingerprint(names,hashes),'Inconsistent units inventory')
    print('units',lock['sdk'],flush=True)
    save(LOCK,pretty(lock))
    meta = dict(format=1,profile=lock['profile'],sdk=lock['sdk'],files=hashes,aliases=aliases)
    save(INVENTORY,pretty(meta,sort=True))
    return indexes,meta,lock


def stage(cfg):
    os.umask(0o077)
    dest = cfg.out.resolve()
    dest.mkdir(parents=True)
    kit = dest/'kit'
    pins = dest/'pins'
    (pins/'native').mkdir(parents=True)
    guest = guest_inputs(cfg.guest)
    indexes,meta,lock = materialize(cfg.input, cfg.cpp or cfg.input, kit, guest)
    write_json(pins/'native/ide-hashes.json',indexes)
    settings = baseline('inputs.json')
    for key in settings['profiles']:
        record = lock if key=='units' else json.loads(read(kit/'ide','sdk/'+key+'.lock'))
        settings['profiles'][key]=record['sdk']
        settings['handles'][key]=record['handle']
    write_json(pins/'inputs.json',settings)
    groups = dict(common=[],cpp=[],rust=[],units=[])
    for p in kit.rglob('*'):
        if p.is_file():
            key=p.relative_to(kit).as_posix()
            groups[group(key)].append(key)
    groups['units']=['ide/units/'+p for p in meta['files'].keys()-meta['aliases'].keys()]
    release = baseline('release.json')

    def package(name):
        root = dest/'profile' if name=='units' else kit
        out = dest/('psidk-units.tar.xz' if name=='units' else 'psisdk-'+name+'.tar.xz')
        # Only reuse heavy packs from a previous trusted local build. Compare
        # every source path and byte to that build's pinned inventory first.
        if cfg.reuse and name in ('rust','cpp'):
            previous = json.loads(read(cfg.reuse,'pins/native/ide-hashes.json'))
            saved = json.loads(read(cfg.reuse,'pins/release.json'))['packs'][name]
            original = cfg.reuse/out.name
            matched = {k:v for k,v in previous.items() if group('ide/'+k)==name}
            if (saved['name']==out.name and len(matched)==saved['files']==len(groups[name])
                    and all(matched.get(k[4:])==indexes[k[4:]] for k in groups[name])
                    and not original.is_symlink() and file_digest(original)==saved['sha256']):
                shutil.copyfile(original,out)
                print('Reused',name,saved['bytes'],flush=True)
                return saved
        rec = archive(root,groups[name],out)
        rec['handle'] = subprocess.check_output(['node',REPO/'tools/handles.mjs',out],text=True).strip()
        print(name,rec['files'],rec['bytes'],flush=True)
        return rec
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        jobs = {k:executor.submit(package,k) for k in groups}
        meta['archive'] = jobs['units'].result()
        write_json(pins/'native/units.json',meta)
        for key in release['packs']:
            release['packs'][key] = jobs[key].result()
    write_json(pins/'release.json',release)
    (kit/'profiles').mkdir()
    (dest/'profile').rename(kit/'profiles'/meta['archive']['sha256'])
    put(kit,'.psidk-profile',b'all')
    records = baseline('tools/base-bindings.json')
    for path,data in guest.items():
        item = records[Path(path).name]
        item['sha256'] = digest(data)
        item['compilerRecord'] = 'guest-platform.json:'+item['package'].replace('-','_')
    put(pins,'tools/base-bindings.json',pretty(records))
    if cfg.write_pins:
        put(REPO,'tools/base-bindings.json',read(pins,'tools/base-bindings.json'))
        for key in ('native/units.json','native/ide-hashes.json','inputs.json','release.json'):
            shutil.copyfile(pins/key,REPO/key)
        # Keep the reviewed source tree reproducible by tools/rebuild.py.
        # Never write over a source module, or hydrate generated binaries.
        generated = {'source-setup.json','sdk/cargo/manifest.json','sdk/cargo/prefetch.json',
                     'sdk/cargo/psidk.json','sdk/self-assets.json','sdk/interfaces.json',
                     'sdk/live-interfaces.json','sdk/client-api.json','examples/index.json'}
        for name in ('cargo','cpp','rust','self','web'):
            generated.update({'sdk/'+name+'.lock','sdk/'+name+'-inputs.json'})
        generated.update('templates/'+name+'/pside.lock' for name in ('rust','cpp','react'))
        for key in sorted(generated):
            require(digest(read(kit/'ide',key)) == indexes[key], 'Changed stage '+key)
            put(REPO/'ide',key,read(kit/'ide',key))
        profile = kit/'profiles'/meta['archive']['sha256']/'ide/units'
        for key in (INPUTS,LOCK):
            put(REPO/'units',key,read(profile,key))
    print('Prepared',kit,flush=True)


if __name__ == '__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--input',required=True,type=Path)
    p.add_argument('--cpp',type=Path)
    p.add_argument('--guest',type=Path,help='Reviewed stripped guest libraries from prepare-guest.mjs')
    p.add_argument('--out',required=True,type=Path)
    p.add_argument('--reuse',type=Path,help='Trusted previous output for unchanged Rust/C++ archives')
    p.add_argument('--write-pins',action='store_true')
    stage(p.parse_args())
