// Live-capture regression. Run through verify-merged.mjs --sandbox.
// The private keys are generated locally and never leave this process.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {newActor,signAction} from "../home/test-wallet.mjs";

const hex=s=>Buffer.from(s,"hex");
function request(w,account,target,body="",user,status=200) {
    const method=target==="/graphql"?"POST":"GET";
    const meta=Buffer.from(JSON.stringify({account,method,target,user,contentType:"application/graphql"}));
    const size=Buffer.alloc(4);
    size.writeUInt32LE(meta.length);
    const response=w(43,Buffer.concat([size,meta,Buffer.from(body)]));
    const split=4+response.readUInt32LE();
    const info=JSON.parse(response.subarray(4,split));
    assert.equal(info.status,status);
    const bytes=response.subarray(split);
    if(method==="GET") return bytes;
    assert.equal(info.compiled,true);
    assert.equal(info.contentType,"application/json");
    return JSON.parse(bytes);
}
function balance(w,token,who,as) {
    const query='{address(tokenId:'+token+',trustee:"'+who+'",beneficiary:"'+who+'",kind:0,tag:0){amount}}';
    return request(w,"tokens","/graphql",query,as);
}
function balances(w,token) {
    return ["alicebob","carolbob"].map(name=>balance(w,token,name,name).data.address.amount);
}
// Optional reproduction of Home's exact App Store card selection.
// Read the verified content cache only. No provider is contacted here.
function hydrate(w,root) {
    const cards=()=>request(w,"appstore","/graphql",
        '{apps(first:100,category:"",search:""){edges{node{account name line icon}} hasNextPage}}',
        "alicebob");
    const seen=new Set();
    let bytes=0;
    for (;;) {
        let answer;
        try { answer=cards(); }
        catch(e) {
            const cid=e.message.match(/^Missing verified chunk (bafkrei[a-z2-7]{52})$/)?.[1];
            if(!cid || seen.has(cid)) throw e;
            seen.add(cid);
            const leaf=readFileSync(join(root,cid));
            const mounted=w(49,leaf);
            assert.deepEqual(mounted,{cid,bytes:leaf.length});
            bytes+=leaf.length;
            continue;
        }
        assert.equal(answer.errors,undefined);
        assert.ok(answer.data.apps.edges.length>0);
        assert.deepEqual(cards(),answer);
        return {leaves:seen.size,bytes,cards:answer.data.apps.edges.length};
    }
}

export async function verifySandbox(w,reopen,native) {
    const a=await newActor(),b=await newActor();
    const keys=Buffer.from(JSON.stringify({alicebob:a.publicHex,carolbob:b.publicHex}));
    const rejected={};
    function fails(name,run,why) {
        assert.throws(run,e=>{
            rejected[name]=e.message;
            return !(e instanceof WebAssembly.RuntimeError)&&why.test(e.message);
        },name);
    }
    fails("push before fork",()=>w(45),/phase/);
    fails("unknown route",()=>request(w,"tokens","/invalid"),/route/);
    assert.equal(request(w,"tokens","/graphql","{headBlock}").data.headBlock,native.height);
    assert.equal(request(w,"accounts","/common/account-exists?name=alicebob").toString(),"false");
    assert.equal(request(w,"accounts","/common/account-exists?name=carolbob").toString(),"false");
    fails("same account key",()=>w(46,Buffer.from(JSON.stringify({alicebob:a.publicHex,carolbob:a.publicHex}))),/distinct/);
    assert.equal(w(38).serviceRoot,native.serviceRoot);

    const seed=w(46,keys);
    assert.equal(seed.base,native.id);
    assert.equal(seed.height,native.height+1);
    assert.equal(seed.sandbox,true);
    fails("repeat provisioning",()=>w(46,keys),/phase/);
    fails("publish local fork",()=>w(39),/private/);
    fails("resume verified sync",()=>w(8),/private/);
    assert.equal(request(w,"tokens","/common/checkers").toString("hex"),seed.checkersHex);
    assert.equal(request(w,"tokens","/common/tapos/head").toString("hex"),seed.taposHeadHex);
    for (const name of ["alicebob","carolbob"]) {
        const account=request(w,"accounts","/graphql",'{getAccount(accountName:"'+name+'"){accountNum authService}}');
        assert.equal(account.data.getAccount.authService,"auth-sig");
        const keys=request(w,"auth-sig","/graphql",'{account(name:"'+name+'"){active{key seq} owner{key seq}}}');
        assert.equal(keys.data.account.active.key,keys.data.account.owner.key);
    }
    const token=seed.tokenId;
    request(w,"branding","/pql-schema","",undefined,404);
    const seeded=w(48);
    fails("unnamed chunk",()=>w(49,Buffer.alloc(16,0xac)),/not the bytes of a chunk/);
    const cacheArg=process.argv.indexOf("--cid-cache");
    const cache=cacheArg<0 ? undefined : hydrate(w,process.argv[cacheArg+1]);
    assert.deepEqual(w(48),seeded);
    const before=balances(w,token);
    assert.deepEqual(before,["1000000","0"]);
    for(const viewer of [undefined,"carolbob"])
        assert.match(balance(w,token,"alicebob",viewer).errors[0].message,/permission denied/);

    const sign=(key,head,overrides={})=>signAction(key,{
        ...head,headId:head.blockId,...seed.sample,data:hex(seed.sample.data),...overrides
    });
    const signed=await sign(a,seed);
    const corrupt=signed.slice();
    corrupt[corrupt.length-1]^=1;
    fails("bad signature",()=>w(45,corrupt),/signature invalid/);
    const unrelated=await sign(a,seed,{method:1});
    fails("different method",()=>w(45,unrelated),/Tokens transfers/);
    const wrong=await sign(b,seed);
    fails("wrong signer",()=>w(45,wrong),/key|sign|auth|claim/i);
    assert.deepEqual(balances(w,token),before);
    const sent=w(45,signed);
    const journal=hex(sent.journalHex);
    fails("old reference",()=>w(45,signed),/private head/);
    fails("journal as new request",()=>w(45,journal),/one signed test/);
    const after=balances(w,token);
    assert.deepEqual(after,["990000","10000"]);
    const roots=w(48);
    assert.equal(roots.blockId,sent.blockId);
    assert.equal(roots.height,seed.height+1);

    const restored=reopen();
    assert.equal(restored(38).serviceRoot,native.serviceRoot);
    assert.equal(restored(46,keys).blockId,seed.blockId);
    fails("incomplete journal",()=>restored(47,signed),/one signed test/);
    const replay=restored(47,journal);
    assert.equal(replay.id,sent.id);
    assert.equal(replay.blockId,sent.blockId);
    assert.deepEqual(restored(48),roots);
    assert.deepEqual(balances(restored,token),after);
    // Signing for the restored private head still works.
    const continuation=restored(45,await sign(a,replay));
    assert.equal(continuation.height,roots.height+1);
    assert.deepEqual(balances(restored,token),["980000","20000"]);
    return {token,before,after,cache,roots,reloaded:true,continuedAt:continuation.height,
        transactionBytes:signed.length,journalBytes:journal.length,rejected};
}
