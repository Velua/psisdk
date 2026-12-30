"""Expose the original pinned state-delta verifier to incremental transport."""
from pathlib import Path
import sys

native = Path(sys.argv[1])
reader = native / "state_delta.rs"
text = reader.read_text()
assert text.count('Malformed("the bytes end inside a record")') == 1
reader.write_text(text + '\npub mod stream {\n' + Path(__file__).with_suffix('.rs').read_text() + '\n}\n')

# Factor out the native match, including its checks on special database
# keys. Keep the contiguous and streaming paths on the same implementation.
path = native / 'state_deltas.rs'
text = path.read_text()
start = text.index('    // The reader has refused every number')
loop = text.index('    while let Some(record) = reader.next().map_err(malformed)? {',start)
body = text.index('        match record {',loop)
end = text.index('\n    }\n    Ok(applied)\n}',body)
text = text[:start] + '''    while let Some(record) = reader.next().map_err(malformed)? {
        apply_record(database, record, &mut applied)?;
    }
    Ok(applied)
}

pub(crate) fn apply_record(database: &Database, record: Record<'_>, applied: &mut Applied) -> Result<()> {
    let malformed = |e: state_delta::Malformed| Error::msg(e.to_string());
''' + text[start:loop] + text[body:end] + '''
    Ok(())
}''' + text[end+len('\n    }\n    Ok(applied)\n}'):]

# Reuse native publication and all post-apply validation. The caller
# supplies range-checked, incrementally computed IPFS metadata instead of
# the contiguous head delta. No filesystem storage in the browser.
start = text.index('fn apply_set_naming(')
checks = text.index('    check(\n        total.last_block == checkpoint,',start)
finish = text.index('\n}',checks)+2
tail = text[checks:finish]
assert tail.count('let reference = state_delta::reference(head_delta.bytes);') == 1
left = tail.index('            let reference = state_delta::reference(')
right = tail.index('            check(\n                range.first_block',left)
tail = tail[:left]+'''            let reference = head_delta.reference;
            let range = &head_delta;
'''+tail[right:]
left = tail.index('            if let Some(directory) = head_delta.store')
right = tail.index('            Some(reference)',left)
tail = tail[:left]+tail[right:]
text += '''
pub struct StreamHead<'a> {
    pub next_header: &'a psibase::BlockHeader,
    pub reference: StateDeltaRef,
    pub first_block: u32,
    pub last_block: u32,
}
pub fn finish_streamed_set(
    system_context: &crate::system_context::SystemContext,
    writer: &crate::db::WriterPtr,
    database: &Rc<Database>,
    session: crate::db::OwnedSession,
    total: Applied,
    checkpoint: u32,
    own: StreamHead<'_>,
) -> Result<Joined> {
    use psibase::{status_key, StatusRow};
    let shared = &system_context.shared_database;
    let head_delta = Some(own);
    let mut times = [Duration::ZERO; 5];
    let started = Instant::now();
''' + tail + '\n'
path.write_text(text)
