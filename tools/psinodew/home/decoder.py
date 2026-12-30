#!/usr/bin/env python3
"""Build the self-contained asset helper against the staged Brotli library."""
import argparse
import base64
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
parser=argparse.ArgumentParser()
parser.add_argument('--stage',type=Path,required=True)
parser.add_argument('--output',type=Path,required=True)
args=parser.parse_args()
dest=args.stage.resolve()/'target/wasm32-unknown-unknown/release'

def library(crate):
    files=list(dest.rglob('lib'+crate+'-*.rlib'))
    if len(files)!=1:
        raise SystemExit(f'Use one clean psinodew release stage for {crate}')
    return files[0]

rlib=library('brotli_decompressor')
deps=['-Ldependency='+str(library(name).parent) for name in ('alloc_stdlib','alloc_no_stdlib')]
with tempfile.TemporaryDirectory() as tmp:
    full,small=Path(tmp)/'full.wasm',Path(tmp)/'decoder.wasm'
    subprocess.run(['rustc','+1.100.0','--edition','2021','--target','wasm32-unknown-unknown',
        '--crate-type=cdylib','--extern','brotli_decompressor='+str(rlib),*deps,
        '--remap-path-prefix='+str(HERE)+'=/decoder','-Cpanic=abort','-Copt-level=s',
        '-Clink-arg=--max-memory=268435456','-Cstrip=symbols',
        str(HERE/'decoder.rs'),'-o',full],check=True)
    subprocess.run(['wasm-opt','--all-features','-Oz',full,'-o',small],check=True)
    js=(HERE/'assets.mjs').read_text()
    if js.count('/*DECODER*/""')!=1:
        raise SystemExit('Unexpected asset helper source')
    args.output.write_text(js.replace('/*DECODER*/""','"'+base64.b64encode(small.read_bytes()).decode()+'"'))
