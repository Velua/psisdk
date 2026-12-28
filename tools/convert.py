#!/usr/bin/env python3
"""One-time review converter. Python 3.11+, no dependencies. Never a build input.
Use python3 convert.py BEFORE AFTER REVIEW on a clean checkout. AFTER must not exist.
BEFORE is read-only. Review gaps.json before applying ANY changes.
"""
import json, shutil, sys, tomllib, os, re
from pathlib import Path
def q(v): return json.dumps(v,ensure_ascii=False)
def save(p,obj):p.write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n')
def load(p):return json.loads(p.read_text())
DEFAULT=dict(zip("default-src script-src style-src img-src font-src connect-src frame-src frame-ancestors base-uri form-action object-src".split(),
    ["'self'","'self'","'self' 'unsafe-inline'","'self' data:","'self'","'self'","supervisor.{{root}} vault.{{root}}","'self' home.{{root}}","'none'","'self'","'none'"]))
def checked(root,name):
    target=(root/name).resolve()
    if not target.is_relative_to(root.resolve()):raise ValueError(name)
    return target
def cargo(root,units,record):
    roots={u['name']:u['root'] for u in units}
    for u in units:
        d=checked(root,u['root'])
        assert (d/'src/lib.rs').is_file(), d
        f=d/'Cargo.toml'
        if f.exists():
            pkg=tomllib.loads(f.read_text())
            spelling=lambda keys:{x.replace('-','_') for x in keys}
            delta=spelling(u['dependencies'])^spelling(pkg.get('dependencies',{}))
            if delta or pkg.get('package',{}).get('name')!=u['name']:
                record['cargoConflicts'][u['root']]={'unit':u,'existingName':pkg.get('package',{}).get('name'),'differentDependencies':sorted(delta)}
            continue
        lines=['[package]',f'name = {q(u["name"])}','version = "0.0.0"','edition = "2021"','publish = false','','[lib]','path = "src/lib.rs"',
               'crate-type = '+('["rlib"]' if u['role']=='library' else '["cdylib", "rlib"]')]
        if u['dependencies']:lines+=['','[dependencies]']
        for name in u['dependencies']:
            if not re.fullmatch('[a-z0-9_-]+',name): raise ValueError(name)
            value=('{ path = '+q(os.path.relpath(checked(root,roots[name]),d))+' }' if name in roots else '"*"')
            lines.append(name+' = '+value)
        f.write_text('\n'.join(lines)+'\n')
        tomllib.loads(f.read_text())
        record['added'].append(str(f.relative_to(root.resolve())))
