//! The tester's host functions (module `psibase`) for a test module that a
//! page runs: Psibase's own chains and host function bodies
//! (`rust/node/psitest-chain`), with the test module's memory read and
//! written through the page. Each export has the name and the signature of
//! the import it answers, so the page binds them without knowing any.
//!
//! A function that fails tells the page what it failed with (`guest.fail`)
//! and returns nothing of use; the page ends the test module with it.
#![allow(non_snake_case)]

use psinode_native::vm_engine::WasmCache;
use psinode_native::watchdog::WatchdogManager;
use psitest_chain::chain::Shared;
use psitest_chain::host as tester;
use psitest_chain::logger;
use psitest_chain::state::{check_span, Fail, HostResult, Memory, Span, TesterState};
use std::borrow::Cow;
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

#[link(wasm_import_module = "guest")]
extern "C" {
    fn size() -> u32;
    fn read(at: u32, len: u32, to: *mut u8);
    fn write(at: u32, from: *const u8, len: u32);
    /// `kind`: 1 exit (`len` is the code), 2 assert, 3 memory, 4 any other.
    fn fail(kind: u32, text: *const u8, len: u32);
    /// `stream`: 1 standard output, 2 standard error, 3 a record of the log.
    fn say(stream: u32, text: *const u8, len: u32);
    /// Fills `len` bytes with randomness fit for keys.
    fn random(to: *mut u8, len: u32);
}

struct Guest;

impl Memory for Guest {
    fn size(&self) -> usize {
        // SAFETY: the page's function takes no pointer.
        unsafe { size() as usize }
    }
    fn bytes(&self, span: Span) -> Cow<'_, [u8]> {
        let mut bytes = vec![0; span.len as usize];
        if span.len != 0 {
            // SAFETY: `bytes` has `span.len` bytes to write.
            unsafe { read(span.ptr, span.len, bytes.as_mut_ptr()) };
        }
        Cow::Owned(bytes)
    }
    fn put(&mut self, at: u32, bytes: &[u8]) {
        // SAFETY: `bytes` has that many bytes to read.
        unsafe { write(at, bytes.as_ptr(), bytes.len() as u32) };
    }
}

fn say_to(stream: u32, text: &[u8]) {
    // SAFETY: `text` has that many bytes to read.
    unsafe { say(stream, text.as_ptr(), text.len() as u32) };
}

fn record_line(record: &logger::Record) {
    let mut line = format!("[{:?}] ", record.severity)
        .to_lowercase()
        .into_bytes();
    line.extend_from_slice(&record.message);
    say_to(3, &line);
}

thread_local! {
    static STATE: RefCell<Option<TesterState>> = const { RefCell::new(None) };
}

fn new_state() -> HostResult<TesterState> {
    // A panic ends the tester in a trap; this says what it was first.
    std::panic::set_hook(Box::new(|panic| {
        say_to(2, format!("the tester stopped: {panic}\n").as_bytes());
    }));
    logger::set_sink(Box::new(record_line));
    let _ = psinode_vault::RANDOM.set(|bytes| {
        // SAFETY: `bytes` has that many bytes to write.
        unsafe { random(bytes.as_mut_ptr(), bytes.len() as u32) }
    });
    let wasm_cache = WasmCache::new(128, None).map_err(|e| Fail::Std(e.what()))?;
    Ok(TesterState {
        timing: false,
        sockets: Vec::new(),
        chains: Vec::new(),
        remove_on_failure: Vec::new(),
        shared: Rc::new(Shared {
            wasm_cache,
            watchdog_manager: Arc::new(WatchdogManager::new()),
            artifact_directory: || None,
        }),
        result_key: Vec::new(),
        result_value: Vec::new(),
        write_stdout: |text| say_to(1, text),
        write_stderr: |text| say_to(2, text),
    })
}

fn told(failure: Fail) {
    let (kind, text, len) = match &failure {
        Fail::Exit(code) => (1, [].as_slice(), *code as u32),
        Fail::Assert(text) => (2, text.as_slice(), text.len() as u32),
        Fail::Memory(text) => (3, text.as_bytes(), text.len() as u32),
        Fail::Std(text) => (4, text.as_bytes(), text.len() as u32),
    };
    // SAFETY: `text` has `len` bytes to read, or none is read (an exit).
    unsafe { fail(kind, text.as_ptr(), len) };
}

fn answer<T: Default>(function: impl FnOnce(&mut TesterState) -> HostResult<T>) -> T {
    let result = STATE.with_borrow_mut(|state| {
        if state.is_none() {
            *state = Some(new_state()?);
        }
        function(state.as_mut().expect("made above"))
    });
    result.unwrap_or_else(|failure| {
        told(failure);
        T::default()
    })
}

macro_rules! host {
    ($(fn $export:ident($($arg:ident: $ty:ty),*) $(-> $ret:ty)? = $state:ident => $body:expr;)*) => {$(
        #[no_mangle]
        pub extern "C" fn $export($($arg: $ty),*) $(-> $ret)? {
            answer(|$state| $body)
        }
    )*};
}

#[no_mangle]
pub extern "C" fn abortMessage(ptr: u32, len: u32) {
    match check_span(Guest.size(), ptr, len) {
        Ok(span) => told(Fail::Assert(Guest.bytes(span).into_owned())),
        Err(failure) => told(failure),
    }
}

