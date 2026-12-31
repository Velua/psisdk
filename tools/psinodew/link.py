#!/usr/bin/env python3
"""Keep only the worker ABI, then drop unreachable psibase service / JS binding entry points."""
import io
import pathlib
import re
import subprocess
import sys
import tempfile

def leb(n):
    return bytes([n]) if n < 128 else bytes([(n & 127) | 128]) + leb(n >> 7)

def number(f):
    value = 0
    for shift in range(0, 35, 7):
        b, = f.read(1)
        value |= (b & 127) << shift
        if b < 128:
            return value
    raise ValueError("invalid section size")

NODE = ({b'memory', b'reserve', b'step', b'result'},
        {(b'clock', b'unix_ms'), (b'clock', b'monotonic_ms'),
         (b'pager', b'read'), (b'pager', b'write'), (b'pager', b'flush')})

def tester():
    """The tester's ABI: its exports are the host functions tester/lib.rs defines."""
    source = (pathlib.Path(__file__).resolve().parent / 'tester/lib.rs').read_text()
    names = re.findall(r'^    fn (\w+)\(', source[source.index('\nhost! {'):], re.M)
    names += re.findall(r'^pub extern "C" fn (\w+)\(', source, re.M)
    if len(names) != len(set(names)) or len(names) < 30:
        raise ValueError("unexpected tester exports")
    return ({b'memory'} | {n.encode() for n in names},
            NODE[1] - {(b'pager', b'flush')} | {(b'guest', n) for n in (b'size', b'read', b'write', b'fail', b'say', b'random')})

def exports(data, keep):
    f = io.BytesIO(data)
    keep = set(keep)
    result = []
    for _ in range(number(f)):
        start = f.tell()
        name = f.read(number(f))
        f.read(1)
        number(f)
        if name in keep:
            keep.remove(name)
            result.append(data[start:f.tell()])
    if keep or f.read():
        raise ValueError("unexpected validator ABI")
    return leb(len(result)) + b''.join(result)

def strip_bindings(data, allowed):
    # Rust also links the service crate's browser bindings. Retain only the
    # clock and synchronous page operations. Move the trailing bindings to local trap functions of the same
    # types, preserving every function index. Unexpected imports fail the build.
    f = io.BytesIO(data)
    host, bindings = [], []
    allowed = set(allowed)
    for _ in range(number(f)):
        start = f.tell()
        module = f.read(number(f))
        name = f.read(number(f))
        if f.read(1) != b'\0':
            raise ValueError("unexpected non-function import")
        typ = number(f)
        if (module,name) in allowed and not bindings:
            allowed.remove((module,name))
            host.append(data[start:f.tell()])
        elif module in [b'__wbindgen_placeholder__', b'__wbindgen_externref_xform__']:
            bindings.append(leb(typ))
        else:
            raise ValueError((module, name))
    if allowed or f.read():
        raise ValueError("unexpected imports")
    return leb(len(host)) + b''.join(host), bindings

def prepend(data, entries):
    f = io.BytesIO(data)
    n = number(f)
    return leb(n + len(entries)) + b''.join(entries) + f.read()

def link(source, dest, product=NODE):
    with tempfile.TemporaryDirectory() as directory:
        slim = pathlib.Path(directory) / 'abi.wasm'
        with open(source,'rb') as f, slim.open('wb') as out:
            out.write(f.read(8))
            bindings = []
            while kind := f.read(1):
                data = f.read(number(f))
                if kind == b'\x02':
                    data, bindings = strip_bindings(data, product[1])
                elif kind == b'\x03':
                    data = prepend(data, bindings)
                elif kind == b'\x0a':
                    data = prepend(data, [b'\x03\x00\x00\x0b'] * len(bindings))
                elif kind == b'\x07':
                    data = exports(data, product[0])
                out.write(kind + leb(len(data)) + data)
        subprocess.run(['wasm-opt','--enable-bulk-memory','--enable-mutable-globals','--enable-sign-ext','--enable-nontrapping-float-to-int','--enable-multivalue','--enable-reference-types','--strip-debug','--strip-producers',
                        '--remove-unused-module-elements',str(slim),'-o',dest], check=True)

if __name__ == '__main__':
    arguments = [a for a in sys.argv[1:] if a != '--tester']
    link(*arguments, product=tester() if '--tester' in sys.argv else NODE)
