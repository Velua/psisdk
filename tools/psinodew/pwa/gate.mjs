// Controller only. Gate markers synchronize a separate, privileged test fixture.
// Never put the directory or admin socket in the PWA, URL or browser environment.
import {lstat,readFile,readdir,realpath,rename,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {join} from "node:path";
import assert from "node:assert/strict";

export async function prepareGate(path) {
    const gate=await realpath(path);
    assert((await lstat(gate)).isDirectory());
    const names=await readdir(gate);
    for (const name of ["offline-ready","offline-ready.tmp","go","failed"]) {
        assert(!names.includes(name),"Use a fresh gate directory for each run");
    }
    return async function offline(state,connected) {
        const {height,id,finalized,finalId,chain,consensus,producers}=state;
        const json=JSON.stringify({height,id,finalized,finalId,chain,consensus,producers});
        await writeFile(join(gate,"offline-ready.tmp"),json+"\n",{flag:"wx",mode:0o600});
        await rename(join(gate,"offline-ready.tmp"),join(gate,"offline-ready"));
        console.error("PWA verified offline. Waiting for producer fixture.");
        const deadline=Date.now()+900_000;
        while (connected() && Date.now()<deadline) {
            const names=await readdir(gate);
            if (names.includes("failed")) throw Error("Producer fixture failed");
            if (names.includes("go")) {
                const marker=join(gate,"go");
                const stat=await lstat(marker);
                assert(stat.isFile() && stat.size<=16_384,"Invalid gate marker");
                const value=JSON.parse(await readFile(marker,"utf8"));
                assert(Number.isSafeInteger(value.height) && value.height>finalized && value.height<=0xffffffff,
                    "Expected the activation height after our offline checkpoint");
                assert(Array.isArray(value.producers) && value.producers.length>0 &&
                    value.producers.every(n=>typeof n==="string" && n.length>0) &&
                    new Set(value.producers).size===value.producers.length,"Expected distinct producer names");
                const {height,producers,proposalBlock,proposalId}=value;
                if (proposalBlock===undefined && proposalId===undefined) return {height,producers};
                assert(Number.isSafeInteger(proposalBlock) && proposalBlock>finalized && proposalBlock<=height);
                assert.match(proposalId,/^[0-9a-f]{64}$/);
                assert.equal(parseInt(proposalId.slice(0,8),16),proposalBlock);
                return {height,producers,proposalBlock,proposalId};
            }
            await delay(250);
        }
        throw Error("Producer gate timed out or browser closed");
    };
}