host! {
    fn getResult(dest: u32, dest_size: u32, offset: u32) -> u32 =
        s => tester::get_result(&mut Guest, s, dest, dest_size, offset);
    fn getKey(dest: u32, dest_size: u32) -> u32 = s => tester::get_key(&mut Guest, s, dest, dest_size);
    fn kvGet(chain: u32, db: u32, key: u32, key_len: u32) -> u32 =
        s => tester::kv_get(&Guest, s, chain, db, key, key_len);
    fn kvGreaterEqual(chain: u32, db: u32, key: u32, key_len: u32, match_key_size: u32) -> u32 =
        s => tester::kv_greater_equal(&Guest, s, chain, db, key, key_len, match_key_size);
    fn kvLessThan(chain: u32, db: u32, key: u32, key_len: u32, match_key_size: u32) -> u32 =
        s => tester::kv_less_than(&Guest, s, chain, db, key, key_len, match_key_size);
    fn kvMax(chain: u32, db: u32, key: u32, key_len: u32) -> u32 =
        s => tester::kv_max(&Guest, s, chain, db, key, key_len);
    fn kvPut(chain: u32, db: u32, key: u32, key_len: u32, value: u32, value_len: u32) =
        s => tester::kv_put(&Guest, s, chain, db, key, key_len, value, value_len);
    fn kvRemove(chain: u32, db: u32, key: u32, key_len: u32) =
        s => tester::kv_remove(&Guest, s, chain, db, key, key_len);
    fn clearEvents(chain: u32) = s => tester::clear_events(s, chain);
    fn putEventsRow(chain: u32, db: u32, key: u32, key_len: u32, value: u32, value_len: u32) =
        s => tester::put_events_row(&Guest, s, chain, db, key, key_len, value, value_len);
    fn kvGetStorageUsage(chain: u32) -> u32 = s => tester::kv_get_storage_usage(s, chain);
    fn createChain(hot_bytes: u64, warm_bytes: u64, cool_bytes: u64, cold_bytes: u64) -> u32 =
        s => tester::create_chain(s, std::path::Path::new(""), hot_bytes, warm_bytes, cool_bytes, cold_bytes);
    fn openChain(path: u32, path_len: u32, oflags: u32, fs_rights_base: u64, config: u32) -> u32 =
        s => tester::open_chain(&Guest, s, path, path_len, oflags, fs_rights_base, config);
    fn removeOnFailure(path: u32, path_len: u32) = s => tester::remove_on_failure(&Guest, s, path, path_len);
    fn cloneChain(chain: u32) -> u32 = s => tester::clone_chain(s, chain);
    fn getFork(chain: u32, id: u32) = s => tester::get_fork(&Guest, s, chain, id);
    fn destroyChain(chain: u32) = s => tester::destroy_chain(s, chain);
    fn startBlock(chain: u32, time_seconds: u32, producer: u64, term: u32, commit_num: u32) =
        s => tester::start_block(s, chain, time_seconds, producer, term, commit_num);
    fn finishBlock(chain: u32) = s => tester::finish_block(s, chain);
    fn pushStoredBlock(chain: u32, row: u32, row_len: u32) -> u32 =
        s => tester::push_stored_block(&Guest, s, chain, row, row_len);
    fn takeEvents(chain: u32) -> u32 = s => tester::take_events(s, chain);
    fn testerCutRuns(chain: u32, on: u32) = s => tester::tester_cut_runs(s, chain, on);
    fn testerVault(chain: u32, mode: u32) = s => tester::tester_vault(s, chain, mode);
    fn testerCodeInflatedSize(code: u32, code_len: u32) -> i64 =
        s => tester::tester_code_inflated_size(&Guest, s, code, code_len);
    fn testerVaultSecret(chain: u32, label: u32, label_len: u32, value: u32, value_len: u32) =
        s => tester::tester_vault_secret(&Guest, s, chain, label, label_len, value, value_len);
    fn checkoutSubjective(chain: u32) = s => tester::checkout_subjective(s, chain);
    fn commitSubjective(chain: u32) -> u32 = s => tester::commit_subjective(s, chain);
    fn abortSubjective(chain: u32) = s => tester::abort_subjective(s, chain);
    fn commitState(chain: u32) = s => tester::commit_state(s, chain);
    fn getDeltaRef(chain: u32, id: u32) -> u32 = s => tester::get_delta_ref(&Guest, s, chain, id);
    fn commitStateWithDelta(chain: u32, reference: u32, len: u32) =
        s => tester::commit_state_with_delta(&Guest, s, chain, reference, len);
    fn runAction(chain: u32, mode: u32, head: u32, args: u32, args_len: u32) -> u32 =
        s => tester::run_action(&Guest, s, chain, mode, head, args, args_len);
    fn pushTransaction(chain: u32, args: u32, args_len: u32) -> u32 =
        s => tester::push_transaction(&Guest, s, chain, args, args_len);
    fn httpRequest(chain: u32, args: u32, args_len: u32) -> i32 =
        s => tester::http_request(&Guest, s, chain, args, args_len);
    fn httpRequestAt(chain: u32, block_num: u32, args: u32, args_len: u32) -> i32 =
        s => tester::http_request_at(&Guest, s, chain, block_num, args, args_len);
    fn socketRecv(fd: i32, nbytes: u32) -> u32 = s => tester::socket_recv(&mut Guest, s, fd, nbytes);
}
