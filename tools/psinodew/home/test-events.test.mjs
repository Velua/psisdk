// Run with PSIBASE_SOURCE=<checkout> [NODE_MODULES=<dir>] node --test test-events.test.mjs
// Compile the in-process adapter against the same Supervisor socket and
// PSIO codecs as the browser. No server, browser, secret or test build needed.
import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {dirname,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {setTimeout as delay} from "node:timers/promises";

const here=dirname(fileURLToPath(import.meta.url));
const modules=process.env.NODE_MODULES;
const pin=process.env.PSIBASE_SOURCE;
if(!pin)throw Error("Set PSIBASE_SOURCE to the pinned Psibase checkout");
const esbuild=createRequire(import.meta.url)(modules?resolve(modules,"esbuild"):"esbuild");
const bundle=await esbuild.build({
    write:false,platform:"node",bundle:true,format:"esm",
    stdin:{resolveDir:here,contents:`
        export {LocalEvents,committed} from "./test-events";
        export {readSession,submitChecked} from "./test-session";
        export {checkSubmit} from "psibase-host/consent";
        export {packTransaction,packSetAppPath,methodNumber} from "psibase-host/transaction";
        export {appOf} from "psibase-host/origin";
        export {accountNumber} from "psibase-codec";
        export {createEventSocket} from "psibase-host/events";
        export {socketCodec,UiEventBody,BlockEvent,BLOCK_EVENT_BIT,eventOf} from "psibase-host/codec";
    `},
    alias:{
        "psibase-codec":resolve(pin,"packages/shared-ui/lib/account-codec.ts"),
        "psibase-host":resolve(pin,"packages/user/Supervisor/ui/src/host")
    },
    plugins:[{name:"local-transport-test",setup(build){
        // Isolate the transport from the unrelated plugin VM dependencies.
        build.onResolve({filter:/^psibase-host\/deps$/},()=>({path:"deps",namespace:"unused"}));
        build.onLoad({filter:/.*/,namespace:"unused"},()=>({contents:"export function makeDeps(){throw Error()}"}));
        build.onLoad({filter:/\/host\/codec\.ts$/},({path})=>({loader:"ts",
            contents:readFileSync(path,"utf8")+"\nexport {EventSocketRequest,EventSocketMessage,UiEventBody,BlockEvent};"}));
    }}]
});
const sdk=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const {LocalEvents,committed,readSession,submitChecked,checkSubmit,packTransaction,packSetAppPath,methodNumber,appOf,accountNumber,
    createEventSocket,socketCodec,
    UiEventBody,BlockEvent,BLOCK_EVENT_BIT,eventOf}=sdk;
const event=(app,bits,data,kind=1n)=>Buffer.from(UiEventBody.encodeChecked({
    service:accountNumber(app),type:(kind<<56n)|bits,data:Uint8Array.from(data)
})).toString("hex");
const blank=new Uint8Array(32);
const headTime=1800000000;
const block=height=>event("transact",BLOCK_EVENT_BIT,BlockEvent.encodeChecked({
    blockNum:height,time:BigInt(headTime)*1000000n,producer:accountNumber("prod"),
    commitNum:height-1,blockId:blank,previous:blank
}));
const user="alicebob",token="local";
const session={user,token,accounts:[user,"carolbob"],hostApps:["home","market","album"],providers:["home","market","album","index"]};
test("a plugin provider never gains a frame session",async t=>{
    t.mock.method(globalThis,"fetch",async()=>Response.json(session));
    assert.deepEqual((await readSession("home")).session.accounts,session.accounts);
    assert.deepEqual((await readSession("album")).session,{user,accounts:[user]});
    assert.deepEqual((await readSession("index")).session,{user:null,accounts:[]});
    assert.deepEqual((await readSession("unlisted")).session,{user:null,accounts:[]});
});

test("stock Supervisor consumes local pushes for independent services without polling",async t=>{
    let height=10,events=[],blockId,expired=false;
    const calls=[],seen=[],heads=[],answers=[],ended=[],listeners=[],timers=[];
    let refused=0;
    const announce=()=>committed({height,blockId});
    const commit=(n,...bodies)=>{
        height=n;
        blockId=n.toString(16).padStart(64,"0");
        events=[...bodies,block(n)];
        announce();
    };
    t.mock.method(globalThis,"fetch",async(url,opts)=>{
        calls.push(url);
        assert.equal(opts.credentials,"omit");
        if(url==="/sandbox/session")return Response.json({...session,height});
        assert.equal(opts.headers.Authorization,"Bearer "+token);
        if(url==="/sandbox/events"){
            assert.equal(opts.body,undefined);
            if(expired)return new Response(null,{status:403});
            return Response.json({height,blockId,headTime,events});
        }
        assert.ok(url==="album/graphql"||url==="market/pql");
        assert.equal(opts.method,"POST");
        return new Response(Uint8Array.of(height),{headers:{"Psibase-Block":String(height)}});
    });
    const socket=createEventSocket({
        codec:socketCodec,accountNumber,token:()=>token,
        connect:()=>new LocalEvents({sibling:(app,path)=>app+path}),
        now:Date.now,setTimeout:(_,ms)=>timers.push(ms)
    },{
        state(){},
        head:(height,time)=>heads.push([height,time]),
        events:(sub,height,time,bodies)=>seen.push([sub,height,time,bodies.map(bytes=>eventOf(bytes).data[0])]),
        answer:(sub,height,status,bytes)=>answers.push([sub,height,status,bytes[0]]),
        ended:sub=>ended.push(sub),refused:()=>{refused++;return true;}
    });
    t.after(()=>socket.stop());
    socket.register({service:"index",bits:4n,kinds:1,event:(n,data)=>listeners.push([n,eventOf(data).data[0]])});
    socket.subscribe(1,"market",Uint8Array.of(7),{target:"/pql",contentType:"application/octet-stream"});
    socket.subscribe(2,"album","{ data }");
    await t.waitFor(()=>assert.equal(answers.length,2));
    assert.deepEqual(answers,[[1,10,200,10],[2,10,200,10]]);
    assert.deepEqual(calls,["/sandbox/session","market/pql","album/graphql"]);
    commit(11,event("album",2n,[3]),event("market",8n,[1]),event("market",2n,[2]),
        event("index",1n,[4]),event("index",4n,[5],2n),event("index",4n,[6]));
    announce();
    await t.waitFor(()=>assert.equal(heads.length,1));
    assert.deepEqual(seen,[[2,11,headTime,[3]],[1,11,headTime,[1,2]]]);
    assert.deepEqual(heads,[[11,headTime]]);
    assert.deepEqual(listeners,[[11,6]]);
    // No requests in the absence of a commit, nor after a duplicate receipt.
    await delay(40);
    assert.deepEqual(calls.slice(3),["/sandbox/events"]);
    assert.deepEqual(timers,[]);
    socket.unsubscribe(1);
    socket.subscribe(3,"album","{ other }");
    await t.waitFor(()=>assert.equal(answers.length,3));
    assert.deepEqual(ended,[2]);
    commit(12,event("market",4n,[1]),event("album",1n,[9]));
    await t.waitFor(()=>assert.equal(heads.length,2));
    assert.deepEqual(seen.slice(2),[[3,12,headTime,[9]]]);
    // If an intermediate local block was missed, obtain a single fresh
    // snapshot without applying that block's changes to the snapshot again.
    commit(14,event("album",1n,[42]));
    await t.waitFor(()=>assert.equal(heads.length,3));
    assert.deepEqual(answers.slice(2),[[3,11,200,11],[3,14,200,14]]);
    assert.equal(seen.length,3);
    assert.deepEqual(calls.slice(4),["album/graphql","/sandbox/events","/sandbox/events","album/graphql"]);
    expired=true;
    commit(15,event("album",1n,[7]));
    await t.waitFor(()=>assert.equal(refused,1));
    assert.equal(seen.length,3);
    assert.equal(heads.length,3);
    assert.deepEqual(timers,[]);
});

// The host takes a service, a method and `under` by their numbers, and the page as its name with its number.
const action=(service,method,data=Uint8Array.of(4,2))=>({service:accountNumber(service),method:methodNumber(method),data});
const store={enteredAs:async()=>user,background:async()=>true};
const own={actions:[action("appstore","add")],opener:"appstore",confirm:false};
const payment=action("market","pay");
const joined={...own,joined:[{service:accountNumber("market"),how:1}],actions:[...own.actions,payment]};
const file=action("ipfs","setAppPath",packSetAppPath({
    app:accountNumber("appstore"),path:"settings.dat",
    id:"bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"
}));
const folder={...own,actions:[action("ipfs","putChunks"),file],under:accountNumber("ipfs"),opener:"ipfs"};
const background={...own,under:accountNumber("appstore"),background:{words:"Update my list"}};
const page=appOf("appstore");
const check=(transaction,stores=store)=>checkSubmit(transaction,page,user,stores,"home");

test("only Supervisor-authorized actions reach the local worker, packed in order",async t=>{
    let sent;
    t.mock.method(globalThis,"fetch",async(url,{headers,body,credentials,method})=>{
        assert.equal(url,"/sandbox/submit");
        assert.equal(headers["X-Test-Actor"],user);
        assert.equal(headers.Authorization,"Bearer "+token);
        assert.equal(headers["Content-Type"],"application/octet-stream");
        assert.equal(method,"POST");
        assert.equal(credentials,"omit");
        sent=body;
        const answers=new DataView(body.buffer,body.byteOffset).getUint32(0,true)===8?["","2a00"]:[""];
        return Response.json({height:12,blockId:"00".repeat(32),answers});
    });
    const standing={...own,opener:"market",actions:[payment],under:accountNumber("market")};
    for(const [branch,tx] of Object.entries({own,standing,joined,"app-folder":folder,background})) {
        const checked=await check(tx);
        assert.equal(checked.branch,branch);
        const result=await submitChecked(session,user,tx,undefined,checked);
        // The pin's independent PSIO codec writes the Tapos and two offsets
        // before the Action and Claim lists. Only the first list is submitted.
        const full=packTransaction(tx.actions.map(a=>({...a,sender:accountNumber(user)})));
        const view=new DataView(full.buffer,full.byteOffset,full.byteLength);
        assert.deepEqual(sent,full.slice(4+view.getUint32(17,true),4+view.getUint32(21,true)));
        assert.deepEqual(result.answers.map(v=>Array.from(v)),tx.actions.length===2?[[],[42,0]]:[[]]);
    }
});
test("unsupported consent, wrong user, pending account switch and stale grants fail closed",async t=>{
    const old=await check(own);
    const calls=t.mock.method(globalThis,"fetch",async(_url,{headers})=>{
        // A request queued before a switch cannot re-read the new credentials.
        await Promise.resolve();
        assert.equal(headers.Authorization,"Bearer local");
        assert.equal(headers["X-Test-Actor"],"alicebob");
        return new Response("The active account changed",{status:403});
    });
    await assert.rejects(check({...own,confirm:true}),/declined/);
    await assert.rejects(check({...own,actions:[payment]}),/another service/);
    await assert.rejects(checkSubmit(joined,page,user,{enteredAs:async app=>app==="appstore"?user:null}),/not-signed-in/);
    await assert.rejects(check(background,{...store,background:async()=>false}),/background/i);
    await assert.rejects(check({...folder,actions:[action("ipfs","other")]}),/app-folder/);
    await assert.rejects(submitChecked({...session,user:"carolbob"},user,own,undefined,old),/changed/);
    await assert.rejects(submitChecked(session,user,own,"role",old),/Roles/);
    await assert.rejects(submitChecked(session,user,own,undefined,{...old,evidence:[{}]}),/claims/);
    await assert.rejects(submitChecked(session,user,own,undefined,undefined),/authorized/);
    assert.equal(calls.mock.callCount(),0);
    const state={...session};
    const pending=submitChecked(state,user,own,undefined,old);
    state.user="carolbob";
    state.token="changed";
    await assert.rejects(pending,/account changed/);
    assert.equal(calls.mock.callCount(),1);
});
