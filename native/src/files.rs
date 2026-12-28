//! Project and release trees shared with PsiDE (files, host, verify, archive).
use anyhow::{Context, Result, bail, ensure};
use flate2::{Decompress, FlushDecompress, Status};
use rustix::fs::{AtFlags, CWD, Dir, FileType, Mode, OFlags, mkdirat, openat, statat};
use rustix::io::Errno;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{DirBuilder, File};
use std::io::{Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

pub type Tree = BTreeMap<String, Vec<u8>>;
const MAX: usize = 64 << 20;
const SDK: usize = 512 << 20;
const FILES: usize = 4096;

// files.mjs hashes JSON.stringify([[path, hex(sha256(file))], ...]) in
// JavaScript string order. Validated portable paths are all ASCII.
pub fn fingerprint(tree: &Tree) -> String {
    fingerprint_entries(tree.iter().map(|(k, v)| (k.as_str(), v.as_slice())))
}

// Offer views over source/ and release files without cloning SDK payloads.
pub(crate) fn fingerprint_entries<'a>(
    entries: impl IntoIterator<Item = (&'a str, &'a [u8])>,
) -> String {
    let mut list: Vec<_> = entries
        .into_iter()
        .map(|(key, data)| (key, format!("{:x}", Sha256::digest(data))))
        .collect();
    list.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let bytes = serde_json::to_vec(&list).expect("string pairs serialize to JSON");
    format!("{:x}", Sha256::digest(bytes))
}

// Files also serves .br resources under the uncompressed spelling. Reject
// these aliases, case changes and collisions between files and directories.
#[derive(Default)]
struct Names(HashMap<String, String>);

impl Names {
    fn add(&mut self, path: &str, dir: bool) -> Result<()> {
        ensure!(
            path.len() <= 512 && path.split('/').count() <= 13,
            "Excessive path: {path}"
        );
        let mut end = 0;
        for part in path.split('/') {
            ensure!(
                !part.is_empty()
                    && part.len() <= 255
                    && !part.starts_with('.')
                    && !part.ends_with('.')
                    && part.trim() == part
                    && !matches!(part, "node_modules" | "target" | "__proto__")
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_@+.~ -".contains(&b)),
                "Invalid project path: {path:?}"
            );
            end += part.len();
            let folder = dir || end < path.len();
            let lower = path[..end].to_ascii_lowercase();
            ensure!(
                !matches!(
                    lower.rsplit_once('.'),
                    Some((_, "key" | "pem" | "p12" | "pfx"))
                ),
                "Keep key material outside the project and release: {path}"
            );
            let spelling = format!("{}{}", &path[..end], if folder { "/" } else { "" });
            let key = lower.strip_suffix(".br").unwrap_or(&lower);
            if let Some(old) = self.0.get(key) {
                ensure!(folder && old == &spelling, "Ambiguous app path: {path}");
            } else {
                self.0.insert(key.to_owned(), spelling);
            }
            end += 1;
        }
        Ok(())
    }
}

pub(crate) fn validate(tree: &Tree, bundle: bool) -> Result<()> {
    ensure!(tree.len() <= FILES, "Too many project files");
    let mut names = Names::default();
    let (mut regular, mut sdk) = (0, 0);
    for (name, bytes) in tree {
        names.add(name, false)?;
        let top = name.split('/').next().unwrap().to_ascii_lowercase();
        if bundle {
            ensure!(
                !matches!(top.as_str(), "source" | "source.br") || name.starts_with("source/"),
                "Use the exact source/ snapshot directory"
            );
        }
        if name.starts_with("site/sdk/") {
            sdk += bytes.len();
        } else {
            regular += bytes.len();
        }
        ensure!(regular <= MAX && sdk <= SDK, "Over project size limit");
    }
    Ok(())
}

fn read_file(mut file: File, limit: usize) -> Result<Vec<u8>> {
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.len() <= limit as u64,
        "Expected a regular file within the size limit"
    );
    let mut data = vec![0; metadata.len() as usize];
    file.read_exact(&mut data)?;
    ensure!(
        file.metadata()?.len() == metadata.len(),
        "File changed during read"
    );
    Ok(data)
}

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

