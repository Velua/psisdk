// Test chain controller. Never import keys, contacts or accounts from a real chain.
// This module runs in the node worker. No page receives a signing handle.
const pub = {name:"ECDSA", namedCurve:"P-256"};
const sig = {name:"ECDSA", hash:"SHA-256"};
const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2,"0")).join("");
const bytes = (str,len) => {
    if(typeof str!=="string" || str.length!==2*len || !/^[a-f\d]+$/i.test(str)) throw Error("Invalid test network bytes");
    return Uint8Array.from(str.match(/../g), pair=>parseInt(pair,16));
};
const join = (...parts) => {
    const out = new Uint8Array(parts.reduce((n,b)=>n+b.length,0));
    let pos=0;
    for(const part of parts) {out.set(part,pos);pos+=part.length;}
    return out;
};
function le(value,size=4) {
    if(typeof value==="number" && !Number.isSafeInteger(value)) throw RangeError("Expected an exact integer");
    let n=BigInt(value);
    if(n<0n || n>=(1n<<BigInt(8*size))) throw RangeError("Integer out of bounds");
    return Uint8Array.from({length:size},(_,i)=>Number(n>>BigInt(i*8)&255n));
}
export async function newActor() {
    const pair=await crypto.subtle.generateKey(pub,false,["sign","verify"]);
    const spki=new Uint8Array(await crypto.subtle.exportKey("spki",pair.publicKey));
    return {publicHex:hex(spki),key:pair.privateKey};
}
// PSSZ list of Action. The same binary list travels from the checked
// Supervisor submission through the local worker to native Transact.
export function packActions(actions) {
    if(!Array.isArray(actions) || !actions.length) throw Error("Expected at least one action");
    let at=4*actions.length;
    for(const {data} of actions) {
        if(!(data instanceof Uint8Array)) throw Error("Expected action bytes");
        at+=32+data.length;
    }
    const packed=new Uint8Array(at);
    const view=new DataView(packed.buffer);
    at=4*actions.length;
    actions.forEach(({sender,service,method,data},i)=>{
        view.setUint32(4*i,at,true);
        packed.set(join(le(28),le(sender,8),le(service,8),le(method,8),le(28)),at);
        packed.set(data,at+32);
        at+=32+data.length;
    });
    return packed;
}

// Confirm every action belongs to the locally selected actor before
// signing the exact bytes approved in Supervisor. No implicit second signer.
function checkActions(list,actor) {
    if(list.length<36) return false;
    const view=new DataView(list.buffer,list.byteOffset,list.byteLength);
    const table=view.getUint32(0,true);
    if(!table || table%4 || table/4>list.length/36) return false;
    let at=table;
    for(let slot=0;slot<table;slot+=4) {
        const end=slot+4===table?list.length:view.getUint32(slot+4,true);
        if(end<at+32 || end>list.length || view.getUint32(at,true)!==28 ||
            view.getBigUint64(at+4,true)!==BigInt(actor) || view.getUint32(at+28,true)!==28) return false;
        at=end;
    }
    return true;
}

export async function signAction(actor,options) {
    return signActions(actor,{...options,actions:[options]});
}
export async function signActions(actor,{actions,...options}) {
    return signPacked(actor,options,packActions(actions));
}
async function signPacked(actor,{headId,headTime,refBlockIndex,checker,claimBudget},action) {
    if(!claimBudget || !headTime || !actor.key || actor.key.extractable)
        throw Error("Invalid local transaction");
    const head=bytes(headId,32);
    if(!head.some(Boolean)) throw Error("Empty block ID");
    const claim=join(le(4),le(36),bytes(checker,32),le(36),bytes(actor.publicHex,91));
    const header=join(le(BigInt(headTime)+8n,8),le(0,2),le(refBlockIndex,1),le(claimBudget,2));
    const trx=join(le(21),header,le(21),le(21+action.length),action,claim);
    const id=new Uint8Array(await crypto.subtle.digest("SHA-256",trx));
    const preimage=join(new TextEncoder().encode("psibase:transaction:v1"),head,id);
    const proof=new Uint8Array(await crypto.subtle.sign(sig,actor.key,preimage));
    if(proof.length!==64) throw Error("Expected a fixed-width P-256 signature");
    // Canonical low-S representation required by the native verifier.
    const order=0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const s=BigInt("0x"+hex(proof.subarray(32)));
    if(s>order/2n) proof.set(le(order-s,32).reverse(),32);
    return join(le(8),le(8),le(8+trx.length),trx,le(4),proof);
}
