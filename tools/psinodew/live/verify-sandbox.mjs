// Live-capture regression. Run through verify-merged.mjs --sandbox.
// The private keys are generated locally and never leave this process.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {brotliDecompressSync} from "node:zlib";
import {newActor,signAction} from "../home/test-wallet.mjs";

const hex=s=>Buffer.from(s,"hex");
function call(w,metadata,body="") {
    const meta=Buffer.from(JSON.stringify(metadata));
    const size=Buffer.alloc(4);
    size.writeUInt32LE(meta.length);
    const response=w(43,Buffer.concat([size,meta,Buffer.from(body)]));
    const split=4+response.readUInt32LE();
    const info=JSON.parse(response.subarray(4,split));
    return {info,bytes:response.subarray(split)};
}
function request(w,account,target,body="",user,status=200) {
    const method=target==="/graphql"?"POST":"GET";
    const {info,bytes}=call(w,{account,method,target,user,contentType:"application/graphql"},body);
    assert.equal(info.status,status);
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
    const run=fn=>{
        for (;;) {
            try {return fn();}
            catch(e) {
                const cid=e.message.match(/^Missing verified chunk (bafkrei[a-z2-7]{52})$/)?.[1];
                if(!cid || seen.has(cid)) throw e;
                seen.add(cid);
                const leaf=readFileSync(join(root,cid));
                const mounted=w(49,leaf);
                assert.deepEqual(mounted,{cid,bytes:leaf.length});
                bytes+=leaf.length;
            }
        }
    };
    const answer=run(cards);
    assert.equal(answer.errors,undefined);
    assert.ok(answer.data.apps.edges.length>0);
    assert.deepEqual(cards(),answer);
    const catalog={leaves:seen.size,bytes,cards:answer.data.apps.edges.length};
    // Compare the store's output to independent Files resolution and
    // a separate Brotli implementation. Never instantiate the signer.
    const {sites}=w(44,Buffer.from(JSON.stringify(["tokens","verify-384"])));
    const listings={};
    for(const [app,kind,path,type,limit] of [
        ["tokens","icon","/listing/appstore/img/icon.svg","image/svg+xml",3072],
        ["tokens","banner","/listing/appstore/img/banner.svg","image/svg+xml",6144],
        ["verify-384","signer","/signer.wasm","application/wasm",1<<20],
    ]){
        const file=sites[app].files.find(f=>f.path===path);
        assert.equal(file.chunks.length,1);
        assert.match(file.cid,/^bafkrei[a-z2-7]{52}$/);
        const raw=readFileSync(join(root,file.cid));
        const expected=file.encoding==="br"?brotliDecompressSync(raw,{maxOutputLength:limit}):raw;
        const ask={account:"appstore",method:"GET",target:"/listing/"+app+"/"+kind};
        const res=run(()=>call(w,ask));
        assert.equal(res.info.status,200,ask.target);
        assert.equal(res.info.contentType,type);
        assert.ok(res.bytes.equals(expected),ask.target);
        const headers=res.info.headers;
        assert.equal(headers.ETag,'"'+file.cid+'"');
        assert.equal(headers["Cache-Control"],"no-cache");
        assert.equal(headers["X-Content-Type-Options"],"nosniff");
        assert.match(headers["Content-Security-Policy"],/sandbox; default-src 'none'/);
        const unchanged=call(w,{...ask,ifNoneMatch:"W/"+headers.ETag});
        assert.equal(unchanged.info.status,304);
        assert.equal(unchanged.bytes.length,0);
        // A proxy has no access to the app's active content. The only SVG
        // exception comes from a real browser image request.
        const proxied={...ask,via:"home"};
        assert.equal(call(w,proxied).info.status,403);
        const image=call(w,{...proxied,picture:true});
        if(type==="image/svg+xml"){
            assert.equal(image.info.status,200);
            assert.equal(image.info.headers.Vary,"Sec-Fetch-Dest");
            assert.equal(image.info.headers["Content-Security-Policy"],"sandbox; default-src 'none'");
            assert.equal(image.info.headers["X-Content-Type-Options"],"nosniff");
            assert.ok(image.bytes.equals(expected));
        } else assert.equal(image.info.status,403);
        listings[ask.target]={bytes:res.bytes.length,storedBytes:raw.length,cid:file.cid};
    }
    for(const path of ["tokens/shot/1","tokens/shot/6","tokens/signer","alicebob/icon",
                        "tokens/shot/7","tokens/shot/01","tokens/icon/extra","tokens/secret"])
        run(()=>request(w,"appstore","/listing/"+path,"",undefined,404));
    // Unknown targets and unsupported site encodings are handled by
    // each registered guest. Neither path invokes the App Store.
    run(()=>request(w,"tokens","/invalid","",undefined,406));
    run(()=>request(w,"tokens","/listing/tokens/icon","",undefined,406));
    run(()=>request(w,"branding","/network_logo","",undefined,404));
    return {...catalog,listings};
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
    const schema=call(w,{account:"transact",method:"GET",target:"/pql-schema",via:"home"});
    assert.equal(schema.info.status,200);
    assert.equal(schema.info.headers["Content-Disposition"],"attachment");
    assert.equal(schema.info.contentType,"application/octet-stream");
    assert.ok(schema.bytes.length>0);
    const icon={method:"GET",account:"appstore",target:"/listing/tokens/icon"};
    fails("node local",()=>call(w,{...icon,account:"x-http"}),/account/);
    fails("common proxy",()=>call(w,{...icon,target:"/common/chainid",via:"home"}),/proxy/);
    fails("listing POST",()=>call(w,{...icon,method:"POST"}),/route/);
    fails("listing header",()=>call(w,{...icon,ifNoneMatch:"x\ny"}),/header/);
    for(const target of ["/listing/tokens/../icon","/listing/%74okens/icon","//example.test",
                         "/%2e%2e","/common/set-host-cookie","/_node/info","/native/admin",
                         "/proxy/home/icon","/.well-known/apps","/push_transaction","/login",
                         "/sandbox/reset","/test%2fpath","/a\\b","/events","/sync"])
        fails("invalid "+target,()=>call(w,{...icon,target}),/route/);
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

    const query='{address(tokenId:'+token+',trustee:"alicebob",beneficiary:"alicebob",kind:0,tag:0){amount}}';
    const proxied=call(w,{method:"POST",account:"tokens",target:"/graphql",user:"alicebob",via:"home"},query);
    assert.match(JSON.parse(proxied.bytes).errors[0].message,/permission denied/);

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
    const events=(w,user,blockId=sent.blockId)=>w(50,Buffer.from(JSON.stringify({user,blockId})));
    const [anon,alice,carol]=[undefined,"alicebob","carolbob"].map(user=>events(w,user));
    assert.deepEqual(anon.events,sent.events);
    assert.deepEqual(anon.eventServices,["transact"]);
    assert.equal(anon.events.length,1);
    assert.ok(anon.events[0].includes(sent.blockId));
    for(const visitor of [anon,alice,carol]){
        assert.equal(visitor.blockId,sent.blockId);
        assert.equal(visitor.height,sent.height);
        assert.equal(visitor.headTime,sent.headTime);
        assert.equal(visitor.events.at(-1),anon.events[0]);
    }
    assert.deepEqual(alice.eventServices,["tokens","transact"]);
    assert.deepEqual(carol.eventServices,alice.eventServices);
    assert.equal(alice.events.length,3);
    assert.equal(carol.events.length,2);
    assert.equal(alice.events[0],carol.events[0]);
    assert.ok(!carol.events.includes(alice.events[1]));
    fails("stale event cursor",()=>events(w,"alicebob",seed.blockId),/Stale event/);
    fails("unknown visitor",()=>events(w,"prod"),/Unknown test visitor/);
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
    assert.deepEqual(events(restored),anon);
    assert.deepEqual(events(restored,"alicebob"),alice);
    assert.deepEqual(events(restored,"carolbob"),carol);
    assert.deepEqual(balances(restored,token),after);
    // Signing for the restored private head still works.
    const continuation=restored(45,await sign(a,replay));
    assert.equal(continuation.height,roots.height+1);
    fails("expired event cursor",()=>events(restored,"alicebob"),/Stale event/);
    assert.deepEqual(balances(restored,token),["980000","20000"]);
    return {token,before,after,cache,roots,reloaded:true,continuedAt:continuation.height,
        eventCounts:{public:anon.events.length,from:alice.events.length,to:carol.events.length},
        transactionBytes:signed.length,journalBytes:journal.length,rejected};
}
