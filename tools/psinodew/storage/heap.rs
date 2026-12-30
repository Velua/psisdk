//! Single-owner PsiTri page heap. Logical addresses never name a cache slot.
//! Object reads are owned. Nothing lent to an engine operation aliases an
//! evictable frame. The OPFS host publishes pages and the chain head together.
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Arc, Mutex},
};

type Result<T> = std::result::Result<T, String>;
const SEGMENT: usize = 32 << 20;
const LIMIT: u64 = 32u64 << 40;
const GRAIN: u64 = 128;

#[cfg(target_arch = "wasm32")]
mod disk {
    #[link(wasm_import_module = "pager")]
    extern "C" {
        #[link_name = "read"]
        fn get(off: f64, out: *mut u8, n: usize) -> i32;
        #[link_name = "write"]
        fn put(off: f64, src: *const u8, n: usize) -> i32;
        #[link_name = "flush"]
        fn sync() -> i32;
    }
    // Imported operations are synchronous, own no pointer and use only the
    // supplied range. Caller holds exclusive access to the cache here.
    pub fn read(at: u64, out: &mut [u8]) -> bool {
        unsafe { get(at as f64, out.as_mut_ptr(), out.len()) == out.len() as i32 }
    }
    pub fn write(at: u64, src: &[u8]) -> bool {
        unsafe { put(at as f64, src.as_ptr(), src.len()) == src.len() as i32 }
    }
    pub fn flush() -> bool {
        unsafe { sync() == 0 }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod disk {
    // Unit-test file, per thread. Only the Wasm target has an OPFS host.
    use std::cell::RefCell;
    thread_local! { pub static FILE: RefCell<Vec<u8>>=const{RefCell::new(Vec::new())}; }
    pub fn read(at: u64, out: &mut [u8]) -> bool {
        FILE.with_borrow(|f| match f.get(at as usize..at as usize + out.len()) {
            Some(src) => {
                out.copy_from_slice(src);
                true
            }
            None => false,
        })
    }
    pub fn write(at: u64, src: &[u8]) -> bool {
        FILE.with_borrow_mut(|f| {
            let end = at as usize + src.len();
            if f.len() < end {
                f.resize(end, 0);
            }
            f[at as usize..end].copy_from_slice(src);
            true
        })
    }
    pub fn flush() -> bool {
        true
    }
}

type Shared = Arc<Mutex<Heap>>;
thread_local! {
    static ACTIVE: RefCell<Option<Shared>>=const{RefCell::new(None)};
    static FAULT: RefCell<Option<String>>=const{RefCell::new(None)};
}

// The imported DeltaStore interface includes infallible cursor methods. Any
// I/O error there poisons this instance before an operation can return bytes.
pub fn poison(error: String) {
    FAULT.with_borrow_mut(|e| {
        e.get_or_insert(error);
    });
}
pub fn check() -> Result<()> {
    FAULT.with_borrow(|e| e.clone().map_or(Ok(()), Err))
}
pub fn enabled() -> bool {
    ACTIVE.with_borrow(Option::is_some)
}
pub fn enable(page: usize, cache: usize) -> Result<()> {
    ACTIVE.with_borrow_mut(|a| {
        if a.is_some() {
            return Err("Page cache already configured".into());
        }
        *a = Some(Arc::new(Mutex::new(Heap::new(page, cache)?)));
        Ok(())
    })
}
pub fn stats(flush: bool) -> Result<Stats> {
    check()?;
    ACTIVE.with_borrow(|a| {
        let mut h = a
            .as_ref()
            .ok_or("OPFS disabled")?
            .lock()
            .map_err(|_| "Page cache unavailable")?;
        if flush {
            h.flush()?;
        }
        Ok(h.stats.clone())
    })
}
pub fn scanning(on: bool) {
    ACTIVE.with_borrow(|a| {
        if let Some(h) = a {
            let mut h = h.lock().unwrap();
            if on {
                h.scans += 1;
            } else {
                h.scans -= 1;
            }
        }
    });
}
#[derive(Clone, Default, Debug)]
pub struct Stats {
    pub page_bytes: usize,
    pub cache_bytes: usize,
    pub peak_resident_bytes: usize,
    pub hits: u64,
    pub misses: u64,
    pub reads: u64,
    pub writes: u64,
    pub flushes: u64,
    pub evictions: u64,
    pub promotions: u64,
    pub protected_hits: u64,
    pub scan_misses: u64,
    pub live_bytes: u64,
    pub peak_live_bytes: u64,
    pub file_bytes: u64,
    pub peak_objects: u64,
    pub objects: u64,
    pub read_bytes: u64,
    pub write_bytes: u64,
}

#[derive(Default)]
struct Slot {
    page: Option<u32>,
    dirty: bool,
    recent: bool,
    heat: u8,
}
struct Segment {
    // Zero means absent. All other entries are one-based frame numbers.
    frames: Box<[u16]>,
    resident: usize,
}
struct Heap {
    stats: Stats,
    frames: Vec<Slot>,
    // Allocate the frame payloads on demand. Keep empty frames on a
    // free list so even the scan path uses the full budget before spilling.
    data: Vec<Vec<u8>>,
    vacant: Vec<usize>,
    pending_writes: bool,
    // Segment tables are allocated only for segments with resident frames.
    directory: Vec<Option<Segment>>,
    tags: BTreeMap<u32, [u8; 32]>,
    hand: usize,
    scan_window: VecDeque<usize>,
    age_hand: usize,
    hot: usize,
    scans: usize,
    end: u64,
    free: BTreeMap<u64, u64>,
    by_size: BTreeSet<(u64, u64)>,
}
impl Heap {
    fn new(page: usize, cache: usize) -> Result<Self> {
        if !matches!(page, 16384 | 32768 | 65536 | 131072)
            || !(1 << 20..=512 << 20).contains(&cache)
            || cache % page != 0
            || cache / page < 8
        {
            return Err("Invalid OPFS page size or frame budget".into());
        }
        let n = cache / page;
        Ok(Self {
            stats: Stats {
                page_bytes: page,
                cache_bytes: cache,
                ..Default::default()
            },
            frames: (0..n).map(|_| Slot::default()).collect(),
            data: Vec::with_capacity(n),
            vacant: Vec::new(),
            pending_writes: false,
            directory: Vec::new(),
            tags: BTreeMap::new(),
            hand: 0,
            scan_window: VecDeque::new(),
            age_hand: 0,
            hot: 0,
            scans: 0,
            end: 0,
            free: BTreeMap::new(),
            by_size: BTreeSet::new(),
        })
    }
    fn lookup(&self, page: u32) -> Option<usize> {
        let width = SEGMENT / self.stats.page_bytes;
        let seg = self.directory.get(page as usize / width)?.as_ref()?;
        (seg.frames[page as usize % width] as usize).checked_sub(1)
    }
    fn map(&mut self, page: u32, slot: Option<usize>) {
        let width = SEGMENT / self.stats.page_bytes;
        let i = page as usize / width;
        if i >= self.directory.len() {
            self.directory.resize_with(i + 1, || None);
        }
        let s = self.directory[i].get_or_insert_with(|| Segment {
            frames: vec![0; width].into_boxed_slice(),
            resident: 0,
        });
        let ptr = &mut s.frames[page as usize % width];
        if let Some(n) = slot {
            debug_assert_eq!(*ptr, 0);
            *ptr = (n + 1) as u16;
            s.resident += 1;
        } else {
            debug_assert!(*ptr != 0);
            *ptr = 0;
            s.resident -= 1;
            if s.resident == 0 {
                self.directory[i] = None;
            }
        }
    }
    // Decay a protected page on each pass. Recently reused pages get a
    // second chance. The protected set can never consume the recent window.
    fn age(&mut self) {
        let i = self.age_hand;
        self.age_hand = (i + 1) % self.frames.len();
        let s = &mut self.frames[i];
        if s.heat > 0 {
            s.heat /= 2;
            if s.heat == 0 {
                self.hot -= 1;
            }
        }
    }
    fn touch(&mut self, n: usize, write: bool) {
        if self.scans != 0 {
            return;
        }
        if self.frames[n].heat != 0 {
            self.stats.protected_hits += 1;
            self.frames[n].heat = self.frames[n].heat.saturating_add(1).min(31);
        } else if self.frames[n].recent && !write {
            while self.hot >= self.frames.len() * 3 / 4 {
                self.age();
            }
            self.hot += 1;
            self.frames[n].heat = 2;
            self.stats.promotions += 1;
        }
        self.frames[n].recent = true;
    }
    fn slot(&mut self) -> Result<usize> {
        if let Some(i) = self.vacant.pop() {
            return Ok(i);
        }
        let i = self.data.len();
        if i < self.frames.len() {
            let mut bytes = Vec::new();
            bytes
                .try_reserve_exact(self.stats.page_bytes)
                .map_err(|_| "Insufficient memory for an OPFS cache page")?;
            bytes.resize(self.stats.page_bytes, 0);
            self.stats.peak_resident_bytes += bytes.len();
            self.data.push(bytes);
            return Ok(i);
        }
        if self.scans == 0 {
            return Ok(self.victim());
        }
        // Only borrow a scan window once the cache is full. Recycle the
        // oldest scan miss unless ordinary accesses have since reused it.
        self.stats.scan_misses += 1;
        let limit = (self.frames.len() / 20).max(1);
        let prior =
            (self.scan_window.len() == limit).then(|| self.scan_window.pop_front().unwrap());
        let i = prior
            .filter(|&i| {
                let s = &self.frames[i];
                s.heat == 0 && !s.recent
            })
            .unwrap_or_else(|| self.victim());
        self.scan_window.push_back(i);
        Ok(i)
    }
    fn victim(&mut self) -> usize {
        self.age();
        loop {
            let i = self.hand;
            self.hand = (i + 1) % self.frames.len();
            let s = &mut self.frames[i];
            if s.heat != 0 {
                continue;
            }
            if !s.recent {
                return i;
            }
            s.recent = false;
        }
    }
    fn writeback(&mut self, n: usize) -> Result<()> {
        let ps = self.stats.page_bytes;
        let s = &mut self.frames[n];
        if !s.dirty {
            return Ok(());
        }
        let page = s.page.unwrap();
        let at = page as u64 * ps as u64;
        let bytes = self.data[n].as_slice();
        if !disk::write(at, bytes) {
            return Err("Short OPFS page write".into());
        }
        self.tags.insert(page, Sha256::digest(bytes).into());
        self.stats.file_bytes = self.stats.file_bytes.max(at + ps as u64);
        self.pending_writes = true;
        self.stats.writes += 1;
        self.stats.write_bytes += ps as u64;
        s.dirty = false;
        Ok(())
    }
    // Report failures of preceding evictions without writing resident pages.
    fn flush(&mut self) -> Result<()> {
        if self.pending_writes {
            if !disk::flush() {
                return Err("OPFS flush failed".into());
            }
            self.pending_writes = false;
            self.stats.flushes += 1;
        }
        Ok(())
    }
    fn unmap(&mut self, n: usize, page: u32) {
        self.map(page, None);
        if self.frames[n].heat != 0 {
            self.hot -= 1;
        }
        self.frames[n] = Slot::default();
    }
    fn frame(&mut self, page: u32, write: bool) -> Result<usize> {
        if let Some(n) = self.lookup(page) {
            self.stats.hits += 1;
            self.touch(n, write);
            return Ok(n);
        }
        self.stats.misses += 1;
        let n = self.slot()?;
        let ps = self.stats.page_bytes;
        if let Some(old) = self.frames[n].page {
            self.writeback(n)?;
            self.unmap(n, old);
            self.stats.evictions += 1;
        }
        let bytes = self.data[n].as_mut_slice();
        if let Some(hash) = self.tags.get(&page) {
            if !disk::read(page as u64 * ps as u64, bytes) {
                return Err("Short OPFS page read".into());
            }
            if &<[u8; 32]>::from(Sha256::digest(&*bytes)) != hash {
                return Err("OPFS page digest mismatch".into());
            }
            self.stats.reads += 1;
            self.stats.read_bytes += ps as u64;
        } else if write {
            bytes.fill(0);
        } else {
            return Err("Missing OPFS page".into());
        }
        self.frames[n] = Slot {
            page: Some(page),
            dirty: false,
            recent: self.scans == 0,
            heat: 0,
        };
        self.map(page, Some(n));
        Ok(n)
    }
    fn read(&mut self, mut at: u64, mut out: &mut [u8]) -> Result<()> {
        let ps = self.stats.page_bytes;
        while !out.is_empty() {
            let page = (at / ps as u64) as u32;
            let offset = (at % ps as u64) as usize;
            let len = out.len().min(ps - offset);
            let frame = self.frame(page, false)?;
            out[..len].copy_from_slice(&self.data[frame][offset..offset + len]);
            out = &mut out[len..];
            at += len as u64;
        }
        Ok(())
    }
    fn write(&mut self, mut at: u64, mut src: &[u8]) -> Result<()> {
        let ps = self.stats.page_bytes;
        while !src.is_empty() {
            let page = (at / ps as u64) as u32;
            let offset = (at % ps as u64) as usize;
            let len = src.len().min(ps - offset);
            let frame = self.frame(page, true)?;
            self.data[frame][offset..offset + len].copy_from_slice(&src[..len]);
            self.frames[frame].dirty = true;
            src = &src[len..];
            at += len as u64;
        }
        Ok(())
    }
    fn remove_extent(&mut self, at: u64, len: u64) {
        assert_eq!(self.free.remove(&at), Some(len));
        assert!(self.by_size.remove(&(len, at)));
    }
    fn insert_extent(&mut self, at: u64, len: u64) {
        if len != 0 {
            self.free.insert(at, len);
            self.by_size.insert((len, at));
        }
    }
    fn allocate(&mut self, len: u64) -> Result<u64> {
        let at = if let Some(&(size, start)) = self.by_size.range((len, 0)..).next() {
            self.remove_extent(start, size);
            self.insert_extent(start + len, size - len);
            start
        } else {
            let start = self.end;
            self.end = start
                .checked_add(len)
                .filter(|n| *n <= LIMIT)
                .ok_or("Logical OPFS address limit")?;
            start
        };
        self.stats.objects += 1;
        self.stats.peak_objects = self.stats.peak_objects.max(self.stats.objects);
        self.stats.live_bytes += len;
        self.stats.peak_live_bytes = self.stats.peak_live_bytes.max(self.stats.live_bytes);
        Ok(at)
    }
    fn release(&mut self, mut at: u64, mut len: u64) {
        // Only the pages touched by this drop can become newly vacant.
        let ps = self.stats.page_bytes as u64;
        let first = at / ps;
        let last = (at + len).div_ceil(ps);
        self.stats.live_bytes -= len;
        self.stats.objects -= 1;
        if let Some((&prev, &size)) = self.free.range(..at).next_back() {
            if prev + size == at {
                self.remove_extent(prev, size);
                at = prev;
                len += size;
            }
        }
        if let Some(&size) = self.free.get(&(at + len)) {
            self.remove_extent(at + len, size);
            len += size;
        }
        // The merged free interval may now cover an entire page. A tail
        // also frees its final partial page if the prefix is unused.
        let tail = at + len == self.end;
        let stop = if tail {
            last
        } else {
            last.min((at + len) / ps)
        };
        for page in first.max(at.div_ceil(ps))..stop {
            let page = page as u32;
            self.tags.remove(&page);
            if let Some(n) = self.lookup(page) {
                self.unmap(n, page);
                self.vacant.push(n);
            }
        }
        if tail {
            self.end = at;
        } else {
            self.insert_extent(at, len);
        }
    }
}

fn with_heap<T>(f: impl FnOnce(&mut Heap) -> Result<T>) -> Result<T> {
    check()?;
    let heap = ACTIVE.with_borrow(|a| a.clone()).ok_or("No page cache")?;
    let mut h = heap.lock().map_err(|_| "Page cache unavailable")?;
    f(&mut h)
}

// Freeze the logical page directory. Dirty frames stay resident. The host
// publishes the physical copy-on-write map and database roots together.
pub fn save_metadata() -> Result<Vec<u8>> {
    with_heap(|h| {
        for n in 0..h.data.len() {
            h.writeback(n)?;
        }
        h.flush()?;
        let mut hot: Vec<_> = h
            .frames
            .iter()
            .filter_map(|s| {
                s.page
                    .filter(|_| s.heat != 0)
                    .map(|p| (s.heat, s.recent, p))
            })
            .collect();
        hot.sort_unstable_by(|a, b| b.cmp(a));
        hot.truncate((h.frames.len() / 4).min((1 << 20) / h.stats.page_bytes));
        let mut out = Vec::new();
        for n in [h.stats.page_bytes, h.tags.len(), hot.len()] {
            out.extend((n as u32).to_le_bytes());
        }
        for (p, digest) in &h.tags {
            out.extend(p.to_le_bytes());
            out.extend(digest);
        }
        for (_, _, p) in hot {
            out.extend(p.to_le_bytes());
        }
        Ok(out)
    })
}

pub fn live_pages() -> Result<Vec<u8>> {
    with_heap(|h| Ok(h.tags.keys().flat_map(|p| p.to_le_bytes()).collect()))
}

pub fn load_metadata(data: &[u8]) -> Result<Vec<u32>> {
    with_heap(|h| {
        let word = |b: &[u8]| u32::from_le_bytes(b[..4].try_into().unwrap());
        if h.end != 0
            || !h.tags.is_empty()
            || data.len() < 12
            || word(data) as usize != h.stats.page_bytes
        {
            return Err("Persistent page geometry mismatch".into());
        }
        let count = word(&data[4..]) as usize;
        let hot = word(&data[8..]) as usize;
        if hot > (1 << 20) / h.stats.page_bytes
            || count > (data.len() - 12) / 36
            || 12 + count * 36 + hot * 4 != data.len()
        {
            return Err("Invalid page directory length".into());
        }
        let (pages, hints) = data[12..].split_at(count * 36);
        for row in pages.chunks_exact(36) {
            let p = word(row);
            let end = (p as u64 + 1) * h.stats.page_bytes as u64;
            if end > LIMIT || h.tags.insert(p, row[4..].try_into().unwrap()).is_some() {
                return Err("Invalid page directory entry".into());
            }
            h.stats.file_bytes = h.stats.file_bytes.max(end);
        }
        Ok(hints.chunks_exact(4).map(word).collect())
    })
}

pub fn finish_reopen(hints: &[u32]) -> Result<usize> {
    with_heap(|h| {
        // Some saved frames may have belonged exclusively to short-lived
        // revisions. Keep only pages still occupied by restored objects.
        let ps = h.stats.page_bytes as u64;
        let free = &h.free;
        let end = h.end;
        h.tags.retain(|&p, _| {
            let at = p as u64 * ps;
            at < end
                && !free
                    .range(..=at)
                    .next_back()
                    .is_some_and(|(s, n)| s + n >= at + ps)
        });
        let mut count = 0;
        for &p in hints.iter().take(h.frames.len() / 4) {
            if h.lookup(p).is_none() && h.tags.contains_key(&p) {
                let n = h.frame(p, false)?;
                h.touch(n, false);
                count += 1;
            }
        }
        Ok(count)
    })
}

struct Extent {
    heap: Shared,
    at: u64,
    len: usize,
}
impl Drop for Extent {
    fn drop(&mut self) {
        if let Ok(mut h) = self.heap.lock() {
            h.release(self.at, rounded(self.len));
        }
    }
}
fn rounded(n: usize) -> u64 {
    (n.max(1) as u64).div_ceil(GRAIN) * GRAIN
}

#[derive(Clone)]
pub struct Blob(Arc<Extent>);
impl std::fmt::Debug for Blob {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Blob")
            .field(&self.0.at)
            .field(&self.0.len)
            .finish()
    }
}
impl Blob {
    pub fn location(&self) -> (u64, usize) {
        (self.0.at, self.0.len)
    }

