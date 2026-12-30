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
// A single test action and a single key claim. Follows Common API's transaction-bytes.ts.
export async function signAction(actor,{headId,headTime,refBlockIndex,checker,claimBudget,sender,service,method,data}) {
    if(!(data instanceof Uint8Array) || !claimBudget || !headTime || !actor.key || actor.key.extractable)
        throw Error("Invalid local transaction");
    const head=bytes(headId,32);
    if(!head.some(Boolean)) throw Error("Empty block ID");
    const action=join(le(4),le(28),le(sender,8),le(service,8),le(method,8),le(28),data);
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
