pub mod accounting;
mod delta_store;
#[allow(dead_code)]
mod memory_delta;
pub use webtri::heap as pager;
pub mod layout;
pub mod memory;
#[allow(dead_code)]
mod merged_cursor;
mod roots;
mod walked;
use adb::{KvCursor, MergeableCursor};
use delta_store as psitri;
use delta_store::{DeltaStore, PooledDeltaStore};
use memory::Seek;
use merged_cursor::{EmptyCursor, MergedCursor};
pub use roots::{clear_staged_open, stage_open};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
pub use walked::Walked;

include!("native.rs");
include!("health_types.rs");

#[derive(Debug)]
pub enum Error {
    Runtime(String),
    Io(String, std::io::Error),
    Cancelled(accounting::Cancelled),
}

impl Error {
    fn runtime(text: impl Into<String>) -> Self {
        Self::Runtime(text.into())
    }
    pub fn is_storage_full(&self) -> bool {
        false
    }
    pub fn is_flush_failure(&self) -> bool {
        false
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Runtime(text) => f.write_str(text),
            Self::Io(what, e) => write!(f, "{what}: {e}"),
            Self::Cancelled(e) => write!(f, "{e}"),
        }
    }
}
impl std::error::Error for Error {}

type Cursor = MergedCursor<EmptyCursor>;

#[derive(Default)]
struct Tree {
    rows: DeltaStore,
    removed: u32,
    children: BTreeMap<Vec<u8>, SharedRoot>,
}

impl Clone for Tree {
    fn clone(&self) -> Self {
        let mut rows = DeltaStore::new();
        rows.restore(&self.rows.save());
        Self {
            rows,
            removed: self.removed,
            children: self.children.clone(),
        }
    }
}

impl std::fmt::Debug for Tree {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} rows", self.rows.size() - self.removed)
    }
}

impl Tree {
    fn cursor(&self) -> Cursor {
        Cursor::new(self.rows.freeze(), EmptyCursor)
    }
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        if key.len() >= Walked::LONGEST {
            return Err(Error::runtime("key too large"));
        }
        let removed = self.rows.find(key).is_some_and(|entry| entry.removed);
        self.rows
            .put(key, value)
            .map_err(|e| Error::runtime(e.to_string()))?;
        if removed {
            self.removed -= 1;
        }
        self.children.remove(key);
        Ok(())
    }
    fn remove(&mut self, key: &[u8]) {
        if self.rows.find(key).is_some_and(|entry| !entry.removed) {
            self.rows.erase(key);
            self.children.remove(key);
            self.removed += 1;
        }
    }
    fn compact(&mut self) -> Result<()> {
        if self.removed > 256 && self.removed > self.rows.size() / 2 {
            if self.rows.compact_paged(self.removed)? {
                self.removed = 0;
                return Ok(());
            }
            let mut rows = DeltaStore::new();
            let mut it = self.rows.freeze().begin();
            while !it.is_end() {
                accounting::check()?;
                if !it.value().removed {
                    rows.put(it.key(), it.value().value())
                        .map_err(|e| Error::runtime(e.to_string()))?;
                }
                it.advance();
            }
            self.rows = rows;
            self.removed = 0;
        }
        Ok(())
    }
    fn read_value(
        &self,
        key: &[u8],
        value: Option<&mut Vec<u8>>,
        roots: Option<&mut Vec<SharedRoot>>,
    ) -> Result<bool> {
        let Some(entry) = self.rows.find(key).filter(|v| !v.removed) else {
            return Ok(false);
        };
        if let Some(out) = value {
            out.clear();
            out.extend_from_slice(entry.value());
        }
        if let Some(out) = roots {
            out.clear();
            if let Some(child) = self.children.get(key) {
                let list = child
                    .0
                    .as_ref()
                    .ok_or_else(|| Error::runtime("invalid root-list header"))?;
                let count = list
                    .tree
                    .rows
                    .find(COUNT_KEY)
                    .filter(|v| !v.removed)
                    .and_then(|v| v.value().try_into().ok())
                    .map(u32::from_be_bytes)
                    .ok_or_else(|| Error::runtime("invalid root-list header"))?;
                if count as usize > MAX_ROOT_LIST {
                    return Err(Error::runtime("invalid root-list length"));
                }
                for i in 0..count {
                    accounting::check()?;
                    let index = index_key(i);
                    if let Some(root) = list.tree.children.get(&index[..]) {
                        out.push(root.clone());
                    } else if list.tree.rows.find(&index).is_some_and(|e| !e.removed) {
                        return Err(Error::runtime("invalid owned root-list entry"));
                    } else {
                        out.push(SharedRoot::null());
                    }
                }
            }
        }
        Ok(true)
    }
}

