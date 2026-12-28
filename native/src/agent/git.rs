//! Local Git object exchange for the editor's draftGit. Only read local
//! heads and SHA-1 objects reachable from them. Never consult hooks, config,
//! remotes, alternates, filters, or external git. No in-place checkout.
use crate::Tree;
use anyhow::{Context, Result, bail, ensure};
use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use rustix::{
    fs::{CWD, Dir, Mode, OFlags, openat},
    io::Errno,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
};

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC)
    .union(OFlags::NONBLOCK);
const MIB: usize = 1024 * 1024;
const LIMIT: usize = 30000;
fn hex(data: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut value = String::with_capacity(data.len() * 2);
    for byte in data {
        value.push(DIGITS[(byte >> 4) as usize] as char);
        value.push(DIGITS[(byte & 15) as usize] as char);
    }
    value
}
fn is_id(id: &str) -> bool {
    id.len() == 40
        && id
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn branch(name: &str) -> Result<&str> {
    ensure!(
        name.len() <= 240
            && !matches!(name, "HEAD" | "")
            && !name.starts_with('-')
            && !name.contains("..")
            && name.split('/').all(|s| !s.is_empty()
                && !s.starts_with('.')
                && !s.ends_with('.')
                && !s.ends_with(".lock")
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))),
        "Unsupported local branch name"
    );
    Ok(name)
}
fn child(root: &File, name: &str, dir: bool) -> Result<Option<File>> {
    ensure!(
        !name.contains('/') && !matches!(name, "." | ".." | ""),
        "Invalid Git component"
    );
    let flags = if dir { READ | OFlags::DIRECTORY } else { READ };
    match openat(root, name, flags, Mode::empty()) {
        Ok(fd) => Ok(Some(fd.into())),
        Err(Errno::NOENT) => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn bounded(stream: impl Read, cap: usize) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    stream.take(cap as u64 + 1).read_to_end(&mut out)?;
    ensure!(out.len() <= cap, "Git snapshot exceeds byte limit");
    Ok(out)
}
fn read(file: File, cap: usize) -> Result<Vec<u8>> {
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= cap as u64,
        "Expected bounded regular Git input"
    );
    bounded(file, cap)
}
fn loose_refs(
    dir: &File,
    prefix: &str,
    refs: &mut BTreeMap<String, String>,
    depth: usize,
    visited: &mut usize,
) -> Result<()> {
    ensure!(depth <= 16, "Nested Git refs too deep");
    for entry in Dir::read_from(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_str()?;
        if name.starts_with('.') || name.ends_with(".lock") {
            continue;
        }
        *visited += 1;
        ensure!(*visited <= 1024, "Too many Git refs");
        let key = format!("{prefix}{name}");
        branch(&key)?;
        let file = child(dir, name, false)?.context("Missing local branch")?;
        if file.metadata()?.is_dir() {
            loose_refs(&file, &format!("{key}/"), refs, depth + 1, visited)?;
        } else {
            let id = String::from_utf8(read(file, 256)?)?;
            ensure!(is_id(id.trim()), "Invalid local branch");
            refs.insert(key, id.trim().to_string());
            ensure!(refs.len() <= 256, "Too many Git branches");
        }
    }
    Ok(())
}

