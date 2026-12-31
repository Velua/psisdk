#!/usr/bin/env python3
"""Prepare an isolated, application-independent SDK from signed-off compiler inputs.

Use the old pin only for the one-way extraction of compiler inputs. Never rely on
the SDK being compiled to authenticate itself. A partial donor can be completed
by passing --cpp with an installation containing the three missing C++ assets.

With --prior COMMIT the input is an installation of that commit's own SDK, which
is generic already: nothing is split or extracted a second time, and the only
libraries that leave are those of PLATFORM_CRATES still in it. Write
ide/platform-abi.mjs with tools/platform-abi.mjs first.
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

PRIOR = "14f6bc0ded6bf4e358152d55027f3ff4b67a6823"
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
PLATFORM = {'platform.mjs','platform-abi.mjs','platform-browser.mjs','pinned-folder.mjs'}
# The tester of a project's Rust tests, by its lock, and the project's own package for it.
TESTER = {'tester.mjs','tester-browser.mjs','test-package.mjs','test-rust-worker.mjs'}
# The SDK holds no library of Psibase: a platform supplies each of these,
# built from one Psibase commit (ide/platform.mjs).
PLATFORM_CRATES = set('''psibase psibase_service psibase_names psibase_code psibase_checker_list
 psibase_macros psibase_macros_derive psibase_client_plugin psio psio_macros psio_pql_macros
 event_wire'''.split())
# What an installation of the first generic SDK (PRIOR's successor) had already given up.
FIRST_GUESTS = {'psibase', 'psibase_service'}
RECUT = False
INVENTORY = 'network/sdk/unit-inventory.json'


def baseline(name):
    return json.loads(subprocess.check_output(['git','show',PRIOR+':'+name],cwd=REPO))


def crate_of(path):
    return Path(path).name.removeprefix('lib').split('-')[0].split('.')[0]


def put(root, name, data):
    out = root/name
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)


def graph_inputs(load):
    graph = json.loads(load(GRAPH))
    for field in ('packageManifestSha256','crates'):
        require(RECUT or field in graph,'Unexpected dependency graph')
        graph.pop(field,None)
    for field in ('bindings','libraryProfiles'):
        for app in APP_CRATES | PLATFORM_CRATES:
            graph.get(field,{}).pop(app,None)
    files, blobs, removed = [], {}, set()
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
            crate = crate_of(path)
            if crate in APP_CRATES:
                continue
            if crate in PLATFORM_CRATES:
                removed.add(crate)
                continue
            data = load(BLOBS+spec['sha256'])
        require(digest(data)==spec['sha256'] and len(data)==spec['size'],'Invalid prepared library '+path)
        files.append(spec)
        blobs[BLOBS+spec['sha256']] = data
    graph['files']=files
    require('workspace' in graph,'No platform workspace')
    require(removed == (PLATFORM_CRATES - FIRST_GUESTS if RECUT else PLATFORM_CRATES),
            'Unexpected platform library set')
    return pretty(graph), blobs


def materialize(base, cpp, kit):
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
    graph,blobs = graph_inputs(load)
    for name,data in blobs.items():
        put(ide,name,data)
    runtime = {n for n in ('provider-github.mjs','ai-audit.mjs','audit-project.mjs','audit-worker.mjs') if (REPO/'ide'/n).is_file()}
    for key in sorted(pins.keys() | PROVIDERS | PLATFORM | TESTER | runtime):
        if key in EMPTY:
            data = pretty(EMPTY[key])
        elif key.startswith(("templates/cpp","templates/rust","templates/react")):
            data = read(REPO/'ide',key)
        elif key in ('templates/skills/psibase/SKILL.md','templates/skills/psibase/NATIVE.md'):
            data = read(REPO/'ide',key)
        elif key in REMOVE or key.startswith(('prepare-',BLOBS,'sdk/unit-assets/','templates/','examples/','test/','pass-tools/')):
            continue
        elif key == 'sdk/cpp/service.pack' and not RECUT:
            data = split(load(key))
            print('service.pack',digest(data),flush=True)
        elif key == GRAPH:
            data = graph
        elif key == 'sdk/cargo/prefetch.json':
            workspace = next(f['sha256'] for f in json.loads(graph)['files'] if f['path']=='/work/Cargo.toml')
            hints = {n for n in json.loads(load(key))}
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
    graph,blobs = graph_inputs(lambda path:load(path,True))
    local_names = json.loads(load(INPUTS,True))
    names = sorted({n for n in local_names if n not in REMOVE and n not in EMPTY and not n.startswith('sdk/unit-assets/')} | PROVIDERS | PLATFORM)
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
    subprocess.run(["node",REPO/"tools/check-platform.mjs",ide,unit],check=True)
    return indexes,meta,lock


def stage(cfg):
    os.umask(0o077)
    dest = cfg.out.resolve()
    dest.mkdir(parents=True)
    kit = dest/'kit'
    pins = dest/'pins'
    (pins/'native').mkdir(parents=True)
    indexes,meta,lock = materialize(cfg.input, cfg.cpp or cfg.input, kit)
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
    for name in list(records):
        if crate_of(name) in PLATFORM_CRATES:
            del records[name]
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
    p.add_argument('--out',required=True,type=Path)
    p.add_argument('--reuse',type=Path,help='Trusted previous output for unchanged Rust/C++ archives')
    p.add_argument('--write-pins',action='store_true')
    p.add_argument('--prior',help='the input is an installation of this commit of this repository')
    cfg=p.parse_args()
    if cfg.prior:
        PRIOR = subprocess.check_output(['git','rev-parse','--verify',cfg.prior+'^{commit}'],cwd=REPO,text=True).strip()
        RECUT = True
    stage(cfg)
