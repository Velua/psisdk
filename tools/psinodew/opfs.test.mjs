// Run with node --test opfs.test.mjs. The browser tests exercise real handles.
import {test} from "node:test";
import assert from "node:assert/strict";
import {openPager,noPager} from "./opfs.mjs";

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
