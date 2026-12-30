// Run with node --test opfs.test.mjs. The browser tests exercise real handles.
import {test} from "node:test";
import assert from "node:assert/strict";
import {openPager,openDurablePager,noPager} from "./opfs.mjs";

function mockStorage(t,file) {
    const navigator=globalThis.navigator??{};
    const previous=Object.getOwnPropertyDescriptor(globalThis,"navigator");
    Object.defineProperty(globalThis,"navigator",{value:{...navigator,storage:{
        async getDirectory(){
            return {async getDirectoryHandle(name){
                assert.equal(name,"psinodew-scratch");
                return {async getFileHandle(){
                    return {async createSyncAccessHandle(){ return file; }};
                }};
            }};
        }
    }},configurable:true});
    t.after(()=>{
        if (previous) Object.defineProperty(globalThis,"navigator",previous);
        else delete globalThis.navigator;
    });
}

test("exact short transfers, growth, stale data, bounds and exclusive close",async t=>{
    const data=new Uint8Array(32);
    const offset=2**32+5;
    let closed=0, flushes=0, resets=0, size=32;
    mockStorage(t,{
        truncate(length) { assert.equal(length,0); size=0; resets++; },
        getSize() { return size; },
        write(bytes,{at}) {
            const part=bytes.subarray(0,3);
            data.set(part,at-offset);
            size=at+part.length;
            return part.length;
        },
        read(bytes,{at}) {
            const n=Math.min(2,size-at,bytes.length);
            bytes.set(data.subarray(at-offset,at-offset+n));
            return n;
        },
        flush(){flushes++;},
        close(){closed++;}
    });
    for (const path of ["","..",".","live/x","x\\y"]) await assert.rejects(openPager(path),/file name/);
    const file=await openPager("host-test");
    assert.equal(file.size(),0);
    const memory=new WebAssembly.Memory({initial:1});
    file.bind({memory});
    assert.throws(()=>file.bind({memory}),/one validator/);
    const {read,write,flush}=file.imports;
    const raw=Uint8Array.of(1,2,3,4,5,6,7,8,9);
    new Uint8Array(memory.buffer).set(raw,4);
    assert.equal(write(offset,4,9),9);
    assert.equal(file.size(),offset+9);
    assert.equal(flush(),0);
    memory.grow(1);
    assert.equal(read(offset,65536,9),9);
    assert.deepEqual(new Uint8Array(memory.buffer,65536,9),raw);
    assert.equal(file.error,null);
    assert.equal(read(offset,0,10),-1);
    assert.match(file.error.message,/Incomplete/);
    for (const invalid of [[-1,0,1],[0.5,0,1],[Number.MAX_SAFE_INTEGER,0,1],[0,-1,1],
                            [0,0,-1],[0,0,2**32],[0,2**32,1],[0,131071,2]])
        assert.equal(write(...invalid),-1);
    assert.equal(flushes,1);
    file.close();
    file.close();
    assert.equal(read(offset,0,1),-1);
    assert.deepEqual({resets,closed,size},{resets:2,closed:1,size:0});
});

test("I/O failures return -1, release on truncate failure, and no-pager imports fail closed",async t=>{
    let closed=0;
    const fail=()=>{throw Error("full");};
    const handle={truncate(){},close(){closed++;},read:fail,write:fail,flush:fail};
    mockStorage(t,handle);
    const file=await openPager("fail");
    file.bind({memory:new WebAssembly.Memory({initial:1})});
    for (const imports of [file.imports,noPager]) {
        assert.equal(imports.read(0,0,1),-1);
        assert.equal(imports.write(0,0,1),-1);
        assert.equal(imports.flush(),-1);
    }
    assert.equal(file.error.message,"full");
    handle.truncate=fail;
    assert.throws(()=>file.close(),/full/);
    await assert.rejects(openPager("again"),/full/);
    assert.equal(closed,2);
});