pub(super) struct Reader {
    pub info: Value,
    root: File,
    refs: BTreeMap<String, String>,
}
impl Reader {
    pub fn open(root: &Path) -> Result<Option<Self>> {
        let dir: File = openat(CWD, root, READ | OFlags::DIRECTORY, Mode::empty())?.into();
        let Some(git) = child(&dir, ".git", true).context("Use a standalone Git directory")? else {
            return Ok(None);
        };
        let mut refs = BTreeMap::new();
        if let Some(f) = child(&git, "packed-refs", false)? {
            for line in std::str::from_utf8(&read(f, 4 * MIB)?)?.lines() {
                if let Some((id, name)) = line.split_once(" refs/heads/") {
                    ensure!(is_id(id), "Invalid packed branch");
                    refs.insert(branch(name)?.to_owned(), id.to_owned());
                    ensure!(refs.len() <= 256, "Too many Git branches");
                }
            }
        }
        if let Some(d) = child(&git, "refs", true)?
            && let Some(heads) = child(&d, "heads", true)?
        {
            loose_refs(&heads, "", &mut refs, 0, &mut 0)?;
        }
        let head = String::from_utf8(read(
            child(&git, "HEAD", false)?.context("Missing local HEAD")?,
            1024,
        )?)?;
        let name = if let Some(name) = head.trim().strip_prefix("ref: refs/heads/") {
            if refs.is_empty() {
                return Ok(None);
            }
            ensure!(refs.contains_key(name), "Missing local HEAD branch");
            branch(name)?.to_string()
        } else {
            let id = head.trim();
            ensure!(is_id(id), "Invalid detached HEAD");
            let name = format!("detached-{}", &id[..12]);
            ensure!(
                refs.insert(name.clone(), id.to_owned()).is_none(),
                "Detached branch name conflict"
            );
            name
        };
        let info = json!({"branch":name,"refs":refs.iter().collect::<Vec<_>>()});
        let root = child(&git, "objects", true)?.context("Missing Git objects")?;
        Ok(Some(Self { info, root, refs }))
    }
    pub fn objects(&mut self, _: &Value) -> Result<(Value, Tree)> {
        let packs = Packs::load(&self.root)?;
        let mut cache = Tree::new();
        let mut budget = 128 * MIB;
        let mut pending: BTreeSet<_> = self.refs.values().cloned().collect();
        let mut objects = Tree::new();
        while let Some(id) = pending.pop_first() {
            if objects.contains_key(&id) {
                continue;
            }
            packs.resolve(&self.root, &id, &mut cache, &mut budget, 0)?;
            let raw = &cache[&id];
            let (kind, bytes) = split(raw)?;
            match kind {
                "commit" => {
                    for line in bytes
                        .split(|&b| b == b'\n')
                        .take_while(|line| !line.is_empty())
                    {
                        if let Some(value) = line
                            .strip_prefix(b"tree ")
                            .or_else(|| line.strip_prefix(b"parent "))
                        {
                            let oid = std::str::from_utf8(value)?;
                            ensure!(is_id(oid), "Invalid Git commit object ID");
                            pending.insert(oid.to_owned());
                            ensure!(pending.len() <= LIMIT, "Too many Git objects");
                        }
                    }
                }
                "tree" => {
                    let mut input = bytes;
                    while !input.is_empty() {
                        let start = input
                            .iter()
                            .position(|&b| b == 0)
                            .context("Invalid Git tree")?
                            + 1;
                        let oid = input.get(start..start + 20).context("Truncated Git tree")?;
                        pending.insert(hex(oid));
                        ensure!(pending.len() <= LIMIT, "Too many Git objects");
                        input = &input[start + 20..];
                    }
                }
                _ => {}
            }
            objects.insert(id, raw.clone());
        }
        Ok((Value::Null, objects))
    }
}
fn split(raw: &[u8]) -> Result<(&str, &[u8])> {
    let len = raw
        .iter()
        .take(64)
        .position(|&b| b == 0)
        .context("Invalid Git object")?;
    let header = std::str::from_utf8(&raw[..len])?;
    let kind = header.split(' ').next().unwrap_or_default();
    let bytes = &raw[len + 1..];
    ensure!(
        matches!(kind, "commit" | "tree" | "blob")
            && bytes.len() <= 8 * MIB
            && header == format!("{kind} {}", bytes.len()),
        "Invalid Git object header or size"
    );
    Ok((kind, bytes))
}
fn wire(kind: &str, bytes: &[u8]) -> Vec<u8> {
    let mut raw = format!("{kind} {}\0", bytes.len()).into_bytes();
    raw.extend_from_slice(bytes);
    raw
}
fn u32be(input: &[u8]) -> usize {
    u32::from_be_bytes(input[..4].try_into().unwrap()) as usize
}
fn next(input: &mut &[u8]) -> Result<usize> {
    let (byte, rest) = input.split_first().context("Truncated Git pack")?;
    *input = rest;
    Ok(*byte as usize)
}
fn varint(input: &mut &[u8], mut n: usize, mut shift: usize) -> Result<usize> {
    loop {
        ensure!(shift <= 28, "Invalid Git pack size");
        let b = next(input)?;
        n |= (b & 127) << shift;
        if b < 128 {
            return Ok(n);
        }
        shift += 7;
    }
}
fn delta(base: &[u8], mut patch: &[u8], budget: &mut usize) -> Result<Vec<u8>> {
    ensure!(
        varint(&mut patch, 0, 0)? == base.len(),
        "Git delta base size mismatch"
    );
    let size = varint(&mut patch, 0, 0)?;
    ensure!(
        size <= *budget && size <= 8 * MIB,
        "Git delta exceeds byte limit"
    );
    *budget -= size;
    let mut out = Vec::with_capacity(size);
    while !patch.is_empty() {
        let flags = next(&mut patch)?;
        if flags & 128 == 0 {
            ensure!(
                flags > 0 && flags <= patch.len() && out.len() + flags <= size,
                "Invalid Git delta literal"
            );
            out.extend_from_slice(&patch[..flags]);
            patch = &patch[flags..];
        } else {
            let mut offset = 0;
            let mut len = 0;
            for i in 0..4 {
                if flags & (1 << i) != 0 {
                    offset |= next(&mut patch)? << (8 * i);
                }
            }
            for i in 0..3 {
                if flags & (16 << i) != 0 {
                    len |= next(&mut patch)? << (8 * i);
                }
            }
            if len == 0 {
                len = 65536;
            }
            ensure!(out.len() + len <= size, "Invalid Git delta range");
            out.extend_from_slice(
                base.get(offset..offset + len)
                    .context("Invalid Git delta base range")?,
            );
        }
    }
    ensure!(out.len() == size, "Truncated Git delta");
    Ok(out)
}

