"""Stage browser psinode storage from the same source as the native node."""
from hashlib import sha256
from pathlib import Path
import os
import re
import shutil
import sys
import subprocess

HERE = Path(__file__).resolve().parent
PIN = 'f6c8b1a4bd868f4640c6757fcb3e41c175586078'
SOURCES = {
    'sal/src/shutdown_record.rs': '8dca84ad517c0067ffcedf5f7cefa725ad3376873ceca274153ce6edd97a6132',
    'sal/src/health.rs': 'e346f4d3d563f39b2f3fbd449e7ca55640a3168dea1f1c59571cea4a4af27e67',
    'adb/src/lib.rs': '41391cefd3a894834be42bec8c4616d3d08adc5874e8ab15fabfb4e0d43cff60',
    'psitri/src/delta_store.rs': '61e97b65c0784a18f43baabb58ce6826305d71e2d101185649532d8e18a6ce72',
    'psitri/src/merged_cursor.rs': '131502fb5dd5a555fef780a67c541864c03c94cba71c4b1cfe6a7da8bbd6dbe6',
}


def pinned_sources():
    if 'PSITRI_SRC' in os.environ:
        candidates = [Path(os.environ['PSITRI_SRC'])]
    else:
        cargo = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo'))
        candidates = sorted((cargo / 'git/checkouts').glob('psitri-*/' + PIN[:7] + '*'))
    for candidate in candidates:
        files = {name: candidate / 'rust' / name for name in SOURCES}
        if all(path.is_file() and sha256(path.read_bytes()).hexdigest() == SOURCES[name]
               for name, path in files.items()):
            return files
    raise SystemExit(f'Set PSITRI_SRC to an unmodified checkout of gofractally/psitri {PIN}')