// Simulate a device that keeps exactly the bytes written before a power cut.
// Subsequent writes (including cleanup) fail until the storage is restarted.
function imageStorage(t) {
    const original=Object.getOwnPropertyDescriptor(globalThis,"navigator");
    const images=new Map(), locks=new Set(), log=[];
    const device={images,locks,log,offline:false,fault:null};
    function image(name) {
        if (!images.has(name)) images.set(name,{});
        const files=images.get(name);
        return {
            async getFileHandle(key) {
                files[key]??=new Uint8Array();
                return {async createSyncAccessHandle() {
                    const id=name+"/"+key;
                    if (locks.has(id)) throw new DOMException("Busy","NoModificationAllowedError");
                    locks.add(id);
                    function operation(kind) {
                        if (!locks.has(id) || device.offline) throw Error("Power loss");
                        const action=key+"."+kind;
                        log.push(action);
                        return device.fault?.(action)??Infinity;
                    }
                    return {
                        getSize(){ return files[key].length; },
                        truncate(n){
                            operation("truncate");
                            files[key]=files[key].slice(0,n);
                        },
                        read(bytes,{at}){
                            const n=Math.min(operation("read"),bytes.length,files[key].length-at);
                            bytes.set(files[key].subarray(at,at+n));
                            return n;
                        },
                        write(bytes,{at}){
                            const n=Math.min(operation("write"),bytes.length);
                            if (at+n>files[key].length) {
                                const old=files[key];
                                files[key]=new Uint8Array(at+n);
                                files[key].set(old);
                            }
                            files[key].set(bytes.subarray(0,n),at);
                            return n;
                        },
                        flush(){operation("flush");},
                        close(){assert(locks.delete(id));}
                    };
                }};
            }
        };
    }
    Object.defineProperty(globalThis,"navigator",{configurable:true,value:{storage:{
        async getDirectory(){
            return {async getDirectoryHandle(name){
                assert.equal(name,"psinodew-durable");
                return {async getDirectoryHandle(name){ return image(name); }};
            }};
        }
    }}});
    t.after(()=>{
        if (original) Object.defineProperty(globalThis,"navigator",original);
        else delete globalThis.navigator;
        assert.equal(locks.size,0);
    });
    return device;
}

const width=16384;
function attach(file) {
    const memory=new WebAssembly.Memory({initial:2});
    file.bind({memory});
    const bytes=()=>new Uint8Array(memory.buffer,0,file.pageBytes);
    return {
        memory,
        put(logical,value) {
            bytes().fill(value);
            assert.equal(file.imports.write(logical*file.pageBytes,0,file.pageBytes),file.pageBytes);
        },
        check(logical,value) {
            bytes().fill(0);
            assert.equal(file.imports.read(logical*file.pageBytes,0,file.pageBytes),file.pageBytes);
            assert(bytes().every(x=>x===value));
        }
    };
}

test("durable page isolation, filtered commits, bounded slot reuse, and persisted settings",async t=>{
    const disk=imageStorage(t);
    const file=await openDurablePager("chain",width);
    const io=attach(file);
    assert.equal(file.generation,0);
    assert.equal(file.metadata,null);
    const timers=t.mock.method(globalThis,"setTimeout",fn=>queueMicrotask(fn));
    await assert.rejects(openDurablePager("chain",width),/Close the other sync window/);
    assert.equal(timers.mock.callCount(),9);
    timers.mock.restore();
    const sparse=2**32/width;
    io.put(1,10);
    io.put(sparse,20);
    io.memory.grow(1);
    io.check(sparse,20);
    const bytes=Uint8Array.of(1,2,3);
    const committing=file.commit(bytes);
    bytes.fill(255);
    assert.equal(await committing,1);
    const copy=file.metadata;
    assert.deepEqual(copy,Uint8Array.of(1,2,3));
    copy.fill(0);
    assert.equal(file.metadata[0],1);
    assert.deepEqual(disk.log.slice(-4),["pages.flush","head1.truncate","head1.write","head1.flush"]);
    io.put(1,42);
    io.put(1,43);
    io.check(1,43);
    file.rollback();
    io.check(1,10);
    io.put(1,44);
    file.close();

    const again=await openDurablePager("chain",65536);
    assert.equal(again.pageBytes,width);
    assert.equal(again.totalBytes,again.openBytes+again.size());
    assert(again.openBytes>again.manifestBytes && again.manifestBytes>=again.metadata.byteLength);
    const next=attach(again);
    next.check(1,10);
    next.check(sparse,20);
    await assert.rejects(again.commit(bytes,new Uint32Array([1,1])),/repeated/);
    await assert.rejects(again.commit(bytes,new Uint32Array([2])),/Missing/);
    await assert.rejects(again.commit(new Uint8Array((64<<20)+1)),/64 MiB/);
    for (let i=2;i<=20;i++) {
        next.put(1,i);
        assert.equal(await again.commit(Uint8Array.of(i),new Uint32Array([1])),i);
        assert(again.size()<=4*width);
    }
    assert.equal(again.imports.read(sparse*width,0,width),-1);
    again.rollback();
    assert.equal(again.previousGeneration,19);
    assert.throws(()=>again.recoverPrevious(18),/previous/);
    assert.equal(again.recoverPrevious(20),19);
    attach(again).check(1,19);
    await again.clear();
    assert.equal(again.metadata,null);
    assert.equal(again.size(),0);
    assert.equal(again.totalBytes,again.manifestBytes);
    assert.equal(again.previousGeneration,null);
    again.close();
    const cleared=await openDurablePager("chain",32768);
    assert.equal(cleared.pageBytes,32768);
    assert.equal(cleared.metadata,null);
    cleared.close();
});