    // Restore a unique control block, reserving its fixed logical address
    // without reading its payload. A second claim on any grain is invalid.
    pub fn reopen(at: u64, len: usize) -> Result<Self> {
        check()?;
        let heap = ACTIVE.with_borrow(|a| a.clone()).ok_or("No page cache")?;
        {
            let mut h = heap.lock().map_err(|_| "Page cache unavailable")?;
            if at % GRAIN != 0 || len as u64 > LIMIT {
                return Err("Invalid persistent extent".into());
            }
            let size = rounded(len);
            let stop = at
                .checked_add(size)
                .filter(|n| *n <= LIMIT)
                .ok_or("Extent outside heap")?;
            let ps = h.stats.page_bytes as u64;
            if len != 0
                && (at / ps..stop.div_ceil(ps)).any(|page| !h.tags.contains_key(&(page as u32)))
            {
                return Err("Missing persistent page".into());
            }
            if at >= h.end {
                let old = h.end;
                h.insert_extent(old, at - old);
                h.end = stop;
            } else {
                let (&start, &space) = h
                    .free
                    .range(..=at)
                    .next_back()
                    .filter(|(p, n)| **p + **n >= stop)
                    .ok_or("Overlapping persistent extents")?;
                h.remove_extent(start, space);
                h.insert_extent(start, at - start);
                h.insert_extent(stop, start + space - stop);
            }
            h.stats.objects += 1;
            h.stats.peak_objects = h.stats.peak_objects.max(h.stats.objects);
            h.stats.live_bytes += size;
            h.stats.peak_live_bytes = h.stats.peak_live_bytes.max(h.stats.live_bytes);
        }
        Ok(Self(Arc::new(Extent { heap, at, len })))
    }
    pub fn new(bytes: &[u8]) -> Result<Self> {
        check()?;
        let heap = ACTIVE.with_borrow(|a| a.clone()).ok_or("No page cache")?;
        let at = {
            let mut h = heap.lock().map_err(|_| "Page cache unavailable")?;
            let len = rounded(bytes.len());
            let at = h.allocate(len)?;
            if let Err(e) = h.write(at, bytes) {
                h.release(at, len);
                poison(e.clone());
                return Err(e);
            }
            at
        };
        Ok(Self(Arc::new(Extent {
            heap,
            at,
            len: bytes.len(),
        })))
    }
    pub fn read(&self) -> Result<Vec<u8>> {
        check()?;
        let mut out = vec![0; self.0.len];
        let mut h = self.0.heap.lock().map_err(|_| "Page cache unavailable")?;
        if let Err(e) = h.read(self.0.at, &mut out) {
            poison(e.clone());
            return Err(e);
        }
        Ok(out)
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    #[test]
    fn no_spill_until_all_frames_are_occupied() {
        for ps in [16384, 32768, 65536, 131072] {
            let budget = 1 << 20;
            let mut h = Heap::new(ps, budget).unwrap();
            assert!(h.data.is_empty());
            // Touch all the frames, including those a long scan may reuse
            // under pressure, and perform a commit barrier after each step.
            for page in 0..budget / ps {
                h.write((page * ps) as u64, &[page as u8; 8]).unwrap();
                h.flush().unwrap();
                assert_eq!(h.data.len(), page + 1);
            }
            h.scans = 1;
            let mut out = [0; 8];
            for page in (0..budget / ps).rev() {
                h.read((page * ps) as u64, &mut out).unwrap();
                assert_eq!(out, [page as u8; 8]);
            }
            h.scans = 0;
            assert_eq!(
                (
                    h.stats.reads,
                    h.stats.writes,
                    h.stats.evictions,
                    h.stats.flushes
                ),
                (0, 0, 0, 0)
            );
            h.write(budget as u64, &[65]).unwrap();
            assert_eq!((h.stats.evictions, h.stats.writes), (1, 1));
            h.flush().unwrap();
            h.flush().unwrap();
            assert_eq!((h.stats.writes, h.stats.flushes), (1, 1));
            assert_eq!(h.stats.peak_resident_bytes, budget);
        }
    }
    #[test]
    fn release_only_fully_free_pages_including_partial_tail() {
        const PS: usize = 65536;
        let mut h = Heap::new(PS, 1 << 20).unwrap();
        let page = PS as u64;
        let front = h.allocate(128).unwrap();
        let middle = h.allocate(3 * page - 256).unwrap();
        let back = h.allocate(128).unwrap();
        let other = h.allocate(13 * page).unwrap();
        h.write(front, &[71; 128]).unwrap();
        h.write(middle, &vec![3; 3 * PS - 256]).unwrap();
        h.write(back, &[27; 128]).unwrap();
        h.write(other, &vec![4; 13 * PS]).unwrap();
        let mut buf = [0; 128];
        h.read(page, &mut buf).unwrap();
        assert_eq!(h.hot, 1);
        h.release(middle, 3 * page - 256);
        assert_eq!(h.hot, 0);
        assert!(h.lookup(1).is_none());
        h.read(front, &mut buf).unwrap();
        assert_eq!(buf, [71; 128]);
        h.read(back, &mut buf).unwrap();
        assert_eq!(buf, [27; 128]);
        let tail = h.allocate(page).unwrap();
        h.write(tail, &vec![7; PS]).unwrap();
        assert_eq!(h.stats.writes, 0);
        // Reuse the old partially occupied span. Its previously unused page
        // must still consume a frame before the heap can spill.
        h.release(tail, page);
        h.release(front, 128);
        h.release(back, 128);
        h.release(other, 13 * page);
        let end = h.allocate(128).unwrap();
        h.write(end, &[2; 128]).unwrap();
        h.release(end, 128);
        assert_eq!(h.vacant.len(), h.frames.len());
        assert_eq!(h.stats.peak_resident_bytes, 1 << 20);
        h.flush().unwrap();
        assert_eq!((h.stats.reads, h.stats.writes, h.stats.flushes), (0, 0, 0));
    }
    #[test]
    fn dropped_spill_is_never_reloaded() {
        const PS: usize = 65536;
        let mut h = Heap::new(PS, 1 << 20).unwrap();
        let at = h.allocate((2 << 20) + 128).unwrap();
        h.write(at, &[5; (2 << 20) + 128]).unwrap();
        assert!(!h.tags.is_empty());
        h.release(at, (2 << 20) + 128);
        assert!(h.tags.is_empty());
        assert!(h.directory.iter().all(Option::is_none));
        let next = h.allocate(128).unwrap();
        assert_eq!(next, at);
        h.write(next, &[17; 128]).unwrap();
        assert_eq!(h.stats.reads, 0);
    }
    #[test]
    fn cross_page_extent_reuse_and_multi_segment_translation() {
        for ps in [16384, 32768, 65536, 131072] {
            let mut h = Heap::new(ps, 1 << 20).unwrap();
            let first = h.allocate(128).unwrap();
            let second = h.allocate((ps * 3) as u64).unwrap();
            let third = h.allocate(128).unwrap();
            let bytes: Vec<_> = (0..ps * 3).map(|i| (i % 251) as u8).collect();
            h.write(second, &bytes).unwrap();
            let mut out = vec![0; bytes.len()];
            h.read(second, &mut out).unwrap();
            assert_eq!(bytes, out);
            h.release(second, (ps * 3) as u64);
            h.release(first, 128);
            assert_eq!(h.allocate(128 + 3 * ps as u64).unwrap(), first);
            h.release(third, 128);
            h.release(first, 128 + 3 * ps as u64);
            assert_eq!((h.end, h.stats.live_bytes), (0, 0));
            // Two widely separated segments map to distinct frames even at
            // the very end of the logical address space.
            let lo = SEGMENT as u64 - 32;
            let hi = LIMIT - 128;
            h.write(lo, &[33; 128]).unwrap();
            h.write(hi, &[41; 128]).unwrap();
            h.read(lo, &mut out[..128]).unwrap();
            assert_eq!(out[..128], [33; 128]);
            h.read(hi, &mut out[..128]).unwrap();
            assert_eq!(out[..128], [41; 128]);
            assert!(h.stats.peak_resident_bytes <= 1 << 20);
        }
    }
    #[test]
    fn hot_pages_survive_scans_then_age_out() {
        let ps = 65536;
        let mut h = Heap::new(ps, 1 << 20).unwrap();
        let mut b = [0u8; 4];
        for i in 0..96u32 {
            h.write(i as u64 * ps as u64, &i.to_le_bytes()).unwrap();
        }
        for _ in 0..12 {
            for i in 0..4u64 {
                h.read(i * ps as u64, &mut b).unwrap();
            }
        }
        assert!(h.hot >= 4);
        h.scans = 1;
        for i in 0..96u32 {
            h.read(i as u64 * ps as u64, &mut b).unwrap();
            assert_eq!(u32::from_le_bytes(b), i);
        }
        h.scans = 0;
        assert!((0..4).all(|p| h.lookup(p).is_some()));
        assert!(h.stats.scan_misses > 0);
        // No permanent hot pins after the workload changes.
        for i in 4..96u32 {
            h.read(i as u64 * ps as u64, &mut b).unwrap();
        }
        assert!((0..4).all(|p| h.lookup(p).is_none()));
        assert_eq!(h.stats.peak_resident_bytes, 1 << 20);
        assert!(h.stats.protected_hits > 0 && h.stats.evictions > 0);
    }
    #[test]
    fn refuse_corruption_and_torn_pages() {
        for truncate in [true, false] {
            let mut h = Heap::new(65536, 1 << 20).unwrap();
            let first = h.allocate((1 << 21) - 65536).unwrap();
            let last = h.allocate(65536).unwrap();
            h.write(first, &[12; 1 << 21]).unwrap();
            // Keep a free frame for the reload so a dirty eviction cannot
            // extend the deliberately truncated file before the short read.
            h.release(last, 65536);
            h.flush().unwrap();
            assert_eq!(h.lookup(0), None);
            disk::FILE.with_borrow_mut(|f| if truncate { f.truncate(120) } else { f[8] ^= 1 });
            let err = h.read(0, &mut [0; 128]).unwrap_err();
            assert!(err.contains(if truncate { "Short" } else { "digest" }));
        }
    }
    #[test]
    fn reject_invalid_sizes_before_allocating() {
        for (page, cap) in [
            (0, 0),
            (3000, 1 << 22),
            (1 << 16, 1 << 30),
            (1 << 14, 1024),
            (1 << 16, (1 << 24) + 1),
        ] {
            assert!(Heap::new(page, cap).is_err());
        }
    }
}
