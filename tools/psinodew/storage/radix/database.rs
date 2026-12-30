//! Durable root directory v1. Integer fields are little endian. Each root
//! names two radix snapshots (rows and tombstones) and zero or more named
//! child roots. Root IDs are one based, null is zero. Child records precede
//! their parents, allowing reachability and depth checks without recursion.
//! The digest covers the entire directory, including version and identity.
//! Data pages are authenticated separately by the heap when first accessed.
use crate::{locked, pager, Database, DeltaStore, Root, SharedRoot, Tree, Walked, IDENTITY};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use webtri::image::{self, word, Input, MAX_BYTES};

type Result<T> = std::result::Result<T, String>;
const MAGIC: &[u8; 8] = b"PSIRT001";
const MAX_ROOTS: usize = 1 << 18;
const MAX_LINKS: usize = 1 << 20;
const MAX_DEPTH: usize = 256;

thread_local! {
    static STAGED: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
}

/// Consumed once by the next temporary Database::open on this worker. The
/// caller must open the matching heap generation before opening the database.
pub fn stage_open(bytes: Vec<u8>) -> Result<()> {
    if bytes.len() > MAX_BYTES || !bytes.starts_with(MAGIC) {
        return Err("Invalid root directory envelope".into());
    }
    STAGED.with_borrow_mut(|slot| {
        if slot.is_some() {
            return Err("A database open is already staged".into());
        }
        *slot = Some(bytes);
        Ok(())
    })
}

pub fn clear_staged_open() {
    drop(take_staged());
}
pub(super) fn take_staged() -> Option<Vec<u8>> {
    STAGED.with_borrow_mut(Option::take)
}

struct Record {
    size: u32,
    removed: u32,
    depth: usize,
    children: Vec<(Vec<u8>, usize)>,
}

impl Database {
    /// Capture the selected roots only. The caller must retain this heap
    /// generation until its object images and the directory are durable.
    pub fn encode_roots(&self) -> Result<Vec<u8>> {
        if !pager::enabled() {
            return Err("Root encoding requires paged storage".into());
        }
        pager::check()?;
        let top = locked(&self.view.top);
        let head = locked(&self.view.head);
        let local = locked(&self.view.local);
        let mut roots = Vec::new();
        let mut ids = BTreeMap::new();
        let mut selected = [0u32; 3];
        let mut links = 0usize;
        for (slot, shared) in [&*top, &*head, &*local].into_iter().enumerate() {
            let Some(root) = &shared.0 else { continue };
            let mut stack = vec![(root, false)];
            while let Some((node, visited)) = stack.pop() {
                let key = Arc::as_ptr(node);
                if ids.contains_key(&key) {
                    continue;
                }
                if !Arc::ptr_eq(&node.state, &self.view.state) {
                    return Err("Foreign durable root".into());
                }
                if !visited {
                    links = links
                        .checked_add(node.tree.children.len())
                        .ok_or("Too many root links")?;
                    if links > MAX_LINKS {
                        return Err("Too many root links".into());
                    }
                    stack.push((node, true));
                    stack.extend(
                        node.tree
                            .children
                            .values()
                            .rev()
                            .filter_map(|c| c.0.as_ref().map(|r| (r, false))),
                    );
                    continue;
                }
                if roots.len() >= MAX_ROOTS {
                    return Err("Too many database roots".into());
                }
                let mut depth = 1;
                for child in node.tree.children.values().filter_map(|c| c.0.as_ref()) {
                    let (_, d) = ids.get(&Arc::as_ptr(child)).ok_or("Missing child root")?;
                    depth = depth.max(d + 1);
                }
                if depth > MAX_DEPTH {
                    return Err("Database graph too deep".into());
                }
                roots.push(node);
                ids.insert(key, (roots.len() as u32, depth));
            }
            selected[slot] = ids[&Arc::as_ptr(root)].0;
        }
        let mut out = MAGIC.to_vec();
        out.extend_from_slice(IDENTITY);
        for id in selected {
            word(&mut out, id);
        }
        word(&mut out, roots.len() as u32);
        let mut forest = Vec::with_capacity(roots.len() * 2);
        for root in roots {
            let tree = &root.tree;
            word(&mut out, tree.rows.size());
            word(&mut out, tree.removed);
            word(&mut out, tree.children.len() as u32);
            for (key, child) in &tree.children {
                if key.len() >= Walked::LONGEST || out.len() + key.len() + 8 > MAX_BYTES {
                    return Err("Invalid root key or directory too large".into());
                }
                word(&mut out, key.len() as u32);
                out.extend_from_slice(key);
                word(
                    &mut out,
                    child.0.as_ref().map_or(0, |c| ids[&Arc::as_ptr(c)].0),
                );
            }
            forest.extend(tree.rows.root_pair()?);
        }
        image::encode(&mut out, &forest)?;
        if out.len() + 32 > MAX_BYTES {
            return Err("Root directory too large".into());
        }
        let digest = image::digest(&out);
        out.extend_from_slice(&digest);
        Ok(out)
    }