struct State {
    directory: PathBuf,
    cache: CacheRoot,
}

struct Root {
    state: Arc<State>,
    tree: Arc<Tree>,
}

struct DatabaseView {
    state: Arc<State>,
    top: Mutex<SharedRoot>,
    local: Mutex<SharedRoot>,
    head: Mutex<SharedRoot>,
    local_writer: AtomicBool,
    publish: bool,
}

#[derive(Clone)]
pub struct ReadSession {
    view: Arc<DatabaseView>,
}

fn seek(
    reader: &ReadSession,
    source: &SharedRoot,
    key: &[u8],
    kind: Seek,
    out_key: Option<&mut Vec<u8>>,
    value: Option<&mut Vec<u8>>,
    roots: Option<&mut Vec<SharedRoot>>,
) -> Result<bool> {
    let Some(root) = &source.0 else {
        return Ok(false);
    };
    reader.reading(|_| {
        let mut cursor = root.tree.cursor();
        if !position(&mut cursor, key, kind)? {
            return Ok(false);
        }
        if let Some(out) = out_key {
            out.clear();
            out.extend_from_slice(cursor.key());
        }
        root.tree.read_value(cursor.key(), value, roots)
    })
}

impl ReadSession {
    fn reading<T>(&self, f: impl FnOnce(&Self) -> Result<T>) -> Result<T> {
        accounting::check()?;
        let result = f(self)?;
        accounting::check()?;
        Ok(result)
    }
    fn borrow_cursor(&self, tree: &Tree) -> Result<Cursor> {
        Ok(tree.cursor())
    }
    pub fn get_top_root(&self) -> Result<SharedRoot> {
        self.reading(|_| Ok(locked(&self.view.top).clone()))
    }
    pub fn get_head_cache(&self) -> Result<SharedRoot> {
        self.reading(|_| Ok(locked(&self.view.head).clone()))
    }
    pub fn get_into(
        &self,
        source: &SharedRoot,
        key: &[u8],
        value: Option<&mut Vec<u8>>,
        roots: Option<&mut Vec<SharedRoot>>,
    ) -> Result<bool> {
        self.own(source)?;
        let Some(root) = &source.0 else {
            return Ok(false);
        };
        self.reading(|_| root.tree.read_value(key, value, roots))
    }
    pub fn get_tree(&self, source: &SharedRoot, key: &[u8]) -> Result<Option<SharedRoot>> {
        self.own(source)?;
        let Some(root) = &source.0 else {
            return Ok(None);
        };
        self.reading(|_| {
            if let Some(child) = root.tree.children.get(key) {
                return Ok(Some(match &child.0 {
                    Some(r) if r.tree.rows.size() == r.tree.removed => SharedRoot::null(),
                    _ => child.clone(),
                }));
            }
            if root.tree.rows.find(key).is_some_and(|v| !v.removed) {
                return Err(Error::runtime("not a tree"));
            }
            Ok(None)
        })
    }
}

#[derive(Clone)]
pub struct WriteSession {
    read: ReadSession,
}