// Use descriptors throughout. Never follow an input or output symlink, even
// if an entry changes between enumeration and open.
fn directory(dir: &File, source: bool) -> Result<Tree> {
    struct Walk {
        source: bool,
        visited: usize,
        remaining: usize,
        sdk: usize,
        names: Names,
        files: Tree,
    }
    impl Walk {
        fn visit(&mut self, dir: &File, prefix: &str) -> Result<()> {
            for entry in Dir::read_from(dir)? {
                let entry = entry?;
                let name = entry.file_name().to_str()?;
                if matches!(name, "." | "..")
                    || self.source
                        && (name.starts_with('.') || matches!(name, "node_modules" | "target"))
                {
                    continue;
                }
                self.visited += 1;
                ensure!(self.visited <= 8192, "Too many directory entries");
                let path = format!("{prefix}{name}");
                let stat = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
                let kind = FileType::from_raw_mode(stat.st_mode);
                self.names.add(&path, kind == FileType::Directory)?;
                match kind {
                    FileType::Directory => {
                        let child = openat(dir, name, READ | OFlags::DIRECTORY, Mode::empty())?;
                        self.visit(&child.into(), &format!("{path}/"))?;
                    }
                    FileType::RegularFile => {
                        ensure!(self.files.len() < FILES, "Too many project files");
                        let budget = if path.starts_with("site/sdk/") {
                            &mut self.sdk
                        } else {
                            &mut self.remaining
                        };
                        let file = openat(dir, name, READ, Mode::empty())?;
                        let data = read_file(file.into(), *budget).with_context(|| path.clone())?;
                        *budget -= data.len();
                        self.files.insert(path, data);
                    }
                    _ => bail!("Links and special files are not inputs: {path}"),
                }
            }
            Ok(())
        }
    }
    let mut walk = Walk {
        source,
        visited: 0,
        remaining: MAX,
        sdk: SDK,
        names: Names::default(),
        files: Tree::new(),
    };
    walk.visit(dir, "")?;
    Ok(walk.files)
}

fn root_file(root: &Path) -> Result<File> {
    // Remove a trailing slash, which can otherwise defeat O_NOFOLLOW.
    let path: PathBuf = root.components().collect();
    let stat = statat(CWD, &path, AtFlags::SYMLINK_NOFOLLOW)?;
    ensure!(
        matches!(
            FileType::from_raw_mode(stat.st_mode),
            FileType::Directory | FileType::RegularFile
        ),
        "Choose a regular file or folder without links"
    );
    Ok(openat(CWD, path, READ, Mode::empty())?.into())
}

// A local selection probe must not walk an entire checkout or read unrelated
// output files. The build rechecks the exact snapshot after SDK selection.
pub fn descriptors(path: &Path, bundle: bool) -> Result<Tree> {
    let dir = root_file(path)?;
    if bundle && dir.metadata()?.is_file() {
        let mut entries = unpack(&read_file(dir, MAX)?)?;
        return Ok(["pside.lock", "pside.json"]
            .into_iter()
            .filter_map(|name| {
                entries
                    .remove(&format!("source/{name}"))
                    .map(|bytes| (name.to_owned(), bytes))
            })
            .collect());
    }
    let dir = if bundle {
        File::from(
            openat(&dir, "source", READ | OFlags::DIRECTORY, Mode::empty())
                .context("No source snapshot")?,
        )
    } else {
        dir
    };
    let mut tree = Tree::new();
    for (name, max) in [("pside.lock", 4096), ("pside.json", 256 * 1024)] {
        match openat(&dir, name, READ, Mode::empty()) {
            Ok(file) => {
                tree.insert(name.to_owned(), read_file(file.into(), max).context(name)?);
            }
            Err(Errno::NOENT) => (),
            Err(e) => return Err(e).context(name),
        }
    }
    Ok(tree)
}

pub fn read_source(root: &Path) -> Result<Tree> {
    let dir = root_file(root)?;
    ensure!(dir.metadata()?.is_dir(), "Expected a project directory");
    directory(&dir, true)
}

pub fn read_bundle(root: &Path) -> Result<Tree> {
    let file = root_file(root)?;
    let tree = if file.metadata()?.is_dir() {
        directory(&file, false)?
    } else {
        unpack(&read_file(file, MAX)?)?
    };
    ensure!(!tree.is_empty(), "Empty release");
    validate(&tree, true)?;
    Ok(tree)
}

