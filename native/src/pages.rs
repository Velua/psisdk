//! Stage a self-contained static PsiDE site. This writes a fresh local
//! directory only. Nothing is uploaded and no signing bridge is included.
use crate::{files, hashes, sdk_read, web};
use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{CWD, Mode, OFlags, RenameFlags, open, renameat_with};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
};

// RC1 LICENSE, NOTICE.md and notices/ are outside ide/. Pin the PsiDE
// fingerprint of their relative paths and bytes separately, so local edits
// or arbitrary additional files can never leak into the published site.
const NOTICES: &str = "386c9ed303488c30ad3f76a07c338dc4b0be3e5bd38ccada5396a7028454920d";

fn notices(kit: &Path) -> Result<files::Tree> {
    let mut contents = files::Tree::new();
    for name in ["LICENSE", "NOTICE.md"] {
        let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        let file = File::from(open(kit.join(name), flags, Mode::empty())?);
        ensure!(file.metadata()?.is_file(), "invalid SDK notice {name}");
        let mut bytes = Vec::new();
        file.take(8192).read_to_end(&mut bytes)?;
        contents.insert(name.to_owned(), bytes);
    }
    for (key, bytes) in files::read_source(&kit.join("notices"))? {
        contents.insert(format!("notices/{key}"), bytes);
    }
    ensure!(
        files::fingerprint(&contents) == NOTICES,
        "unexpected SDK license inventory"
    );
    Ok(contents)
}

fn site_files(ide: &Path) -> Result<BTreeSet<String>> {
    let mut keys = web::site_sources(std::str::from_utf8(&sdk_read(ide, "site-sources.mjs")?)?)?;
    let setup: serde_json::Value = serde_json::from_slice(&sdk_read(ide, "source-setup.json")?)?;
    let pins = setup["files"]
        .as_object()
        .context("missing SDK inventory")?;
    keys.extend(pins.keys().filter(|k| k.starts_with("sdk/")).cloned());
    keys.extend(
        hashes()
            .keys()
            .filter(|k| k.starts_with("examples/") || k.starts_with("templates/"))
            .cloned(),
    );
    Ok(keys)
}

fn static_index(bytes: &[u8]) -> Result<Vec<u8>> {
    // frame-ancestors works only as a response header. Keep the rest of the
    // loopback host policy in the document, as in tools/stage-pages.mjs.
    let policy = web::CSP
        .strip_suffix("; frame-ancestors 'none'")
        .context("unexpected editor CSP")?;
    let (before, after) = std::str::from_utf8(bytes)?
        .split_once("<head>")
        .context("missing editor head")?;
    Ok(format!("{before}<head>\n    <meta http-equiv=\"Content-Security-Policy\" content=\"{policy}\">{after}").into_bytes())
}

#[derive(Default, serde::Serialize)]
struct Stats {
    files: u64,
    bytes: u64,
    largest: u64,
}

impl Stats {
    fn write(&mut self, root: &Path, key: &str, data: &[u8]) -> Result<()> {
        ensure!(
            key.split('/')
                .all(|part| !matches!(part, "" | "." | ".." | "bin" | ".git")
                    && !part.contains(['\\', ':'])),
            "invalid site entry {key}"
        );
        let len = data.len() as u64;
        ensure!(
            len < 1_000_000_000 - self.bytes,
            "static site exceeds staging budget"
        );
        let path = root.join(key);
        fs::create_dir_all(path.parent().unwrap())?;
        File::create_new(path)?.write_all(data)?;
        self.files += 1;
        self.bytes += len;
        self.largest = self.largest.max(len);
        Ok(())
    }
}

pub fn stage(ide: &Path, dest: &Path) -> Result<()> {
    match fs::symlink_metadata(dest) {
        Ok(_) => bail!("destination already exists: {}", dest.display()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    let keys = site_files(ide)?;
    // Staging is for a complete portable editor. Never silently publish a
    // partial profile or substitute a download for a missing compiler.
    for path in &keys {
        ensure!(
            ide.join(path).is_file(),
            "staging requires the full SDK (missing {path})"
        );
    }
    let license_files = notices(ide.parent().context("missing SDK root")?)?;
    let parent = dest.parent().context("missing output parent")?;
    fs::create_dir_all(parent)?;
    let scratch = tempfile::tempdir_in(parent)?;
    let root = scratch.path().join("site");
    fs::create_dir(&root)?;
    let mut stats = Stats::default();
    for key in keys {
        let mut data = sdk_read(ide, &key)?;
        if key == "index.html" {
            data = static_index(&data)?;
        }
        stats.write(&root, &key, &data)?;
    }
    for (key, data) in license_files {
        stats.write(&root, &key, &data)?;
    }
    stats.write(&root, "target.json", b"null\n")?;
    stats.write(&root, ".nojekyll", b"")?;
    renameat_with(CWD, &root, CWD, dest, RenameFlags::NOREPLACE)
        .with_context(|| format!("staging site at {}", dest.display()))?;
    println!("{}", serde_json::to_string(&stats)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_csp_is_injected_before_scripts() -> Result<()> {
        let html = String::from_utf8(static_index(b"<head><script></script>")?)?;
        assert!(html.starts_with("<head>\n    <meta http-equiv=\"Content-Security-Policy\""));
        assert!(html.contains("connect-src 'self'"));
        assert!(!html.contains("frame-ancestors"));
        assert!(static_index(b"<script></script>").is_err());
        Ok(())
    }

    #[test]
    fn refuse_unsafe_paths_oversized_sites_and_duplicates() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut stats = Stats::default();
        for key in ["bin/clpsi", ".git/config", "/outside", "a/../key", "a\\b"] {
            assert!(stats.write(tmp.path(), key, b"x").is_err());
        }
        stats.write(tmp.path(), "desk.mjs", b"x")?;
        assert!(stats.write(tmp.path(), "desk.mjs", b"other").is_err());
        assert_eq!(stats.files, 1);
        stats.bytes = 999_999_999;
        assert!(stats.write(tmp.path(), "index.html", b"x").is_err());
        assert!(!tmp.path().join("index.html").exists());
        Ok(())
    }
}