impl WriteSession {
    pub fn require_writable(&self) -> Result<()> {
        Ok(())
    }
    pub fn owned_writer(&self) -> Result<OwnedWriter> {
        Ok(OwnedWriter(self.clone()))
    }
    pub fn edit_top_root<T, E: From<Error>>(
        &self,
        _flush: bool,
        change: impl FnOnce(&mut SharedRoot) -> std::result::Result<T, E>,
    ) -> std::result::Result<T, E> {
        let mut root = self.get_top_root()?;
        let result = change(&mut root)?;
        self.upsert(&mut root, IDENTITY_KEY, IDENTITY)?;
        *locked(&self.view.top) = root;
        Ok(result)
    }
    pub fn set_head_cache(&self, root: &SharedRoot) -> Result<()> {
        self.own(root)?;
        if self.view.publish {
            *locked(&self.view.head) = root.clone();
        }
        Ok(())
    }
    pub fn get_local_root(&self) -> SharedRoot {
        locked(&self.view.local).clone()
    }
    pub fn begin_local(&self) -> Result<Option<LocalTransaction>> {
        if self.view.local_writer.swap(true, Ordering::Acquire) {
            return Ok(None);
        }
        Ok(Some(LocalTransaction(self.view.clone())))
    }
    pub fn commit_local(&self, tx: LocalTransaction, source: SharedRoot) -> Result<()> {
        if !Arc::ptr_eq(&self.view, &tx.0) {
            return Err(foreign());
        }
        self.own(&source)?;
        *locked(&self.view.local) = source;
        Ok(())
    }
    fn edit(&self, root: &mut SharedRoot, f: impl FnOnce(&mut Tree) -> Result<()>) -> Result<()> {
        self.own(root)?;
        accounting::check()?;
        let mut tree = root
            .0
            .as_ref()
            .map(|r| r.tree.as_ref().clone())
            .unwrap_or_default();
        f(&mut tree)?;
        tree.compact()?;
        accounting::check()?;
        *root = SharedRoot(Some(Arc::new(Root {
            state: self.view.state.clone(),
            tree: Arc::new(tree),
        })));
        Ok(())
    }
    pub fn upsert(&self, source: &mut SharedRoot, key: &[u8], value: &[u8]) -> Result<()> {
        self.edit(source, |tree| tree.put(key, value))
    }
    pub fn upsert_tree(
        &self,
        source: &mut SharedRoot,
        key: &[u8],
        child: &SharedRoot,
    ) -> Result<()> {
        self.own(child)?;
        self.edit(source, |tree| {
            tree.put(key, &[])?;
            tree.children.insert(key.to_owned(), child.clone());
            Ok(())
        })
    }
    pub fn upsert_roots(
        &self,
        source: &mut SharedRoot,
        key: &[u8],
        roots: &[SharedRoot],
    ) -> Result<()> {
        if roots.len() > MAX_ROOT_LIST {
            return Err(Error::runtime("root-list too large"));
        }
        let mut list = SharedRoot::null();
        self.upsert(&mut list, COUNT_KEY, &index_key(roots.len() as u32))?;
        for (i, root) in roots.iter().enumerate() {
            if !root.is_null() {
                self.upsert_tree(&mut list, &index_key(i as u32), root)?;
            }
        }
        self.upsert_tree(source, key, &list)
    }
    pub fn remove(&self, source: &mut SharedRoot, key: &[u8]) -> Result<()> {
        if source.is_null() {
            return Ok(());
        }
        self.edit(source, |tree| {
            tree.remove(key);
            Ok(())
        })
    }
    pub fn remove_range(&self, source: &mut SharedRoot, lower: &[u8], upper: &[u8]) -> Result<()> {
        if source.is_null() {
            return Ok(());
        }
        self.edit(source, |tree| {
            let mut cursor = tree.cursor();
            let mut found = cursor.first(lower, upper)?;
            while found && (upper.is_empty() || cursor.key() < upper) {
                accounting::check()?;
                tree.remove(cursor.key());
                found = cursor.next()?;
            }
            Ok(())
        })
    }
    pub fn apply(&self, source: &mut SharedRoot, changes: &Delta, at: Option<&Mark>) -> Result<()> {
        let Some(pending) = changes.view(at).filter(|p| !p.is_empty()) else {
            return Ok(());
        };
        self.edit(source, |tree| {
            // The private write session and the persistent view both use
            // DeltaStore. Adopt an initial state by its immutable
            // copy-on-write mark. No second tree of copied values is needed
            // while sealing an imported set or restoring a saved snapshot.
            if tree.rows.empty() && tree.children.is_empty() {
                let mut scan = pending.begin();
                while !scan.is_end() {
                    accounting::check()?;
                    if scan.value().removed {
                        // A removal in the first merged range is a tombstone
                        // over an empty tree. Keep the count for compaction.
                        tree.removed += 1;
                    } else if scan.key().len() >= Walked::LONGEST {
                        return Err(Error::runtime("key too large"));
                    }
                    scan.advance();
                }
                let mark = at.cloned().unwrap_or_else(|| changes.save());
                tree.rows.restore(&mark.0);
                return Ok(());
            }
            let mut it = pending.begin();
            while !it.is_end() {
                accounting::check()?;
                if it.value().removed {
                    tree.remove(it.key());
                } else {
                    tree.put(it.key(), it.value().value())?;
                }
                it.advance();
            }
            Ok(())
        })
    }
}

pub struct OwnedWriter(WriteSession);
impl OwnedWriter {
    pub fn apply(&self, source: &mut SharedRoot, changes: &Delta) -> Result<()> {
        self.0.apply(source, changes, None)
    }
}