test("power loss during the first import, page flush and partial manifest write",async t=>{
    const disk=imageStorage(t);
    let file=await openDurablePager("crash",width);
    attach(file).put(42,1);
    assert.equal(file.imports.flush(),0);
    file.close();
    file=await openDurablePager("crash",width);
    assert.equal(file.metadata,null);
    assert.equal(file.generation,0);
    attach(file).put(42,2);
    disk.fault=key=>{
        if (key==="head1.write") {disk.offline=true;return 12;}
    };
    await assert.rejects(file.commit(Uint8Array.of(2)),/Power loss/);
    file.close();
    disk.offline=false;
    disk.fault=null;
    file=await openDurablePager("crash",width);
    assert.equal(file.generation,0);
    const io=attach(file);
    io.put(42,3);
    await file.commit(Uint8Array.of(3));
    io.put(42,4);
    disk.fault=key=>{ if (key==="pages.flush") throw Error("No space"); };
    await assert.rejects(file.commit(Uint8Array.of(4)),/No space/);
    assert.equal(file.generation,1);
    file.rollback();
    io.check(42,3);
    io.put(42,5);
    disk.fault=key=>{
        if (key==="head0.write") {disk.offline=true;return 53;}
    };
    await assert.rejects(file.commit(Uint8Array.of(5)),/Power loss/);
    assert.throws(()=>file.rollback(),/reopen/);
    file.close();
    disk.offline=false;
    disk.fault=null;
    file=await openDurablePager("crash",width);
    assert.equal(file.metadata[0],3);
    assert.equal(file.generation,1);
    attach(file).check(42,3);
    file.close();
});

test("torn newest manifest cannot expose later uncommitted writes or overwrite its predecessor",async t=>{
    const disk=imageStorage(t);
    const file=await openDurablePager("fallback",width);
    const io=attach(file);
    for (const i of [1,2,3]) {
        io.put(0,i);
        if (i<3) await file.commit(Uint8Array.of(i));
    }
    file.close();
    const files=disk.images.get("fallback");
    files.head0[20]^=1;
    const prior=await openDurablePager("fallback",width);
    assert.equal(prior.generation,1);
    attach(prior).check(0,1);
    prior.close();
    files.head1[30]^=1;
    await assert.rejects(openDurablePager("fallback",width),/No intact/);
});

test("fail closed on misplaced image, missing committed bytes and bad transfers",async t=>{
    const disk=imageStorage(t);
    const file=await openDurablePager("alice",width);
    const io=attach(file);
    for (const args of [[1,0,width],[0,0,4],[-width,0,width],[0,2**32,width],[2**45,0,width]]) {
        assert.equal(file.imports.write(...args),-1);
        await assert.rejects(file.commit(Uint8Array.of(1)),/aligned/);
        file.rollback();
    }
    disk.fault=key=>key==="pages.write" ? 0 : undefined;
    assert.equal(file.imports.write(0,0,width),-1);
    assert.match(file.error.message,/Incomplete/);
    file.rollback();
    disk.fault=key=>key==="pages.write" || key==="pages.read" ? 701 : undefined;
    io.put(0,123);
    io.check(0,123);
    await file.commit(Uint8Array.of(1));
    file.close();
    const image=disk.images.get("alice");
    disk.images.set("bob",image);
    await assert.rejects(openDurablePager("bob",width),/owner/);
    image.pages=image.pages.slice(0,-1);
    await assert.rejects(openDurablePager("alice",width),/Truncated/);
});


test("retry a killed initial seal and wait for the former writer to exit",async t=>{
    const disk=imageStorage(t);
    disk.fault=key=>{
        if (key==="head0.write") {disk.offline=true;return 17;}
    };
    await assert.rejects(openDurablePager("early",width),/Power loss/);
    disk.offline=false;
    disk.fault=null;
    const initial=await openDurablePager("early",width);
    assert.equal(initial.generation,0);
    const timers=t.mock.method(globalThis,"setTimeout",fn=>{
        initial.close();
        queueMicrotask(fn);
    });
    const next=await openDurablePager("early",width);
    assert.equal(timers.mock.callCount(),1);
    timers.mock.restore();
    assert.equal(next.metadata,null);
    next.close();
    const files=disk.images.get("early");
    files.head0=files.head0.slice(0,17);
    files.head0[0]^=1;
    await assert.rejects(openDurablePager("early",width),/No intact/);
});
