// Temporary guest ABI over psibase's own Files crate. One instance per file.
use ipfs_core::{build_tree, sha256, Digest, CHUNK};
use std::cell::RefCell;

struct File {
    buf: Vec<u8>,
    leaves: Vec<(Digest, u32)>,
    result: String,
}

thread_local! {
    static FILE: RefCell<File> = RefCell::new(File {
        buf: vec![0; CHUNK],
        leaves: Vec::new(),
        result: String::new(),
    });
}

#[no_mangle]
pub extern "C" fn chunk_size() -> usize {
    CHUNK
}

#[no_mangle]
pub extern "C" fn buffer() -> *mut u8 {
    FILE.with(|s| s.borrow_mut().buf.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn push_chunk() {
    FILE.with(|s| {
        let f = &mut *s.borrow_mut();
        f.leaves.push((sha256(&f.buf), CHUNK as u32));
    });
}

#[no_mangle]
pub extern "C" fn finish(n: usize) -> *const u8 {
    FILE.with(|s| {
        let f = &mut *s.borrow_mut();
        if n > 0 || f.leaves.is_empty() {
            f.leaves.push((sha256(&f.buf[..n]), n as u32));
        }
        f.result = build_tree(&f.leaves).0.to_string();
        f.result.as_ptr()
    })
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    FILE.with(|s| s.borrow().result.len())
}
