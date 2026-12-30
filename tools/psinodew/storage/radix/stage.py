"""Stage psitri's pinned Large Engine over the browser object heap.

The caller supplies src/heap.rs. Every upstream module is hashed before any
output is written. Never edit the cargo checkout or fetch a dependency.
"""
from hashlib import sha256
from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
PIN = 'f6c8b1a4bd868f4640c6757fcb3e41c175586078'


def reader(src):
    # Keep the native routing, value reads, stats and cursor. The native
    # Database, file locks and background threads are below this boundary.
    src = src[:src.index('/// A Large Engine database')]
    src = src.replace('Allocator, AllocatorSession, ', '')
    src = src.replace('Reader, Result, NULL_PTR_ADDRESS', 'Reader, Result')
    src = src.replace('self, kind_of, RadixKind, RADIX_KIND_COUNT', 'kind_of, RadixKind, RADIX_KIND_COUNT')
    return src[:src.index('use std::path::Path;')] + src[src.index('/// A bound on the routers'):]


def writer(src):
    # Preserve the destroy walk to enumerate edges when sealing a node, and
    # all the mutating descents verbatim. Native sessions, sync/recovery,
    # compaction and transactions use filesystem-specific SAL facilities.
    def part(begin, end):
        start = src.index(begin)
        return src[start:src.index(end, start)]

    return ''.join([
        part('use crate::inline_value', 'use crate::radix_engine::').replace(', VT_TYPED,', ','),
        'use crate::radix_engine::open_router;\n',
        part('use crate::radix_node::', 'use sal::allocator_session::'),
        '''use sal::{AllocatorSession, DestroyContext, Error, Object, PtrAddress,
          Reader, Result, NULL_PTR_ADDRESS, FRESH_ALLOCATION_CAPACITY};
use std::cell::Cell;
''',
        part('pub const WRITE_PATH_BUDGET:', '/// `sal_art_ref::radix::runtime_config`'),
        'struct LargeEngineOps;\nimpl LargeEngineOps {\n',
        part('    fn destroy(', '    /// `leaf_page::compact_size`'),
        '''}

pub(crate) fn children(obj: Object<'_>) -> Result<Vec<PtrAddress>> {
    let mut out = Vec::new();
    LargeEngineOps.destroy(obj, &mut DestroyContext(&mut out))?;
    Ok(out)
}

pub(crate) fn edit(ses: &mut AllocatorSession<'_>, root: PtrAddress,
                   key: &[u8], value: Option<&[u8]>) -> Result<PtrAddress> {
    let mut w = Writer { ses, descending: false };
    match value {
        Some(value) => w.upsert_step(root, key, value, VT_BYTES),
        None => w.remove_step(root, key).map(|(next, _)| next),
    }
}

''',
        src[src.index('/// The full key of a `key_val_node`'):],
    ])


def stage(upstream, output):
    upstream, output = Path(upstream), Path(output)
    modules = {}
    for row in (HERE / 'sources.sha256').read_text().splitlines():
        digest, name = row.split()
        data = (upstream / name).read_bytes()
        if sha256(data).hexdigest() != digest:
            raise SystemExit(f'Expected gofractally/psitri {PIN} for {name}')
        modules[Path(name).name] = data.decode()
    modules['radix_engine.rs'] = reader(modules['radix_engine.rs'])
    modules['radix_engine_mut.rs'] = writer(modules['radix_engine_mut.rs'])
    # No file checkpoints, sync records, or native SAL xxhash dependency.
    modules['alloc_header.rs'] = modules['alloc_header.rs'].split('/// `XXH3_64bits`')[0]
    config = modules['config.rs']
    modules['config.rs'] = config[config.index('/// `sal::cacheline_size`'):config.index('/// `sal::sync_type`')]

    src = output / 'src'
    src.mkdir(parents=True, exist_ok=True)
    (output / 'Cargo.toml').write_text("""[package]
name = "webtri"
version = "0.1.0"
edition = "2021"
publish = false
""")
    for name, code in modules.items():
        (src / name).write_text(code)
    for name in ('lib.rs', 'session.rs', 'image.rs', 'tests.rs'):
        shutil.copyfile(HERE / name, src / name)


if __name__ == '__main__':
    stage(*sys.argv[1:])
