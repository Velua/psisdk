// The in-process transport implements the stock Supervisor's event protocol.
// The original socket codec is used in both directions. Fetches stay on
// the local validation worker's read-only query routes.
import {makeDeps as original} from "psibase-host/deps";
import {EventSocketRequest,EventSocketMessage} from "psibase-host/codec";
import {accountName} from "psibase-codec";
import {session} from "./test-session";
const BLOCKS="psinodew.test.blocks";
export function committed(height:number) {
    const messages=new BroadcastChannel(BLOCKS);
    messages.postMessage(height);
    messages.close();
}
class LocalEvents {
    binaryType="arraybuffer";
    onopen:any; onmessage:any; onclose:any; onerror:any;
    private stop=false;
    private token="";
    private messages=new BroadcastChannel(BLOCKS);
    private queries=new Map<bigint,any>();
    private queue=Promise.resolve();
    constructor(private env:any) {
        this.messages.onmessage=()=>this.enqueue(async()=>{
            // Only Tokens can write on this fork. Treat its receipt as a
            // refresh signal for its own projection. Public events alone
            // do not describe changes to a private balance.
            for(const q of this.queries.values())
                if(accountName(q.service)==="tokens")await this.answer(q);
        });
        queueMicrotask(()=>{if(!this.stop)this.onopen?.({});});
    }
    private enqueue(fn:()=>Promise<void>) {
        this.queue=this.queue.then(async()=>{if(!this.stop)await fn();}).catch(error=>{
            if(this.stop)return;
            console.error("Local subscription failed",error.message);
            this.close();this.onclose?.({code:1011});
        });
    }
    private emit(type:string,value:unknown) {
        if(this.stop)return;
        const message=EventSocketMessage.encodeChecked({type,value});
        this.onmessage?.({data:message.buffer.slice(message.byteOffset,message.byteOffset+message.byteLength)});
    }
    private async answer(q:any) {
        const service=accountName(q.service);
        const url=this.env.sibling(service,q.target);
        if(!["/pql","/graphql"].includes(q.target)) throw Error("Unsupported local query");
        const res=await fetch(url,{
            method:"POST",cache:"no-store",credentials:"omit",redirect:"error",
            headers:{"Content-Type":q.contentType || "application/graphql",
                ...(this.token ? {Authorization:"Bearer "+this.token} : {})},
            body:q.body,
        });
        const body=new Uint8Array(await res.arrayBuffer());
        const block=Number(res.headers.get("Psibase-Block"));
        this.emit("QueryResult",{sub:q.sub,block,status:res.status,body});
    }
    send(message:Uint8Array) {
        const request=EventSocketRequest.decode(message);
        this.enqueue(async()=>{
            if(request.token!=null)this.token=request.token;
            for(const app of request.unsubscribe??[])this.queries.delete(app);
            if(request.subscribe) {
                for(const filter of request.subscribe)this.queries.delete(filter.service);
                this.emit("EventsSubscribed",{block:(await session()).height});
            }
            if(request.query) {
                this.queries.set(request.query.service,request.query);
                await this.answer(request.query);
            }
        });
    }
    close() {this.stop=true;this.messages.close();this.queries.clear();}
}
export async function makeDeps(env:any) {
    // Never schedule app-key publication on this local-only fork.
    const {appKeys,...deps}=await original(env);
    deps.socket.connect=()=>new LocalEvents(env);
    return deps;
}