    /// Install a checked graph into this database without materializing any
    /// keys or values. On failure none of the previous roots is replaced.
    pub fn restore_roots(&self, bytes: &[u8]) -> Result<()> {
        if !pager::enabled() || self.view.local_writer.load(Ordering::Acquire) {
            return Err("Root restore requires an idle paged database".into());
        }
        pager::check()?;
        if bytes.len() < 32 || bytes.len() > MAX_BYTES {
            return Err("Invalid root directory size".into());
        }
        let (body, digest) = bytes.split_at(bytes.len() - 32);
        if image::digest(body).as_slice() != digest {
            return Err("Root directory digest mismatch".into());
        }
        let mut input = Input(body);
        if input.take(MAGIC.len())? != MAGIC || input.take(IDENTITY.len())? != IDENTITY {
            return Err("Incompatible root directory".into());
        }
        let selected = [
            input.word()? as usize,
            input.word()? as usize,
            input.word()? as usize,
        ];
        let count = input.word()? as usize;
        if count > MAX_ROOTS
            || count > input.0.len() / 28
            || selected[0] == 0
            || selected.iter().any(|&id| id > count)
        {
            return Err("Invalid database root count or slot".into());
        }
        let mut referenced = vec![false; count + 1];
        referenced[0] = true;
        for id in selected {
            referenced[id] = true;
        }
        let mut links = 0usize;
        let mut records = Vec::<Record>::with_capacity(count);
        let mut counts = Vec::with_capacity(count * 2);
        for i in 0..count {
            let size = input.word()?;
            let removed = input.word()?;
            let n = input.word()? as usize;
            if removed > size
                || n > (size - removed) as usize
                || n > MAX_LINKS - links
                || n > input.0.len() / 8
            {
                return Err("Invalid durable tree size or links".into());
            }
            links += n;
            let mut record = Record {
                size,
                removed,
                depth: 1,
                children: Vec::with_capacity(n),
            };
            for _ in 0..n {
                let len = input.word()? as usize;
                if len >= Walked::LONGEST {
                    return Err("Oversized root key".into());
                }
                let key = input.take(len)?;
                let child = input.word()? as usize;
                if child > i
                    || record
                        .children
                        .last()
                        .is_some_and(|(prev, _)| prev.as_slice() >= key)
                {
                    return Err("Invalid child order or forward root link".into());
                }
                if child != 0 {
                    record.depth = record.depth.max(records[child - 1].depth + 1);
                    if record.depth > MAX_DEPTH {
                        return Err("Database graph too deep".into());
                    }
                    referenced[child] = true;
                }
                record.children.push((key.to_vec(), child));
            }
            counts.extend([size, removed]);
            records.push(record);
        }
        if !referenced.into_iter().all(|v| v) || records[selected[0] - 1].size == 0 {
            return Err("Unreachable or empty manifest root".into());
        }
        let mut forest = image::decode(input, &counts)?.into_iter();
        let mut roots = Vec::with_capacity(count + 1);
        roots.push(SharedRoot::null());
        for r in records {
            let rows = DeltaStore::from_roots(
                forest.next().ok_or("Missing data root")?,
                forest.next().ok_or("Missing tombstone root")?,
                r.size,
            );
            let children = r
                .children
                .into_iter()
                .map(|(k, id)| (k, roots[id].clone()))
                .collect();
            let tree = Arc::new(Tree {
                rows,
                removed: r.removed,
                children,
            });
            roots.push(SharedRoot(Some(Arc::new(Root {
                state: self.view.state.clone(),
                tree,
            }))));
        }
        let mut top = locked(&self.view.top);
        let mut head = locked(&self.view.head);
        let mut local = locked(&self.view.local);
        *top = roots[selected[0]].clone();
        *head = roots[selected[1]].clone();
        *local = roots[selected[2]].clone();
        Ok(())
    }
}
