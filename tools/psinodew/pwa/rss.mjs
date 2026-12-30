// On macOS and Linux, ps reports renderer process resident memory in KiB.
// Use a browser trace to tie the page and its dedicated replay worker to that PID.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import assert from "node:assert/strict";
const exec = promisify(execFile);

async function tracing(browserCDP, run) {
    const marks = [];
    const receive = ({value}) => {
        for (const item of value) {
            if (item.name.startsWith("psinodew-rss.")) marks.push(item);
        }
    };
    browserCDP.on("Tracing.dataCollected", receive);
    await browserCDP.send("Tracing.start", {categories:"blink.user_timing", transferMode:"ReportEvents"});
    try {
        await run();
    } finally {
        const done = once(browserCDP, "Tracing.tracingComplete");
        await browserCDP.send("Tracing.end");
        await done;
        browserCDP.removeListener("Tracing.dataCollected",receive);
    }
    return marks;
}

export async function sampleReplayRSS(browserCDP, page, run) {
    if (process.platform !== "darwin" && process.platform !== "linux") {
        await run();
        return {unavailable:"RSS sampling requires ps on macOS or Linux"};
    }
    const pageMarks = await tracing(browserCDP,()=>page.evaluate(()=>{performance.mark("psinodew-rss.page");}));
    const pid = pageMarks.find(x=>x.name==="psinodew-rss.page")?.pid;
    assert(Number.isSafeInteger(pid) && pid > 1, "No local renderer found for memory sampling");
    const {processInfo} = await browserCDP.send("SystemInfo.getProcessInfo");
    assert(processInfo.some(x=>x.id===pid && x.type==="renderer"), "Page is outside the test browser");
    const samples = [];
    async function sample() {
        const {stdout} = await exec("ps",["-o","rss=","-p",String(pid)]);
        const bytes = Number(stdout.trim())*1024;
        assert(Number.isSafeInteger(bytes) && bytes > 0);
        samples.push(bytes);
    }
    const workerMark = worker => {
        if (worker.url().startsWith("blob:")) {
            worker.evaluate(()=>{performance.mark("psinodew-rss.worker");}).catch(()=>{});
        }
    };
    const marks = await tracing(browserCDP,async()=>{
        page.on("worker",workerMark);
        await sample();
        let pending, failure;
        const timer = setInterval(()=>{
            if (!pending && !failure) pending = sample().catch(e=>{failure=e;}).finally(()=>{pending=undefined;});
        },40);
        try {
            await run();
        } finally {
            page.removeListener("worker",workerMark);
            clearInterval(timer);
            await pending;
            if (failure) throw failure;
            await sample();
        }
    });
    const before = samples[0], peak = Math.max(...samples);
    const worker = marks.find(x=>x.name==="psinodew-rss.worker");
    return {
        scope:"PWA renderer including the page",
        workerInRenderer:worker ? worker.pid===pid : null,
        beforeBytes:before, peakBytes:peak, increaseBytes:peak-before, finalBytes:samples.at(-1),
        samples:samples.length, sampleIntervalMs:40,
    };
}
