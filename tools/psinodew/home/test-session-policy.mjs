// Run with PW set to the Playwright package's index.mjs or Playwright installed.
// No provider, network account, persistent browser profile or real credential.
import {readFile} from "node:fs/promises";
import {test} from "node:test";
const {chromium}=await import(process.env.PW??"playwright-core");
const source=async name=>await readFile(new URL(name,import.meta.url),"utf8");
test("browser test identities stay local and only the current actor may send through Supervisor",async()=>{
    const browser=await chromium.launch({headless:true,args:["--use-mock-keychain"]});
    try {
        const context=await browser.newContext({offline:true});
        const page=await context.newPage();
        await page.route("**/*",route=>route.fulfill({contentType:"text/html",body:"<!doctype html>"}));
        await page.goto("https://home.psinodew.invalid/");
        const wallet=(await source("test-wallet.mjs")).replace(/^export /gm,"");
        await page.addScriptTag({content:"function createTestWallet(){\n"+wallet+
            "\nreturn {newActor,signPacked,packActions,checkActions};\n}\n"+await source("session.js")});
        await page.evaluate(async()=>{
            const check=(condition,why)=>{if(!condition)throw Error(why);};
            const actor=await createTestWallet().newActor();
            check(!actor.key.extractable&&actor.publicHex.length===182,"test key isolation");
            let keys,posts=0;
            const head={maxBlockSize:4<<20,height:1,blockId:"ab".repeat(32),headTime:12345,refBlockIndex:1,checker:"cd".repeat(32),claimBudget:1000};
            const options={
                chainId:"01".repeat(32),root:"psinodew.invalid",hostApps:["home","tokens"],
                bootstrap:async publicKeys=>{
                    check(Object.keys(publicKeys).length===2 && publicKeys.alicebob!==publicKeys.carolbob,"distinct public actors");
                    if(keys)check(keys.alicebob===publicKeys.alicebob&&keys.carolbob===publicKeys.carolbob,"actor persistence");
                    keys=publicKeys;
                    return head;
                },
                readEvents:({blockId,user})=>({blockId,user}),
                submit:async signed=>{
                    // Verify the host signed this exact transaction for the local block.
                    const view=new DataView(signed.buffer,signed.byteOffset);
                    const end=4+view.getUint32(8,true);
                    const hash=await crypto.subtle.digest("SHA-256",signed.slice(12,end));
                    const preimage=new Uint8Array(86);
                    preimage.set(new TextEncoder().encode("psibase:transaction:v1"));
                    preimage.fill(0xab,22,54);
                    preimage.set(new Uint8Array(hash),54);
                    const der=Uint8Array.from(keys.alicebob.match(/../g),s=>parseInt(s,16));
                    const publicKey=await crypto.subtle.importKey("spki",der,{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
                    check(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},publicKey,signed.slice(end+4),preimage),"local signature");
                    ++posts;
                    return {...head,height:2,answersHex:["aa","bb"]};
                }
            };
            const sessions=await createSessions(options);
            const get={method:"GET",app:"supervisor",caller:"supervisor",path:"/sandbox/session"};
            const session=await (await sessions.handle(get)).json();
            check(session.user==="alicebob"&&session.accounts.length===2,"initial session");
            check((await sessions.handle({...get,caller:"tokens"})).status===403,"denied a foreign caller");
            check((await sessions.handle({...get,mode:"navigate"})).status===403,"no capability by navigation");
            check(sessions.visitor({app:"profiles",caller:"profiles"})===null,"no ambient identity outside allowed apps");
            const sender="655185391661350912";
            const first={sender,service:"12",method:"34",data:new Uint8Array(0)};
            const second={sender,service:"999",method:"56",data:new Uint8Array(65537)};
            const {packActions}=createTestWallet();
            const send=packActions([first,second]);
            const req=(body,path="/sandbox/submit")=>({...get,path,method:"POST",
                headers:[["Authorization","Bearer "+session.token],["Content-Type","application/octet-stream"],["X-Test-Actor","alicebob"]],
                body:body instanceof Uint8Array?body.buffer:new TextEncoder().encode(JSON.stringify(body)).buffer});
            const events={...get,path:"/sandbox/events",headers:req(send).headers};
            check((await sessions.handle({...events,headers:[]})).status===403,"events require an active session");
            check((await sessions.handle({...events,caller:"home"})).status===403,"event call from app");
            check((await sessions.handle({...events,search:"?user=carolbob"})).status===403,"no actor selection");
            const result=await (await sessions.handle(events)).json();
            check(result.user==="alicebob" && result.blockId===head.blockId,"actor-bound event head");
            const malformed=send.slice();
            new DataView(malformed.buffer).setUint32(4,9,true);
            for(const refused of [{...req(send),caller:"tokens"},{...req(send),headers:[]},
                req(packActions([{...first,sender:"1"}])),req(packActions([first,{...second,sender:"1"}])),
                req(send.slice(0,16)),req(new Uint8Array()),req(malformed),
                {...req(send),headers:[...req(send).headers,["X-Test-Actor","carolbob"]]}])
                check((await sessions.handle(refused)).status===403,"unauthorized action");
            check(posts===0,"nothing signed for another scope");
            const receipt=await (await sessions.handle(req(send))).json();
            check(receipt.answers.join(",")==="aa,bb"&&posts===1,"one signature and ordered results");
            const seal=(host,options)=>host.handle(req({
                op:"ks/seal",app:"home",name:"preferences",account:"alicebob",data:"abc123",...options
            },"/sandbox/seal")).then(r=>r.json());
            const stored=await seal(sessions,{});
            check(stored.ok&&stored.value.sealed!=="abc123","local settings");
            const open={op:"ks/open",data:stored.value.sealed};
            const resumed=await createSessions(options);
            const restored=await (await resumed.handle(get)).json();
            const load=async overrides=>{
                const read=req({app:"home",account:"alicebob",name:"preferences",...open,...overrides},"/sandbox/seal");
                read.headers[0][1]="Bearer "+restored.token;
                return (await resumed.handle(read)).json();
            };
            check((await load({})).value.data==="abc123","settings survive reopen");
            for(const different of [{name:"other"},{app:"tokens"},{account:"carolbob"},{data:open.data.slice(2)}])
                check(!(await load(different)).ok,"wrong namespace or changed bytes");
            check((await sessions.handle(req({from:"alicebob",to:"carolbob"},"/sandbox/switch"))).ok,"switch");
            check((await sessions.handle(req(send))).status===403&&posts===1,"old capability refused");
            check((await sessions.handle(events)).status===403,"old event subscription refused");
            const reopened=await createSessions(options);
            check(reopened.visitor({app:"home",caller:"home"})==="carolbob","current actor restored");
            check((await reopened.handle(req(send))).status===403,"old session not restored");
        });
    } finally {await browser.close();}
});