pub fn write_dir(path: &Path, tree: &Tree) -> Result<()> {
    validate(tree, false)?;
    let root: PathBuf = path.components().collect();
    if let Some(parent) = root.parent() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
    match mkdirat(CWD, &root, Mode::RWXU) {
        Ok(()) | Err(Errno::EXIST) => (),
        Err(e) => return Err(e.into()),
    }
    let dir: File = openat(CWD, root, READ | OFlags::DIRECTORY, Mode::empty())?.into();
    // Permit an idempotent retry, without leaving stale files in a release.
    let existing = directory(&dir, false)?;
    for (key, value) in &existing {
        ensure!(
            tree.get(key) == Some(value),
            "Conflicting output file: {key}"
        );
    }
    for (path, bytes) in tree {
        if existing.contains_key(path) {
            continue;
        }
        let mut folder = dir.try_clone()?;
        let mut parts = path.split('/').peekable();
        while let Some(name) = parts.next() {
            if parts.peek().is_some() {
                match mkdirat(&folder, name, Mode::RWXU) {
                    Ok(()) | Err(Errno::EXIST) => (),
                    Err(e) => return Err(e.into()),
                }
                folder = openat(&folder, name, READ | OFlags::DIRECTORY, Mode::empty())?.into();
            } else {
                let flags = OFlags::WRONLY
                    | OFlags::CREATE
                    | OFlags::EXCL
                    | OFlags::CLOEXEC
                    | OFlags::NOFOLLOW;
                let file = openat(&folder, name, flags, Mode::RUSR | Mode::WUSR)?;
                File::from(file).write_all(bytes)?;
            }
        }
    }
    Ok(())
}

// desk.mjs uses JSZip STORE, UNIX 3.0, 100644, 2000-01-01 UTC. No folder
// records, extras, comments or data descriptors. ASCII order equals JS sort.
pub fn zip(tree: &Tree) -> Result<Vec<u8>> {
    validate(tree, true)?;
    let len = 22
        + tree
            .iter()
            .map(|(k, v)| 76 + k.len() * 2 + v.len())
            .sum::<usize>();
    ensure!(
        !tree.is_empty() && len <= MAX,
        "Release ZIP must be nonempty and at most 64 MiB"
    );
    let mut out = Vec::with_capacity(len);
    let mut central = Vec::new();
    for (name, data) in tree {
        let at = out.len();
        let size = (data.len() as u32).to_le_bytes();
        out.extend_from_slice(b"PK\x03\x04");
        for field in [10u16, 0, 0, 0, 0x2821] {
            out.extend(field.to_le_bytes());
        }
        out.extend(crc32fast::hash(data).to_le_bytes());
        out.extend(size);
        out.extend(size);
        out.extend((name.len() as u16).to_le_bytes());
        out.extend([0; 2]);

        central.extend_from_slice(b"PK\x01\x02\x1e\x03");
        central.extend_from_slice(&out[at + 4..]);
        central.extend([0; 6]);
        central.extend((0o100644u32 << 16).to_le_bytes());
        central.extend((at as u32).to_le_bytes());
        central.extend_from_slice(name.as_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
    }
    let offset = out.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(b"PK\x05\x06\0\0\0\0");
    out.extend((tree.len() as u16).to_le_bytes());
    out.extend((tree.len() as u16).to_le_bytes());
    out.extend((central.len() as u32).to_le_bytes());
    out.extend(offset.to_le_bytes());
    out.extend([0; 2]);
    debug_assert_eq!(out.len(), len);
    Ok(out)
}

// Only call these on a previously bounded, fixed-length header.
fn short(b: &[u8], at: usize) -> usize {
    u16::from_le_bytes([b[at], b[at + 1]]) as usize
}
fn long(b: &[u8], at: usize) -> usize {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap()) as usize
}

fn extras(mut b: &[u8]) -> Result<()> {
    while !b.is_empty() {
        ensure!(
            b.len() >= 4 && !matches!(short(b, 0), 1 | 0x7075),
            "Unsupported ZIP64 or Unicode path record"
        );
        b = b.get(4 + short(b, 2)..).context("Bad ZIP extra field")?;
    }
    Ok(())
}

