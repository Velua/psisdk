// The test origin never asks a Vault for a user or a key. These lists come
// from the worker's verified site catalog, not the page requesting a channel.
interface Session {
    user:string;
    accounts:string[];
    height:number;
    token:string;
    hostApps:string[];
    providers:string[];
}

export async function session():Promise<Session> {
    const res=await fetch("/sandbox/session",{cache:"no-store",credentials:"omit",redirect:"error"});
    if(!res.ok) throw Error("Test network unavailable");
    const state=await res.json();
    if(!Array.isArray(state?.hostApps)||!Array.isArray(state.providers))
        throw Error("Missing verified test network apps");
    return state;
}

// Only Home has an account picker. Other pages see just this test actor.
export async function readSession(app:string) {
    const {user,accounts,hostApps}=await session();
    if(!hostApps.includes(app)) return {ok:true,session:{user:null,accounts:[]}};
    return {ok:true,session:{user,accounts:app==="home"?accounts:[user]}};
}

import type {Checked,HostTransaction} from "psibase-host/consent";
import {accountNumber} from "psibase-codec";
import {packActions} from "./test-wallet.mjs";

function answer(hex:string) {
    if(typeof hex!=="string"||hex.length%2||!/^[a-f\d]*$/i.test(hex))throw Error("Malformed local action result");
    const bytes=new Uint8Array(hex.length/2);
    for(let i=0;i<bytes.length;++i)bytes[i]=parseInt(hex.slice(i*2,i*2+2),16);
    return bytes;
}

// Called only at the pinned Supervisor's signing door. The broker and the
// frame have each run checkSubmit. Sign the latter's exact actions in order,
// never a transaction supplied by a page. The worker checks each sender and
// this session's token again in its serial write queue before signing.
export async function submitChecked(state:Session,user:string,transaction:HostTransaction,
                                    told:string|null|undefined,checked:Checked|undefined) {
    if(!state.token||user!==state.user)
        throw Error("not-signed-in: the account changed. Please try again.");
    if(told!==undefined)
        throw Error("Roles require a separate signing flow on this test network.");
    if(!checked||transaction.confirm||!checked.actions.length||checked.actions.length!==transaction.actions.length)
        throw Error("declined: the local transaction was not authorized.");
    // A plugin's evidence adds claims and proofs to a transaction. Do not
    // silently discard it or sign it as an ordinary single-key request.
    if(checked.evidence.length||transaction.evidence?.length)
        throw Error("This test network cannot submit extra claims yet.");
    const sender=accountNumber(user);
    if(!sender||checked.actions.some(a=>a.sender!==sender))throw Error("Unexpected action sender");
    const body=packActions(checked.actions);
    const res=await fetch("/sandbox/submit",{
        method:"POST",credentials:"omit",cache:"no-store",redirect:"error",
        headers:{"Content-Type":"application/octet-stream","X-Test-Actor":user,
            Authorization:"Bearer "+state.token},body
    });
    if(!res.ok)throw Error((await res.text()).slice(0,512));
    const {blockId,height,answers}=await res.json();
    if(!Number.isInteger(height)||height<=0||typeof blockId!=="string"||!/^[\da-f]{64}$/i.test(blockId))
        throw Error("Invalid local transaction receipt");
    if(!Array.isArray(answers)||answers.length!==checked.actions.length)
        throw Error("Missing local action results");
    return {blockId,height,answers:answers.map(answer)};
}
