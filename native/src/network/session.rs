//! Explicit, read-only use of clpsi's signed-in HTTPS session. Never open
//! key files or contact a broker. The session, including TLS settings, must
//! belong to this user and match the exact origin the operator selected.
use super::{Public, account_name, bounded, origin_url};
use anyhow::{Context, Result, bail, ensure};
use reqwest::Url;
use serde::Deserialize;
use std::{
    env, fs,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
struct Session {
    api: Option<String>,
    user: Option<String>,
    token: Option<String>,
    chain: Option<String>,
    proxy: Option<String>,
    ca: Option<PathBuf>,
}

fn private(meta: &fs::Metadata) -> Result<()> {
    ensure!(
        meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o077 == 0,
        "clpsi session and its directories must be private to this user"
    );
    Ok(())
}

fn find(home: &Path, origin: &Url) -> Result<Session> {
    ensure!(home.is_absolute(), "Expected an absolute clpsi home");
    let dir = fs::symlink_metadata(home).context("Sign in with clpsi first")?;
    private(&dir)?;
    ensure!(dir.is_dir(), "Expected a clpsi directory");
    let host = origin.domain().context("Expected a service domain")?;
    let name = match origin.port() {
        Some(port) => format!("{host}_{port}.json"),
        None => format!("{host}.json"),
    };
    for path in [home.join("session.json"), home.join("networks").join(name)] {
        if path.parent() != Some(home) {
            let networks = home.join("networks");
            if !networks.try_exists()? {
                continue;
            }
            let dir = fs::symlink_metadata(networks)?;
            private(&dir)?;
            ensure!(dir.is_dir(), "Expected a clpsi networks directory");
        }
        let file = match fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let meta = file.metadata()?;
        private(&meta)?;
        ensure!(
            meta.is_file() && meta.nlink() == 1,
            "Expected a private clpsi session file"
        );
        let session: Session = serde_json::from_slice(&bounded(file, 64 << 10)?)
            .map_err(|_| anyhow::anyhow!("Invalid clpsi session"))?;
        if session
            .api
            .as_deref()
            .and_then(|s| origin_url(s).ok())
            .as_ref()
            == Some(origin)
            && session.user.as_deref().is_some_and(account_name)
            && session.token.is_some()
        {
            return Ok(session);
        }
    }
    bail!("No matching clpsi login. Run clpsi -a {origin} login ACCOUNT")
}

pub(super) fn connect(origin: &str) -> Result<(Public, String)> {
    let url = origin_url(origin)?;
    ensure!(url.scheme() == "https", "--use-clpsi requires HTTPS");
    ensure!(
        env::var_os("PSIDK_CA").is_none(),
        "Unset PSIDK_CA to use clpsi's TLS settings"
    );
    let home = env::var_os("CLPSI_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|v| PathBuf::from(v).join(".clpsi")))
        .context("Set HOME or CLPSI_HOME")?;
    let session = find(&home, &url)?;
    let chain = session.chain.context("Missing chain in clpsi session")?;
    ensure!(
        chain.len() == 64 && chain.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid clpsi chain ID"
    );
    let mut ca = session.ca;
    if let Some(path) = &mut ca {
        ensure!(
            path.is_absolute(),
            "Sign in with clpsi using an absolute CA path"
        );
        if path.is_dir() {
            path.push("ca.pem");
        }
    }
    let mut public = Public::new(origin, ca.as_deref(), session.proxy.as_deref())?;
    public.bearer(session.token.as_deref().context("Sign in using clpsi")?)?;
    Ok((public, chain.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn explicit_session_is_scoped_and_private() -> Result<()> {
        let root = tempfile::tempdir()?;
        let home = root.path();
        fs::set_permissions(home, fs::Permissions::from_mode(0o700))?;
        let url = origin_url("https://chain.localhost:1234")?;
        let path = home.join("session.json");
        fs::write(
            &path,
            br#"{"user":"alice","api":"https://chain.localhost:1234","token":"fixture"}"#,
        )?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        assert!(find(home, &url).is_ok());
        for other in [
            "https://other.localhost:1234",
            "https://chain.localhost",
            "http://chain.localhost:1234",
        ] {
            assert!(find(home, &origin_url(other)?).is_err());
        }
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
        assert!(find(home, &url).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let networks = home.join("networks");
        fs::create_dir(&networks)?;
        fs::set_permissions(&networks, fs::Permissions::from_mode(0o700))?;
        let second = networks.join("chain.localhost_1234.json");
        fs::rename(&path, &second)?;
        assert!(find(home, &url).is_ok());
        symlink(&second, &path)?;
        assert!(find(home, &url).is_err());
        Ok(())
    }
}