def convert(d):
    p=load(d/'pside.json')
    mp=d/'psibase.json'
    if not mp.exists():mp=d/'release/psibase.json'
    a=load(mp)
    assert not (d/'app.toml').exists()
    issues={}
    r=dict(added=[],cargoConflicts={},review=issues)
    lines=['account = '+q(a['account'])]
    parts={}
    units=p.get('units',[])
    for u in units:
        role=u['role']
        if role=='library':continue
        if role in ('worker','verify'):
            issues['units.'+role]=u
            continue
        if role=='index':role='index.1'
        assert role in ('service','query','index.1','plugin','cli','validate','nodelocal') and role not in parts
        parts[role]=u['root']
    net=p.get('network',{})
    if 'cpp' in net:
        svc,query=net['cpp']
        assert Path(svc).stem==a['account'].capitalize() and Path(query).stem=='R'+Path(svc).stem
        parts.update(service=svc,query=query)
    allunits={u['root']:u for u in units}
    for comp in net.get('companions',[]):
        for u in comp['units']:
            assert allunits.setdefault(u['root'],u)==u
    cargo(d,list(allunits.values()),r)
    if p.get('selfHost') or p.get('components'):
        options={'service':'service','query':'query-service','plugin':'client-plugin','cli':'cli-view','validate':'verify'}
        for role,src in options.items():
            if (d/src/'Cargo.toml').exists():parts[role]=src
        if p.get('implementation')=='cpp':
            parts['service']=next(x['source'] for x in p['components'] if x['role']=='service' and x['language']=='cpp')
    usual=dict(service='service',query='query',plugin='client-plugin',cli='cli',validate='validate',nodelocal='nodelocal')
    for kind,src in parts.items():
        lines+=['',f'[{kind}]']
        if usual.get(kind)!=src: lines+=['source = '+q(src)]
    r['parts']=parts
    for key in p:
        if key in ('format','cargo','name','entry','implementation','units'):continue
        if key=='web' and not p[key]:continue
        if key=='network':
            for k,v in net.items():
                if k!='cpp': issues['network.'+k]=v
        else:issues[key]=p[key]
    for key in set(a)-{'account','site','dependencies','code'}:issues['manifest.'+key]=a[key]
    if a.get('code'):r['previousCode']=a['code']
    lines+=['','[pages]']
    if (d/'site').is_dir():lines+=['source = "site"']
    if not p['entry'].startswith('site/'):lines+=['entry = '+q(p['entry'])]
    else: assert checked(d,p['entry']).is_file()
    if a['site'].get('single-page'):lines+=['single-page = true']
    old={}
    for piece in a['site']['content-policy'].split(';'):
        if not piece.strip():continue
        key,_,val=piece.strip().partition(' ')
        assert key not in old and re.fullmatch('[a-z0-9-]+',key),key
        old[key]=val
    if DEFAULT.keys()-old.keys():issues['missingPolicyDirectives']=sorted(DEFAULT.keys()-old.keys())
    # Preserve effective restrictions instead of enabling broader kit defaults.
    for key in DEFAULT.keys()-old.keys():
        if key not in ('font-src','frame-src','img-src','connect-src'):
            raise ValueError('Cannot preserve absent policy '+key)
        old[key] = old.get('child-src',old['default-src']) if key=='frame-src' else old['default-src']
    diff={k:old[k] for k in [*DEFAULT,*sorted(old.keys()-DEFAULT.keys())] if DEFAULT.get(k)!=old[k]}
    if diff:lines+=['','[pages.policy]']+[f'{k} = {q(v)}' for k,v in diff.items()]
    for f in ['site/_csp','site/_spa','ui/_csp','ui/_spa','release/site/_csp','release/site/_spa']:
        if (d/f).exists():
            if f.endswith('_csp') and (d/f).read_text().strip()!=a['site']['content-policy'].strip():issues[f]=(d/f).read_text()
            (d/f).unlink()
    auto={'ipfs'}
    if 'query' in parts:auto.add('http')
    if set(parts)-{'cli','plugin','nodelocal'}:auto.add('setcode')
    deps=[]
    for k,v in a.get('dependencies',{}).items():
        if k in auto:issues['automatic.'+k]=v
        else:deps.append(q(k)+' = '+q(v['reason']))
    if deps:lines+=['','[dependencies]']+deps
    if mp.parent!=d:
        for f in ('profile.json','terms-of-service.md','appstore'):
            src=mp.parent/f
            if src.exists():
                assert not (d/f).exists()
                src.rename(d/f)
    f=d/'app.toml'
    f.write_text('\n'.join(lines)+'\n')
    tomllib.loads(f.read_text())
    mp.unlink()
    (d/'pside.json').unlink()
    # A conversion is a new project. Preserve the old lock for review and
    # leave the new checkout ready for psidk lock, which never overwrites.
    for name in ('pside.lock','build-profiles.json'):
        old=d/name
        if old.is_file():
            r[name]=load(old)
            old.unlink()
    for rel in ('release/site','release'):
        folder=d/rel
        if folder.is_dir() and not any(folder.iterdir()):folder.rmdir()
    return r
def run(src,dst,report):
    if dst.exists() or dst.resolve().is_relative_to(src.resolve()):raise ValueError('Choose a new sibling directory for the conversion.')
    if report.exists() or report.resolve().is_relative_to(src.resolve()) or report.resolve().is_relative_to(dst.resolve()):
        raise ValueError('Choose a new review directory outside both projects.')
    if any(p.is_symlink() for p in src.rglob('*')):raise ValueError('Only plain source files supported')
    desc=sorted(p.relative_to(src) for p in src.rglob('pside.json') if '.git' not in p.relative_to(src).parts)
    if not desc:raise ValueError('No legacy descriptions found')
    shutil.copytree(src,dst,ignore=shutil.ignore_patterns('.git'))
    results={}
    for path in desc:
        f=dst/path
        if path.parent.name=='tests':
            settings=f.with_name("suite.json")
            if settings.exists():raise ValueError("Refusing to overwrite "+str(settings))
            f.rename(settings)
            results[str(path.parent)]={"renamed":"suite.json"}
        else: results[str(path.parent)]=convert(f.parent)
    # Keep wizard inventories aligned. A separately pinned Tickets download
    # is updated by the SDK owner when its new Git tree is published.
    for path in desc:
        folder=(dst/path).parent
        if folder.parent.name not in ('examples','templates'):continue
        paths=sorted(str(x.relative_to(folder)) for x in folder.rglob('*') if x.is_file())
        if folder.parent.name=='templates':
            loc=folder.with_suffix('.json')
            if loc.is_file():save(loc,paths)
        else:
            index=folder.parent/'index.json'
            if index.exists():
                items=load(index)
                for row in items:
                    if row.get('folder')==folder.name:row['files']=paths
                save(index,items)
    report.mkdir(exist_ok=True,parents=True)
    save(report/'gaps.json',results)
    print('Review dependencies, old locks and unmapped settings in',report/'gaps.json')
    print('Use psidk lock in each converted project before building.')
if __name__=='__main__':
    if len(sys.argv)!=4:sys.exit(__doc__)
    run(*map(Path,sys.argv[1:]))
