// Stage the actual PsiDE editor from a verified, complete, clean install.
// No native CLI, account credentials, signing bridge or release uploads.
import {cp, readFile, writeFile, mkdir, readdir, lstat, rename, rm, mkdtemp} from 'node:fs/promises';
import {join, resolve, dirname, basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';

const [source, output, ...rest] = process.argv.slice(2);
if (!source || !output || (rest.length && (rest[0]!=='--psinodew' || rest.length!==2)))
  throw Error('node tools/stage-pages.mjs FULL_INSTALL NEW_OUTPUT [--psinodew HOME_ORIGIN]');
const home=rest.length ? new URL(rest[1]) : null;
if (home && (home.origin!==rest[1] || !/^home[.][a-z0-9.-]+$/.test(home.hostname) ||
    !(home.protocol==='https:' || (home.protocol==='http:' && home.hostname.endsWith('.localhost')))))
  throw Error('Use the HTTPS Home origin of an isolated test network or HTTP on *.localhost');
const kit = resolve(source);
const editor = join(kit, 'ide');
const out = resolve(output);
if (await lstat(out).catch(e => { if (e.code !== 'ENOENT') throw e; })) throw Error('Choose a new destination');
execFileSync(process.execPath, ['source-setup.mjs', '--check'], {cwd: editor, stdio: 'inherit'});
const {siteSources} = await import(pathToFileURL(join(editor,'site-sources.mjs')));
const pins = JSON.parse(await readFile(join(editor, 'source-setup.json'),'utf8')).files;
await mkdir(dirname(out), {recursive:true});
const tmp = await mkdtemp(join(dirname(out),'.stage-'));
try {
  const copy = async (from, rel) => {
    const target = join(tmp,rel);
    await mkdir(dirname(target),{recursive:true});
    await cp(join(from,rel),target,{recursive:true,force:false,errorOnExist:true});
  };
  for (const file of new Set(siteSources)) await copy(editor, file);
  for (const file of Object.keys(pins).filter(f=>f.startsWith('sdk/'))) await copy(editor, file);
  for (const folder of ['examples','templates']) await copy(editor,folder);
  for (const entry of ['LICENSE','NOTICE.md','notices']) await copy(kit,entry);
  await writeFile(join(tmp,'target.json'),'null\n');
  await writeFile(join(tmp,'.nojekyll'),'');
  const index = join(tmp,'index.html');
  const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' data:; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' data:; frame-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'";
  const meta = '<meta http-equiv="Content-Security-Policy" content="'+csp+'">';
  let html=(await readFile(index,'utf8')).replace('<head>','<head>\n    '+meta);
  if (home) {
    // Deployment configuration belongs to this site. Never accept a node
    // address from an imported project, a preview frame or a query parameter.
    const slot='<div id="test-checks">';
    if (!html.includes(slot)) throw Error('The installed IDE lacks the Tests panel');
    const card='<aside style="padding:16px 20px;border-top:1px solid #80808050;font-size:15px">'+
      '<strong>Browser test network</strong>'+
      '<p style="margin:6px 0 10px">Install apps, switch between two test accounts and submit transactions offline.</p>'+
      '<a style="color:inherit;font-weight:600;text-underline-offset:3px" rel="noopener noreferrer" target="_blank" href="'+
      home.origin+'/_node/install">Open test network</a></aside>';
    html=html.replace(slot,card+slot);
  }
  await writeFile(index,html);
  let total = 0, count = 0, largest = 0;
  for (const rel of await readdir(tmp,{recursive:true})) {
    const stat = await lstat(join(tmp,rel));
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || /^(bin|\.git)$/.test(basename(rel)))
      throw Error('Unexpected site entry '+rel);
    total += stat.size;
    largest = Math.max(largest,stat.size);
    count++;
  }
  if (total >= 1_000_000_000)
    throw Error('Static site exceeds staging budget');
  await rename(tmp,out);
  console.log(JSON.stringify({files:count,bytes:total,largest}));
} catch(e) {
  await rm(tmp,{recursive:true,force:true});
  throw e;
}
