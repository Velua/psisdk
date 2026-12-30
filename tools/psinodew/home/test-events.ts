// Browser-local transport for the Supervisor's PSSZ event socket, including
// the same one-filter-per-service rule as XEvents. Only a commit notice
// crosses windows. The local worker applies the native event audience check.
import {makeDeps as original} from "psibase-host/deps";
import {EventSocketRequest,EventSocketMessage,eventOf} from "psibase-host/codec";
import {accountName} from "psibase-codec";
import {session} from "./test-session";

const BLOCKS="psinodew.test.blocks";
const validHeight=(n:number)=>Number.isInteger(n)&&n>=0&&n<=0xffffffff;
const idPattern=/^[\da-f]{64}$/i;
interface Receipt {height:number;blockId:string}
export function committed({height,blockId}:Receipt) {
    const messages=new BroadcastChannel(BLOCKS);
    messages.postMessage({height,blockId});
    messages.close();
}

interface Filter {service:bigint;mask:bigint|null;kinds:number|null}
interface Query extends Filter {
    sub:number;target:string;method:string|null;contentType:string|null;body:Uint8Array|null;
}
interface Subscription {
    sub:number;
    mask:bigint;
    kinds:number;
    after:number;
    query?:Query;
}
function subscription(filter:Filter,after:number,query?:Query):Subscription {
    return {sub:query?.sub??0,mask:filter.mask??((1n<<56n)-1n),kinds:filter.kinds??0x7f,after,query};
}

function decodeEvent(hex:string) {
    // A UiEventBody has at most 2048 bytes of data, plus PSSZ fields.
    if(typeof hex!=="string"||hex.length>4300||hex.length%2||!/^[0-9a-f]+$/i.test(hex))
        throw Error("Bad local event");
    const bytes=new Uint8Array(hex.length/2);
    for(let i=0;i<bytes.length;++i)bytes[i]=parseInt(hex.slice(2*i,2*i+2),16);
    const event=eventOf(bytes);
    if(!event) throw Error("Bad local event body");
    return {event,bytes};
}

export class LocalEvents {
    binaryType="arraybuffer";
    onopen:any; onmessage:any; onclose:any; onerror:any;
    private stop=false;
    private token="";
    private seen=-1;
    private messages=new BroadcastChannel(BLOCKS);
    private filters=new Map<bigint,Subscription>();
    private queue=Promise.resolve();
    constructor(private env:any) {
        this.messages.onmessage=({data})=>this.enqueue(()=>this.advance(data));
        queueMicrotask(()=>{if(!this.stop)this.onopen?.({});});
    }
    private enqueue(fn:()=>Promise<void>) {
        this.queue=this.queue.then(async()=>{if(!this.stop)await fn();}).catch(error=>{
            if(this.stop)return;
            console.error("Local subscription failed",error.message);
            this.disconnect(1011);
        });
    }
    private disconnect(code:number) {
        if(this.stop)return;
        this.close();
        this.onclose?.({code});
    }
    private emit(type:string,value:unknown) {
        if(this.stop)return;
        const message=EventSocketMessage.encodeChecked({type,value});
        this.onmessage?.({data:message.buffer.slice(message.byteOffset,message.byteOffset+message.byteLength)});
    }
    private options():RequestInit {
        return {cache:"no-store",credentials:"omit",redirect:"error",
            headers:this.token?{Authorization:"Bearer "+this.token}:{}};
    }
    private async answer(q:Query) {
        if(!["/pql","/graphql"].includes(q.target)||(q.method&&q.method!=="POST"))
            throw Error("Unsupported local query");
        const url=this.env.sibling(accountName(q.service),q.target);
        const options=this.options();
        const res=await fetch(url,{...options,method:"POST",
            headers:{...options.headers,"Content-Type":q.contentType||"application/graphql"},
            body:q.body});
        const body=new Uint8Array(await res.arrayBuffer());
        if(this.stop)return;
        const header=res.headers.get("Psibase-Block");
        if(res.ok&&!header)throw Error("Missing local query height");
        const block=header?Number(header):Math.max(0,this.seen);
        if(!validHeight(block))throw Error("Invalid local query height");
        if(this.seen<0)this.seen=block;
        if(res.status===200)this.filters.set(q.service,subscription(q,block,q));
        else this.filters.delete(q.service);
        this.emit("QueryResult",{sub:q.sub,block,status:res.status,body});
    }
    private async advance(notice:Receipt) {
        // Ignore duplicated broadcasts before opening even a local request.
        // Never trust a broadcast for the block data, actor or read height.
        if(!this.filters.size||!validHeight(notice?.height)||!idPattern.test(notice.blockId)
            ||notice.height<=this.seen)return;
        const res=await fetch("/sandbox/events",this.options());
        if(res.status===401||res.status===403)return this.disconnect(4401);
        if(!res.ok)throw Error("Local event read failed");
        const {height,blockId,headTime,events}=await res.json();
        if(this.stop)return;
        if(!validHeight(height)||!idPattern.test(blockId)||!validHeight(headTime)||!Array.isArray(events))
            throw Error("Invalid local block events");
        if(height<=this.seen)return;
        // Only the latest local block is retained. If two commits arrived
        // together, re-base any older queries once on a fresh snapshot.
        // Never apply a delta on top of a snapshot already covering it.
        for(const sub of [...this.filters.values()]) {
            if(this.stop)return;
            if(sub.query&&sub.after+1<height)await this.answer(sub.query);
        }
        const groups=new Map<number,Uint8Array[]>();
        for(const hex of events) {
            const {event,bytes}=decodeEvent(hex);
            const sub=this.filters.get(event.service);
            if(!sub||sub.after>=height||!(sub.mask&event.event)||!(sub.kinds&event.kinds))continue;
            const bodies=groups.get(sub.sub)??[];
            bodies.push(bytes);
            groups.set(sub.sub,bodies);
        }
        this.seen=height;
        for(const filter of this.filters.values())filter.after=Math.max(filter.after,height);
        // Deliver service changes before sub 0 advances the head for all
        // plugins, including ones with no relevant change in this block.
        const push=(sub:number,bodies:Uint8Array[])=>{
            this.emit("EventsOfBlock",{sub,block:height,time:headTime,events:bodies});
        };
        for(const [sub,bodies] of groups)if(sub!==0)push(sub,bodies);
        const listeners=groups.get(0);
        if(listeners)push(0,listeners);
    }
    send(message:Uint8Array) {
        const request=EventSocketRequest.decode(message);
        this.enqueue(async()=>{
            if(request.token!=null)this.token=request.token;
            for(const app of request.unsubscribe??[])this.filters.delete(app);
            if(request.subscribe) {
                const {height,token}=await session();
                if(this.stop)return;
                if(this.token&&token!==this.token)return this.disconnect(4401);
                if(!validHeight(height))throw Error("Invalid subscription height");
                if(!this.filters.size)this.seen=height;
                for(const filter of request.subscribe)
                    this.filters.set(filter.service,subscription(filter,height));
                this.emit("EventsSubscribed",{block:height});
            }
            if(request.query)await this.answer(request.query);
        });
    }
    close() {this.stop=true;this.messages.close();this.filters.clear();}
}
export async function makeDeps(env:any) {
    // Never schedule app-key publication on this local-only fork.
    const {appKeys,...deps}=await original(env);
    deps.socket.connect=()=>new LocalEvents(env);
    return deps;
}
