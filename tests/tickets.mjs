// Exercise both implementations without a chain or signing authority.
import {mkdir,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const [source,dest,workers='2']=process.argv.slice(2);
if(!source||!dest)throw Error('node tests/tickets.mjs FULL_SDK_WITH_CLPSI NEW_DIRECTORY [jobs]');
const kit=resolve(source),sdk=join(kit,'ide'),out=resolve(dest);
const load=file=>import(pathToFileURL(join(sdk,file)).href);
const {readTree,createTree}=await load('host.mjs');
const {selectImplementation}=await load('app-view.mjs');
const {fullTree,pack}=await load('test/tickets-benchmark-files.mjs');
const env={...process.env,CLPSI_HOME:join(out,'profile'),PSIDE_CACHE_DIR:join(out,'cache')};
const run=(...args)=>execFileSync(join(kit,'psidk'),args,{env,encoding:'utf8'});
await mkdir(out);
for(const lang of ['rust','cpp']){
 const project=join(out,lang+'-source'),release=join(out,lang);
 const files=await readTree(join(sdk,'examples/tickets'));
 selectImplementation(files,lang);
 await createTree(project,files);
 const log=run('build',project,'--out',release,'--clean','-j',workers);
 await writeFile(join(out,lang+'.log'),log);
 assert.match(log,/Cache  Clean build/);
 const report=run('verify',release,'--report','json','-j',workers);
 await writeFile(join(out,lang+'.json'),report);
 JSON.parse(report);
 const built=await fullTree(release);
 const archive=await pack(sdk,built);
 await writeFile(join(out,lang+'.zip'),archive);
 console.log(JSON.stringify({lang,files:built.size,release:log.match(/Release ([a-f0-9]{64})/)[1],
    zip:createHash('sha256').update(archive).digest('hex')}));
}
execFileSync(process.execPath,[join(sdk,'test/tickets-parity.mjs'),join(out,'rust'),join(out,'cpp')],{env,stdio:'inherit'});
