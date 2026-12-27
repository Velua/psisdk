const core = Deno.core, ops = core.ops;
const bytes = v => v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer,v.byteOffset,v.byteLength);
globalThis.TextEncoder = class {encode(s=""){return core.encode(String(s))}};
globalThis.TextDecoder = class {
  constructor(label="utf-8",opts={}){this.fatal=opts.fatal;this.ignoreBOM=opts.ignoreBOM}
  decode(v){
    if(v==null)return "";
    const b=bytes(v), s=core.decode(b);
    if(this.fatal && s.includes("\uFFFD")){
      const rt=core.encode(s);
      if(rt.length!==b.length||!b.every((x,i)=>rt[i]===x))throw Error("invalid UTF-8")
    }
    return this.ignoreBOM?s:s.replace(/^\uFEFF/,"");
  }
};
globalThis.URL = class {
  constructor(path,base="https://sdk.invalid/"){
    this.href=ops.op_url_join(String(path),String(base));
    const m=/^([^:]+:)\/\/([^/]+)(.*)$/.exec(this.href);
    if(!m)throw Error("unsupported URL");
    this.protocol=m[1];this.host=this.hostname=m[2];this.pathname=m[3];this.origin=this.protocol+"//"+this.host;
  }
  toString(){return this.href}
};
globalThis.fetch = async url => {
  const u=new URL(url);
  if(u.origin!=="https://sdk.invalid")throw Error("network access disabled");
  const data=ops.op_get(decodeURIComponent(u.pathname.slice(1)),true);
  return {ok:true,status:200,arrayBuffer:async()=>data.buffer,text:async()=>core.decode(data),json:async()=>JSON.parse(core.decode(data))};
};
globalThis.crypto = {subtle:{digest:async(kind,v)=>ops.op_hash(kind,bytes(v)).buffer}};
globalThis.btoa = s=>ops.op_base(Uint8Array.from(s,x=>x.charCodeAt(0)));
globalThis.atob = s=>{let r="",b=ops.op_unbase(s);for(let i=0;i<b.length;i+=8192)r+=String.fromCharCode(...b.subarray(i,i+8192));return r};
globalThis.console={log:(...a)=>core.print(a.join(" ")+"\n",true)};
console.error=console.warn=console.info=console.log;
globalThis.self=globalThis;
globalThis.performance={now:()=>Date.now(),timeOrigin:0};
globalThis.DecompressionStream=class{constructor(format){if(format!=="gzip")throw Error("expected gzip")}};
globalThis.Blob=class{constructor([b]){this.b=b} stream(){return {pipeThrough:()=>ops.op_gunzip(this.b)}}};
globalThis.Response=class{constructor(b){this.b=b} async arrayBuffer(){return this.b.buffer}};
globalThis.structuredClone = value => core.structuredClone(value);