struct Pack {
    bytes: Vec<u8>,
    ids: BTreeMap<usize, String>,
}
#[derive(Default)]
struct Packs {
    data: Vec<Pack>,
    positions: BTreeMap<String, (usize, usize)>,
}
impl Packs {
    fn load(root: &File) -> Result<Self> {
        let mut result = Self::default();
        let Some(dir) = child(root, "pack", true)? else {
            return Ok(result);
        };
        let mut remaining = 128 * MIB;
        for entry in Dir::read_from(&dir)? {
            let entry = entry?;
            let name = entry.file_name().to_str()?;
            let Some(hash) = name
                .strip_prefix("pack-")
                .and_then(|s| s.strip_suffix(".idx"))
                .filter(|s| is_id(s))
            else {
                continue;
            };
            ensure!(result.data.len() < 256, "Too many Git packs");
            let idx = read(
                child(&dir, name, false)?.context("Missing Git index")?,
                4 * MIB,
            )?;
            ensure!(
                idx.len() >= 1072 && idx.starts_with(b"\xfftOc\0\0\0\x02"),
                "Expected Git pack index v2"
            );
            let count = u32be(&idx[1028..]);
            ensure!(
                count + result.positions.len() <= LIMIT && idx.len() == 1072 + 28 * count,
                "Invalid or oversized Git index"
            );
            let data = read(
                child(&dir, &format!("pack-{hash}.pack"), false)?.context("Missing pack")?,
                remaining,
            )?;
            remaining -= data.len();
            ensure!(
                data.len() >= 32
                    && data.starts_with(b"PACK")
                    && matches!(u32be(&data[4..]), 2 | 3)
                    && u32be(&data[8..]) == count,
                "Invalid Git pack"
            );
            let mut ids = BTreeMap::new();
            for i in 0..count {
                let at = 1032 + 20 * i;
                let id = hex(&idx[at..at + 20]);
                let offset = u32be(&idx[1032 + 24 * count + 4 * i..]);
                ensure!(
                    (12..data.len() - 20).contains(&offset)
                        && ids.insert(offset, id.clone()).is_none(),
                    "Invalid Git object offset"
                );
                result.positions.insert(id, (result.data.len(), offset));
            }
            result.data.push(Pack { bytes: data, ids });
        }
        Ok(result)
    }
    fn resolve(
        &self,
        root: &File,
        id: &str,
        cache: &mut Tree,
        budget: &mut usize,
        depth: usize,
    ) -> Result<()> {
        if cache.contains_key(id) {
            return Ok(());
        }
        ensure!(
            depth <= 64 && cache.len() + depth < LIMIT && is_id(id),
            "Invalid Git object reference or excessive history"
        );
        let raw = if let Some(&(number, offset)) = self.positions.get(id) {
            let pack = &self.data[number];
            let mut input = &pack.bytes[offset..pack.bytes.len() - 20];
            let first = next(&mut input)?;
            let kind = (first >> 4) & 7;
            let size = if first >= 128 {
                varint(&mut input, first & 15, 4)?
            } else {
                first & 15
            };
            ensure!(
                size <= *budget && size <= 8 * MIB,
                "Git object exceeds size limit"
            );
            *budget -= size;
            let base = match kind {
                6 => {
                    let mut part = next(&mut input)?;
                    let mut d = part & 127;
                    while part >= 128 {
                        part = next(&mut input)?;
                        d = (d + 1) * 128 + (part & 127);
                        ensure!(d <= offset, "Invalid Git delta offset");
                    }
                    ensure!(d > 0 && d <= offset, "Invalid Git pack base");
                    Some(
                        pack.ids
                            .get(&(offset - d))
                            .context("Missing pack delta base")?
                            .clone(),
                    )
                }
                7 => {
                    let id = hex(input.get(..20).context("Missing Git delta reference")?);
                    input = &input[20..];
                    Some(id)
                }
                1..=3 => None,
                _ => bail!("Unsupported Git object type"),
            };
            let bytes = bounded(ZlibDecoder::new(input), size)?;
            ensure!(bytes.len() == size, "Truncated Git pack object");
            if let Some(base) = base {
                self.resolve(root, &base, cache, budget, depth + 1)?;
                let (name, prior) = split(&cache[&base])?;
                wire(name, &delta(prior, &bytes, budget)?)
            } else {
                wire(["", "commit", "tree", "blob"][kind], &bytes)
            }
        } else {
            let dir = child(root, &id[..2], true)?
                .context("Missing local object. Use a full Git checkout.")?;
            let file = child(&dir, &id[2..], false)?
                .context("Missing Git object. Use a full checkout.")?;
            let data = read(file, 9 * MIB)?;
            let raw = bounded(ZlibDecoder::new(&data[..]), (*budget).min(8 * MIB) + 64)?;
            let (_, bytes) = split(&raw)?;
            ensure!(bytes.len() <= *budget, "Git history exceeds size limit");
            *budget -= bytes.len();
            raw
        };
        ensure!(hex(&Sha1::digest(&raw)) == id, "Corrupt Git object {id}");
        cache.insert(id.to_owned(), raw);
        Ok(())
    }
}

