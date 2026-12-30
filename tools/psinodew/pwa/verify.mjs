// Stage the installed app and every file Chrome will use outside user document folders.
// Requires Node 22+, Playwright Core, Python 3, and the matching Chrome for Testing.
import {copyFile,cp,mkdir,mkdtemp,readFile,realpath,rm} from "node:fs/promises";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import {basename,dirname,join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {once} from "node:events";
import assert from "node:assert/strict";

const [bundle,output,option,input] = process.argv.slice(2);
assert(bundle && output && [undefined,"--launch-only","--real","--live"].includes(option),
    "node verify.mjs <packaged-directory> <report.json> [--launch-only | --real <native-directory> | --live http://127.0.0.1:PORT/]");
const live=option==="--live";
if (live) (await import("./local-network.mjs")).localOrigin(input);
const scriptDir = dirname(fileURLToPath(import.meta.url));
// Only this controller can invoke the native reader. None of its filesystem
// paths or node connection settings are passed to the staged browser runner.
const socket=process.env.PSINODEW_SOCKET;
const host=process.env.PSINODEW_HOST || "x-admin.psinodew.localhost";
const reader=process.env.PSINODEW_INSPECT || join(scriptDir,"../live/bridge.py");
if (live) assert(socket,"Set PSINODEW_SOCKET to the local node's Unix socket");
const gate=live && process.env.PSINODEW_GATE
    ? await (await import("./gate.mjs")).prepareGate(process.env.PSINODEW_GATE) : null;
const execute=promisify(execFile);
async function inspect(height) {
    const args=["-B",reader,"inspect","--socket",socket,"--host",host];
    if (height!==null) {
        assert(Number.isSafeInteger(height) && height>=2 && height<=0xffffffff);
        args.push("--header",String(height));
    }
    const {stdout}=await execute(process.env.PYTHON||"python3",args,{timeout:12_000});
    const {height:n,id,serviceRoot,nativeRoot}=JSON.parse(stdout);
    assert(Number.isSafeInteger(n) && n>=2 && (height===null || n===height));
    assert.match(id,/^[0-9a-f]{64}$/i);
    assert.equal(parseInt(id.slice(0,8),16),n);
    return {height:n,id:id.toLowerCase(),serviceRoot,nativeRoot};
}
const mac = process.platform === "darwin";
const pw = process.env.PW || "playwright-core";
const entry = await realpath(fileURLToPath(import.meta.resolve(pw)));
const {chromium} = await import(pw);
const scratch = await mkdtemp(join(mac?"/private/tmp":tmpdir(),"psinodew-check-"));

try {
    for (const folder of ["site","runner","tmp","home","runtime","input"]) {
        await mkdir(join(scratch,folder), {mode:0o700});
    }
    for (const file of ["index.html","manifest.webmanifest","sw.js","icon-192.png","icon-512.png"]) {
        await copyFile(join(bundle,file),join(scratch,"site",file));
    }
    const scripts=["serve.py","offline-check.mjs","rss.mjs"];
    if (live) scripts.push("local-network.mjs","live-check.mjs","committee.mjs");
    for (const file of scripts) {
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
    if (input) params.push(live ? input : "input");
    const stdio=["ignore","inherit","inherit"];
    if (live) stdio.push("ipc");
    const child=spawn(process.execPath,params,{cwd:scratch,env,stdio});
    if (live) child.on("message",async request=>{
        if (!["inspect","offline"].includes(request?.type)) return;
        if (!Number.isSafeInteger(request.seq)) return;
        const answer={seq:request.seq};
        try {
            answer.value=request.type==="inspect" ? await inspect(request.height)
                : gate ? await gate(request.state,()=>child.connected) : null;
        }
        catch (error) {
            console.error(request.type+" failed",error.message);
            answer.error=request.type+" failed";
        }
        if (child.connected) child.send(answer,()=>{});
    });
    const [code]=await once(child,"exit");
    assert.equal(code,0,"Installed-app test failed");
    await copyFile(join(scratch,"evidence.json"),resolve(output));
} finally {
    await rm(scratch,{recursive:true,force:true,maxRetries:5});
}