// Read the ZIP in memory, never by extracting names to disk. Check both
// directories and the expanded budget before allocating any file bytes.
fn unpack(data: &[u8]) -> Result<Tree> {
    ensure!((22..=MAX).contains(&data.len()), "Invalid ZIP size");
    let end = (data.len().saturating_sub(65557)..=data.len() - 22)
        .rev()
        .find(|&i| {
            data[i..].starts_with(b"PK\x05\x06") && i + 22 + short(data, i + 20) == data.len()
        })
        .context("Missing ZIP end record")?;
    let tail = &data[end..];
    let count = short(tail, 10);
    let start = long(tail, 16);
    ensure!(
        long(tail, 4) == 0
            && short(tail, 8) == count
            && (1..=FILES).contains(&count)
            && start + long(tail, 12) == end,
        "Invalid ZIP directory"
    );
    let mut pos = start;
    let mut entries = Vec::with_capacity(count);
    let mut names = Names::default();
    let mut seen = HashSet::new();
    let mut total = 0;
    for _ in 0..count {
        let h = data[..end]
            .get(pos..pos + 46)
            .context("Truncated ZIP directory")?;
        ensure!(
            h.starts_with(b"PK\x01\x02")
                && short(h, 8) & !0x806 == 0
                && matches!(short(h, 10), 0 | 8)
                && short(h, 34) == 0,
            "Expected stored or deflated ZIP"
        );
        let n = short(h, 28);
        let extra = short(h, 30);
        pos += 46;
        ensure!(
            (1..=2048).contains(&n) && pos + n + extra + short(h, 32) <= end,
            "Invalid ZIP path"
        );
        let name = std::str::from_utf8(&data[pos..pos + n])?;
        ensure!(seen.insert(name), "Duplicate ZIP path: {name}");
        let dir = name.ends_with('/');
        names.add(name.strip_suffix('/').unwrap_or(name), dir)?;
        let mode = long(h, 38) >> 28;
        let size = long(h, 24);
        ensure!(
            (mode == 0 || mode == if dir { 4 } else { 8 }) && (!dir || size == 0),
            "Special file in ZIP"
        );
        extras(&data[pos + n..pos + n + extra])?;
        pos += n + extra + short(h, 32);
        total += size;
        ensure!(total <= MAX, "ZIP data exceeds 64 MiB");
        entries.push((long(h, 42), name, h));
    }
    ensure!(pos == end, "Unexpected ZIP directory contents");

    entries.sort_unstable_by_key(|e| e.0);
    let mut files = Tree::new();
    let mut prev = 0;
    for (at, name, h) in entries {
        ensure!(at == prev, "Overlapping or unlisted ZIP data");
        let local = data[..start]
            .get(at..at + 30)
            .context("Truncated ZIP header")?;
        let name_end = at + 30 + name.len();
        let begin = name_end + short(local, 28);
        let len = long(h, 20);
        let size = long(h, 24);
        prev = begin + len;
        ensure!(
            local.starts_with(b"PK\x03\x04")
                && local[6..10] == h[8..12]
                && local[14..28] == h[16..30]
                && prev <= start
                && &data[at + 30..name_end] == name.as_bytes(),
            "Mismatched ZIP header for {name}"
        );
        extras(&data[name_end..begin])?;
        let raw = &data[begin..prev];
        let bytes = if short(h, 10) == 0 {
            ensure!(len == size, "Invalid ZIP stored size");
            raw.to_vec()
        } else {
            let mut out = vec![0; size + 1];
            let mut decoder = Decompress::new(false);
            let status = decoder.decompress(raw, &mut out, FlushDecompress::Finish)?;
            ensure!(
                status == Status::StreamEnd
                    && decoder.total_in() == len as u64
                    && decoder.total_out() == size as u64,
                "Invalid ZIP deflate length"
            );
            out.truncate(size);
            out
        };
        ensure!(
            crc32fast::hash(&bytes) == long(h, 16) as u32,
            "ZIP checksum mismatch: {name}"
        );
        if !name.ends_with('/') {
            files.insert(name.to_owned(), bytes);
        }
    }
    ensure!(
        prev == start && !files.is_empty(),
        "Unlisted or empty ZIP data"
    );
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    fn sample() -> Tree {
        Tree::from([
            ("b/file.txt".into(), b"apple".to_vec()),
            ("a".into(), vec![0, 1, 2, 255]),
        ])
    }

    #[test]
    fn browser_reference() -> Result<()> {
        // Computed independently using RC1 files.mjs and the desk.mjs JSZip settings.
        let tree = sample();
        let bytes = zip(&tree)?;
        assert_eq!(
            fingerprint(&tree),
            "e7289da84a93a1d19d85379c7d07ad53096adf4fae28b56142dfe389d390f3c7"
        );
        assert_eq!(
            format!("{:x}", Sha256::digest(&bytes)),
            "b1c5a3cb9a08dceb6ef42147d744879c5562a404848d801135f61b2d926bed29"
        );
        assert_eq!(unpack(&bytes)?, tree);
        Ok(())
    }

    #[test]
    fn deflate_requires_exact_length() -> Result<()> {
        let tree = Tree::from([("a".into(), b"apple".to_vec())]);
        let mut bytes = zip(&tree)?;
        // JSZip's raw DEFLATE stream for "apple".
        bytes.splice(31..36, [0x4b, 0x2c, 0x28, 0xc8, 0x49, 0x05, 0x00]);
        let central = 38;
        bytes[8] = 8;
        bytes[18] = 7;
        bytes[central + 10] = 8;
        bytes[central + 20] = 7;
        bytes[central + 47 + 16] = central as u8;
        assert_eq!(unpack(&bytes)?, tree);
        for size in [0u32, 4, 6, u32::MAX] {
            bytes[22..26].copy_from_slice(&size.to_le_bytes());
            bytes[central + 24..central + 28].copy_from_slice(&size.to_le_bytes());
            assert!(unpack(&bytes).is_err());
        }
        Ok(())
    }

    #[test]
    fn invalid_zip_records_fail_closed() -> Result<()> {
        let valid = zip(&sample())?;
        for len in 0..valid.len() {
            assert!(unpack(&valid[..len]).is_err());
        }
        let central = long(&valid, valid.len() - 6);
        // Local path, payload, encryption, symlink, overlap, path mismatch.
        for (index, byte) in [
            (30, b'/'),
            (31, 5),
            (central + 8, 1),
            (central + 41, 0xa1),
            (central + 47 + 42, 0),
            (central + 46, b'c'),
        ] {
            let mut data = valid.clone();
            data[index] = byte;
            assert!(unpack(&data).is_err(), "Accepted modified byte {index}");
        }
        let mut duplicate = zip(&Tree::from([("a".into(), vec![]), ("b".into(), vec![])]))?;
        duplicate[61] = b'a';
        duplicate[62 + 47 + 46] = b'a';
        assert!(unpack(&duplicate).is_err());
        Ok(())
    }

    #[test]
    fn reject_unsafe_paths_and_aliases() {
        for path in [
            "../bad",
            "/bad",
            "bad//path",
            ".git/HEAD",
            "site/KEY.PEM",
            "key.p12",
            "node_modules/a",
            "target/a",
            "file.",
            "Source/a",
            "source.br/a",
            "B/other",
            "b/FILE.txt",
            "a.br",
            "a/nested",
            "b",
        ] {
            let mut tree = sample();
            tree.insert(path.into(), vec![]);
            assert!(zip(&tree).is_err(), "Accepted {path}");
        }
    }

    #[test]
    fn source_ignores_repository_metadata_but_release_checks_every_file() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        write_dir(root, &sample())?;
        for name in [".git", "node_modules", "target"] {
            fs::create_dir(root.join(name))?;
            assert_eq!(read_source(root)?, sample());
            assert!(read_bundle(root).is_err());
            fs::remove_dir(root.join(name))?;
        }
        fs::write(root.join("private.key"), b"test")?;
        assert!(read_source(root).is_err());
        Ok(())
    }

    #[test]
    fn output_is_idempotent_and_never_follows_links() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("out");
        let files = sample();
        write_dir(&root, &files)?;
        write_dir(&root, &files)?;
        assert_eq!(read_bundle(&root)?, files);
        fs::write(root.join("a"), b"original")?;
        assert!(write_dir(&root, &files).is_err());
        assert_eq!(fs::read(root.join("a"))?, b"original");
        let alias = tmp.path().join("alias");
        symlink(&root, &alias)?;
        assert!(write_dir(&alias, &files).is_err());
        assert!(read_bundle(&alias.join("")).is_err());
        symlink(tmp.path(), root.join("link"))?;
        assert!(read_source(&root).is_err());
        assert!(read_bundle(&root).is_err());
        assert!(write_dir(&root, &Tree::from([("link/escaped".into(), vec![])])).is_err());
        assert!(!tmp.path().join("escaped").exists());
        Ok(())
    }
}
