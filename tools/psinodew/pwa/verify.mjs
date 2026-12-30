// Stage the installed app and every file Chrome will use outside user document folders.
// Requires Node 22+, Playwright Core, Python 3, and the matching Chrome for Testing.
import {copyFile,cp,mkdir,mkdtemp,readFile,realpath,rm} from "node:fs/promises";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {basename,dirname,join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {once} from "node:events";
import assert from "node:assert/strict";

const [bundle,output,option,input] = process.argv.slice(2);
assert(bundle && output && [undefined,"--launch-only","--real"].includes(option),
    "node verify.mjs <packaged-directory> <report.json> [--launch-only | --real <native-directory>]");
const scriptDir = dirname(fileURLToPath(import.meta.url));
const mac = process.platform === "darwin";
const scratch = await mkdtemp(join(mac?"/private/tmp":tmpdir(),"psinodew-check-"));
const pw = process.env.PW || "playwright-core";
const entry = await realpath(fileURLToPath(import.meta.resolve(pw)));
const {chromium} = await import(pw);

try {
    for (const folder of ["site","runner","tmp","home","runtime","input"]) {
        await mkdir(join(scratch,folder), {mode:0o700});
    }
    for (const file of ["index.html","manifest.webmanifest","sw.js","icon-192.png","icon-512.png"]) {
        await copyFile(join(bundle,file),join(scratch,"site",file));
    }
    for (const file of ["serve.py","offline-check.mjs","rss.mjs"]) {
        await copyFile(join(scriptDir,file),join(scratch,"runner",file));
    }
    if (option==="--real") {
        const index = JSON.parse(await readFile(join(input,"index.json"),"utf8"));
        const files = index.blocks.flatMap(b=>[b.header,b.block,b.delta]).filter(Boolean);
        await copyFile(join(input,"index.json"),join(scratch,"input/index.json"));
        for (const file of new Set(files)) {
            assert(/^\d{8,10}\.(header|delta|pssz)$/.test(file));
            await copyFile(join(input,file),join(scratch,"input",file));
        }
    }
    const pwDir=dirname(entry);
    assert.equal(JSON.parse(await readFile(join(pwDir,"package.json"),"utf8")).name,"playwright-core");
    await cp(pwDir,join(scratch,"playwright-core"),{recursive:true,verbatimSymlinks:true});
    const binary=process.env.CHROME || chromium.executablePath();
    let chrome=binary;
    if (mac) {
        const app=dirname(dirname(dirname(binary)));
        assert.equal(basename(app),"Google Chrome for Testing.app","Use only a disposable Chrome for Testing");
        const copy=join(scratch,basename(app));
        await cp(app,copy,{recursive:true,verbatimSymlinks:true});
        chrome=join(copy,"Contents","MacOS",basename(binary));
    }
    const home=join(scratch,"home"), tmp=join(scratch,"tmp");
    const env={
        HOME:home,CFFIXED_USER_HOME:home,PWD:scratch,TMPDIR:tmp,TEMP:tmp,TMP:tmp,
        XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home,XDG_RUNTIME_DIR:join(scratch,"runtime"),
        PATH:mac?"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin":process.env.PATH,
        LANG:"en_US.UTF-8",CHROME:chrome,PW:join(scratch,"playwright-core",basename(entry)),
        PYTHON:process.env.PYTHON || "python3",
    };
    const params=["runner/offline-check.mjs","site","evidence.json"];
    if (option) params.push(option);
    if (input) params.push("input");
    const child=spawn(process.execPath,params,{cwd:scratch,env,stdio:["ignore","inherit","inherit"]});
    const [code]=await once(child,"exit");
    assert.equal(code,0,"Installed-app test failed");
    await copyFile(join(scratch,"evidence.json"),resolve(output));
} finally {
    await rm(scratch,{recursive:true,force:true,maxRetries:5});
}