pub struct LocalTransaction(Arc<DatabaseView>);
impl LocalTransaction {
    pub fn root(&self) -> SharedRoot {
        locked(&self.0.local).clone()
    }
}
impl Drop for LocalTransaction {
    fn drop(&mut self) {
        self.0.local_writer.store(false, Ordering::Release);
    }
}

pub struct HealthReader;

#[derive(Clone)]
pub struct Database {
    view: Arc<DatabaseView>,
}
impl Database {
    pub fn open(path: &Path, _config: &DatabaseConfig, mode: OpenMode) -> Result<Self> {
        if mode != OpenMode::Temporary {
            return Err(Error::runtime("psinodew requires temporary storage"));
        }
        let state = Arc::new(State {
            directory: path.to_owned(),
            cache: CacheRoot::default(),
        });
        let db = Self {
            view: Arc::new(DatabaseView {
                state,
                top: Mutex::default(),
                local: Mutex::default(),
                head: Mutex::default(),
                local_writer: AtomicBool::new(false),
                publish: true,
            }),
        };
        if let Some(image) = roots::take_staged() {
            db.restore_roots(&image).map_err(Error::runtime)?;
        } else {
            db.start_write_session().set_top_root(SharedRoot::null())?;
        }
        Ok(db)
    }
    pub fn clone_view(&self) -> Result<Self> {
        Ok(Self {
            view: Arc::new(DatabaseView {
                state: self.view.state.clone(),
                top: Mutex::new(locked(&self.view.top).clone()),
                local: Mutex::new(locked(&self.view.local).clone()),
                head: Mutex::new(locked(&self.view.head).clone()),
                local_writer: AtomicBool::new(false),
                publish: false,
            }),
        })
    }
    pub fn start_read_session(&self) -> ReadSession {
        ReadSession {
            view: self.view.clone(),
        }
    }
    pub fn start_read_session_here(&self) -> Result<ReadSession> {
        Ok(self.start_read_session())
    }
    pub fn start_write_session(&self) -> WriteSession {
        WriteSession {
            read: self.start_read_session(),
        }
    }
    pub fn start_owned_writer(&self) -> Result<OwnedWriter> {
        self.start_write_session().owned_writer()
    }
    pub fn start_thread_session(&self) -> Result<WriteSession> {
        Ok(self.start_write_session())
    }
    pub fn owns(&self, writer: &WriteSession) -> bool {
        Arc::ptr_eq(&self.view, &writer.view)
    }
    pub fn directory(&self) -> &Path {
        &self.view.state.directory
    }
    pub fn get_cache_root(&self) -> CacheRoot {
        self.view.state.cache.clone()
    }
    pub fn is_slow(&self) -> Option<bool> {
        None
    }
    pub fn read_only(&self) -> bool {
        false
    }
    pub fn sync(&self) -> Durability {
        Durability::None
    }
    pub fn usage(&self) -> UsageInfo {
        UsageInfo {
            size_bytes: 0,
            limit_bytes: 0,
            disk_bound: false,
            blocks_reserved: false,
        }
    }
    pub fn health_reader(&self) -> Option<HealthReader> {
        None
    }
    pub fn store_sizes(&self) -> Option<StoreSizes> {
        None
    }
    pub fn address_space(&self) -> Option<AddressSpaceInfo> {
        None
    }
    pub fn on_full(&self, _f: impl Fn(&FullInfo) + Send + Sync + 'static) {}
}

#[derive(Clone, Default)]
pub struct CacheRoot(Arc<Mutex<memory::Map>>);
impl CacheRoot {
    pub fn writable(&self) -> bool {
        true
    }
    pub fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        Ok(locked(&self.0).get(key).cloned())
    }
    pub fn put(&self, key: &[u8], value: &[u8]) -> Result<()> {
        locked(&self.0).insert(key.to_owned(), value.to_owned());
        Ok(())
    }
    pub fn erase(&self, key: &[u8]) -> Result<()> {
        locked(&self.0).remove(key);
        Ok(())
    }
    pub fn clear(&self) -> Result<()> {
        locked(&self.0).clear();
        Ok(())
    }
    pub fn sizes(&self) -> Result<Vec<(Vec<u8>, u64)>> {
        Ok(locked(&self.0)
            .iter()
            .map(|(k, v)| (k.clone(), v.len() as u64))
            .collect())
    }
}

#[cfg(test)]
mod tests;