#[derive(Deserialize)]
struct Export {
    branch: String,
    refs: BTreeMap<String, String>,
    files: BTreeMap<String, (u32, String, bool)>,
}
pub(super) fn save(path: &Path, mut data: Tree) -> Result<()> {
    let info: Export = serde_json::from_slice(&data.remove("info").context("Missing Git export")?)?;
    let dir = path.join(".git");
    fs::create_dir(&dir)?;
    let put = |path: &str, bytes: &[u8]| -> Result<()> {
        let dest = dir.join(path);
        fs::create_dir_all(dest.parent().context("Incomplete Git path")?)?;
        File::create_new(dest)?.write_all(bytes)?;
        Ok(())
    };
    ensure!(info.refs.contains_key(&info.branch), "Missing Git branch");
    for (name, id) in &info.refs {
        ensure!(is_id(id) && data.contains_key(id), "Invalid local branch");
        put(
            &format!("refs/heads/{}", branch(name)?),
            format!("{id}\n").as_bytes(),
        )?;
    }
    put(
        "HEAD",
        format!("ref: refs/heads/{}\n", branch(&info.branch)?).as_bytes(),
    )?;
    let mut index = b"DIRC\0\0\0\x03".to_vec();
    index.extend_from_slice(&(info.files.len() as u32).to_be_bytes());
    for (name, (mode, id, skip)) in info.files {
        ensure!(
            matches!(mode, 0o100644 | 0o100755)
                && is_id(&id)
                && data.contains_key(&id)
                && !name
                    .split('/')
                    .any(|p| matches!(p, "" | "." | "..") || p.eq_ignore_ascii_case(".git")),
            "Invalid Git index entry"
        );
        let start = if skip { 64 } else { 62 };
        let mut row = vec![0u8; (start + name.len() + 1).next_multiple_of(8)];
        row[24..28].copy_from_slice(&mode.to_be_bytes());
        row[40..60].copy_from_slice(&Sha1::digest(&data[&id]));
        let flags = (name.len().min(4095) as u16) | if skip { 0x4000 } else { 0 };
        row[60..62].copy_from_slice(&flags.to_be_bytes());
        if skip {
            row[62] = 0x40;
        }
        row[start..start + name.len()].copy_from_slice(name.as_bytes());
        index.extend_from_slice(&row);
        if !skip && mode == 0o100755 && path.join(&name).is_file() {
            fs::set_permissions(path.join(name), fs::Permissions::from_mode(0o700))?;
        }
    }
    index.extend_from_slice(&Sha1::digest(&index));
    put("index", &index)?;
    for (id, raw) in data {
        ensure!(
            is_id(&id) && hex(&Sha1::digest(&raw)) == id,
            "Invalid Git object"
        );
        let mut deflated = ZlibEncoder::new(Vec::new(), Compression::fast());
        deflated.write_all(&raw)?;
        put(
            &format!("objects/{}/{}", &id[..2], &id[2..]),
            &deflated.finish()?,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_delta_checks_lengths_and_bounds() {
        let mut remaining = 10;
        let source = b"abc";
        let result = delta(source, &[3, 4, 0x90, 3, 1, b'd'], &mut remaining).unwrap();
        assert_eq!(result, b"abcd");
        assert_eq!(remaining, 6);
        for bytes in [
            &[4, 1, 1, b'a'][..],
            &[3, 0, 0],
            &[3, 4, 0x90, 4],
            &[3, 5, 0x90, 3],
            &[3, 6, 3],
            &[3, 7, 7],
            &[0x80],
        ] {
            assert!(delta(source, bytes, &mut 6).is_err());
        }
    }

    #[test]
    fn private_git_snapshot_roundtrip() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let tree = wire("tree", b"");
        let tree_id = hex(&Sha1::digest(&tree));
        let commit = wire("commit", format!("tree {tree_id}\n\nempty\n").as_bytes());
        let id = hex(&Sha1::digest(&commit));
        let objects = Tree::from([(id.clone(), commit), (tree_id, tree)]);
        let mut exported = objects.clone();
        exported.insert(
            "info".into(),
            serde_json::to_vec(&json!({"branch":"main","refs":{"main":id},"files":{}}))?,
        );
        save(temp.path(), exported)?;
        let mut reader = Reader::open(temp.path())?.unwrap();
        assert_eq!(reader.objects(&Value::Null)?.1, objects);
        let f = temp
            .path()
            .join(".git/objects")
            .join(&id[..2])
            .join(&id[2..]);
        fs::write(&f, b"invalid")?;
        assert!(reader.objects(&Value::Null).is_err());
        Ok(())
    }

    #[test]
    fn reject_git_links_and_untrusted_branch_paths() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::os::unix::fs::symlink(temp.path(), temp.path().join(".git"))?;
        assert!(Reader::open(temp.path()).is_err());
        for path in [
            "/outside",
            "../outside",
            "a/../../b",
            "bad.lock",
            ".hidden",
            "feature//branch",
        ] {
            assert!(branch(path).is_err());
        }
        Ok(())
    }
}