def stage(pin, output):
    node = pin / 'rust/node'
    if PIN not in (node / 'Cargo.lock').read_text():
        raise SystemExit('psitri source pin differs from native Cargo.lock')
    sources = pinned_sources()
    native = node / 'psinode-storage'
    target = output / 'psinode-storage'
    src = target / 'src'
    src.mkdir(parents=True, exist_ok=True)
    (target / 'Cargo.toml').write_text("""[package]
name = "psinode-storage"
version = "0.29.0"
edition = "2021"
publish = false

[dependencies]
adb = { path = "adb" }
webtri = { path = "webtri" }
""")
    adb = target / 'adb'
    (adb / 'src').mkdir(parents=True, exist_ok=True)
    (adb / 'Cargo.toml').write_text("""[package]
name = "adb"
version = "0.1.0"
edition = "2021"
publish = false
""")
    for name, path in sources.items():
        if not name.startswith('sal/'):
            shutil.copyfile(path, target / name if name.startswith('adb/') else src / path.name)
    (src / 'delta_store.rs').replace(src / 'memory_delta.rs')
    shutil.copyfile(HERE / 'rows.rs', src / 'delta_store.rs')
    upstream = sources['psitri/src/delta_store.rs'].parents[2]
    engine = target / 'webtri'
    subprocess.run([sys.executable, HERE / 'radix/stage.py', upstream, engine], check=True)
    shutil.copyfile(HERE / 'heap.rs', engine / 'src/heap.rs')
    with (engine / 'Cargo.toml').open('a') as manifest:
        manifest.write('\n[dependencies]\nsha2="0.11"\n')
    shutdown = sources['sal/src/shutdown_record.rs'].read_text()
    health = sources['sal/src/health.rs'].read_text()
    kinds = shutdown[shutdown.rindex('#[derive(', 0, shutdown.index('pub enum PriorShutdown')):]
    kinds = kinds[:kinds.index('\n}') + 2]
    counters = health[health.index('/// C++ `sal::health_limit_kind`'):]
    counters = counters[:counters.index('\n}', counters.index('pub struct StoreHealth')) + 2]
    operation_count = next(s for s in health.splitlines() if s.startswith('pub const SESSION_OPERATION_COUNT:'))
    counters = '\n'.join(s for s in counters.splitlines() if 'crate::' not in s and not s.lstrip().startswith('//'))
    (src / 'health_types.rs').write_text(f'{operation_count}\n{kinds}\n{counters}\n')
    for module in ('memory.rs', 'accounting.rs', 'walked.rs', 'layout.rs'):
        shutil.copyfile(native / 'src' / module, src / module)
    shutil.copyfile(HERE / 'storage.rs', src / 'lib.rs')
    shutil.copyfile(HERE / 'radix/database.rs', src / 'roots.rs')
    shutil.copyfile(HERE / 'tests.rs', src / 'tests.rs')
    code = (native / 'src/psitri_storage.rs').read_text()

    def part(begin, end):
        start = code.index(begin)
        return code[start:code.index(end, start)].rstrip() + '\n'

    fragments = [
        part('pub const IDENTITY:', '/// What the C++ throws'),
        part('impl From<accounting::Cancelled>', '/// C++ `SerializedNativeAccess'),
        part('/// C++ `usage_info`', '/// The warning for a store'),
        part('/// C++ `open_mode`', '// ---- the open store'),
        part('fn locked<T>', '/// C++ `State`'),
        part('/// C++ `shared_root`', '/// C++ `retain`'),
        part('fn foreign()', '/// C++ `native`'),
        part('/// The three seeks of the node', '/// C++ `seek` (on a tree)'),
        part('/// C++ `CountedCursor`', '// ---- sessions'),
        'impl ReadSession {\n',
        part('    fn own(&self, source:', '    /// C++ `get(root, key, value*'),
        part('    /// C++ `get(root, key)`.', '/// C++ `write_session`'),
        part('impl std::ops::Deref for WriteSession', '/// One ordered edit'),
        'impl WriteSession {\n',
        part('    pub fn set_top_root(', '    /// Sets the head cache'),
        '}\n',
        part('pub const fn local_root_of', '/// A thread\'s hold'),
    ]
    (src / 'native.rs').write_text('\n'.join(fragments))
    (target / 'tests/common').mkdir(parents=True, exist_ok=True)
    shutil.copyfile(native / 'tests/common/mod.rs', target / 'tests/common/mod.rs')
    for name in ('model.rs', 'memory_model.rs', 'storage_contract.rs'):
        tests = (native / 'tests' / name).read_text()
        if name == 'storage_contract.rs':
            sections = [tests[:tests.index('fn message<T>')]]
            for fn in ('ordered_ranges_binary_keys_and_max_prefix',
                       'a_seek_finds_a_key_that_agrees_on_as_many_bytes_as_asked_or_nothing',
                       'the_removed_rows_of_the_tables_around_cost_a_search_nothing',
                       'a_search_over_removals_of_rows_the_tree_never_had_is_remembered',
                       'a_queue_filled_and_emptied_in_one_block_is_not_searched_from_its_start_each_time',
                       'an_exact_read_answers_what_it_always_did',
                       'an_exact_read_agrees_with_the_cursor_read_on_a_tree_of_many_pages'):
                start = tests.index(f'#[test]\nfn {fn}(')
                sections.append(tests[start:tests.index('\n}', start) + 2])
            tests = '\n\n'.join(sections) + '\n'
        tests = tests.replace('OpenMode::CreateNew', 'OpenMode::Temporary')
        (target / 'tests' / name).write_text(tests)
        # Hold the paged and in-memory engines to the very same native
        # model and cursor tests, including marks, binary prefixes and erases.
        paged, count = re.subn(r'(#\[test\]\s+fn \w+\(\) \{)', r'\1\n    psinode_storage::pager::enable(65536, 1 << 20).unwrap();', tests)
        assert count == tests.count('#[test]')
        (target / 'tests' / ('paged_' + name)).write_text(paged)


if __name__ == '__main__':
    stage(Path(sys.argv[1]), Path(sys.argv[2]))
