//! Only developer-selected network reads use psicl. Compiler inputs and agent
//! tools never choose a session or launch a sign-in program.
use super::{Public, account_name, bounded, origin_url};
use crate::Options;
use anyhow::{Context, Result, ensure};
use reqwest::Url;
use serde::Deserialize;
use std::{
    env,
    ffi::{OsStr, OsString},
    fs,
    io::{self, IsTerminal, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Deserialize, Default)]
struct Session {
    api: Option<String>,
    user: Option<String>,
    token: Option<String>,
    chain: Option<String>,
    proxy: Option<String>,
    ca: Option<PathBuf>,
    key: Option<String>,
}

fn home() -> Result<PathBuf> {
    session_home(|name| env::var_os(name))
}

fn session_home(get: impl Fn(&str) -> Option<OsString>) -> Result<PathBuf> {
    // A script targeting a separate legacy home must never fall through
    // to the user's default psicl account.
    ensure!(
        get("CLPSI_HOME").is_none(),
        "Rename CLPSI_HOME to PSICL_HOME or unset it before using psicl"
    );
    get("PSICL_HOME")
        .map(PathBuf::from)
        .or_else(|| get("HOME").map(|v| PathBuf::from(v).join(".psicl")))
        .context("Set HOME or PSICL_HOME")
}

fn private(meta: &fs::Metadata) -> Result<()> {
    ensure!(
        meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o077 == 0,
        "psicl session and its directories must be private to this user"
    );
    Ok(())
}

fn load(dir: &Path, name: &str) -> Result<Option<Session>> {
    ensure!(dir.is_absolute(), "Expected an absolute psicl home");
    let dir_meta = match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    private(&dir_meta)?;
    ensure!(dir_meta.is_dir(), "Expected a private psicl directory");
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join(name))
    {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    let meta = file.metadata()?;
    private(&meta)?;
    ensure!(
        meta.is_file() && meta.nlink() == 1,
        "Expected a private psicl session file"
    );
    serde_json::from_slice(&bounded(file, 64 << 10)?)
        .map(Some)
        .context("Invalid psicl session")
}

// The primary record wins, even when signed out. Only an explicit origin
// can select a secondary record. Never search for any available credential.
fn select(dir: &Path, requested: Option<&Url>) -> Result<Option<Session>> {
    let primary = load(dir, "session.json")?;
    let Some(url) = requested else {
        return Ok(primary);
    };
    let matches =
        |s: &Session| s.api.as_deref().and_then(|s| origin_url(s).ok()).as_ref() == Some(url);
    if primary.as_ref().is_some_and(matches) {
        return Ok(primary);
    }
    let host = url.domain().context("Expected a service domain")?;
    let name = match url.port() {
        Some(port) => format!("{host}_{port}.json"),
        None => format!("{host}.json"),
    };
    Ok(load(&dir.join("networks"), &name)?.filter(matches))
}

pub(super) fn active_origin() -> Result<Option<String>> {
    select(&home()?, None)?
        .and_then(|s| s.api)
        .map(|s| {
            origin_url(&s)?;
            Ok(s)
        })
        .transpose()
}

fn interactive() -> bool {
    env::var_os("CI").is_none()
        && io::stdin().is_terminal()
        && io::stdout().is_terminal()
        && io::stderr().is_terminal()
}

fn ask(prompt: &str) -> Result<String> {
    eprint!("{prompt}");
    io::stderr().flush()?;
    let mut answer = String::new();
    ensure!(
        io::stdin().read_line(&mut answer)? != 0,
        "Sign-in cancelled"
    );
    Ok(answer.trim().to_owned())
}

fn find_psicl(exe: &Path, path: &OsStr) -> Result<PathBuf> {
    std::iter::once(exe.with_file_name("psicl"))
        .chain(
            env::split_paths(path)
                .filter(|p| p.is_absolute())
                .map(|p| p.join("psicl")),
        )
        .find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
        .context("Install psicl with vault.wasm beside it, and put psicl on PATH or next to psidk")
}

pub(super) struct Target {
    api: String,
    ca: Option<PathBuf>,
    proxy: Option<String>,
    saved: Session,
    explicit_token: bool,
}

impl Target {
    pub(super) fn new(opts: &Options) -> Result<Self> {
        let explicit_token = opts.get("--use-login").is_some();
        let request = opts.get("--network").map(origin_url).transpose()?;
        ensure!(
            !explicit_token || request.is_some(),
            "--use-login requires an explicit -a URL"
        );
        let saved = if explicit_token {
            Session::default()
        } else {
            select(&home()?, request.as_ref())?.unwrap_or_default()
        };
        let api = if let Some(api) = &saved.api {
            api.clone()
        } else if let Some(api) = opts.get("--network") {
            api.to_owned()
        } else {
            ensure!(
                interactive(),
                "No active psicl network. Run psicl -a https://HOST to sign in or specify -a URL"
            );
            ask("Network URL (https://...): ")?
        };
        let origin = origin_url(&api)?;
        let custom = opts
            .get("--ca")
            .map(PathBuf::from)
            .or_else(|| env::var_os("PSIDK_CA").map(PathBuf::from));
        let proxy = opts.get("--proxy").map(str::to_owned);
        let mut ca = saved.ca.clone();
        if let Some(path) = &ca {
            ensure!(
                path.is_absolute(),
                "Sign in with psicl using an absolute CA path"
            );
        }
        if saved.token.is_some() {
            ensure!(origin.scheme() == "https", "Saved logins require HTTPS");
            ensure!(
                saved.user.as_deref().is_some_and(account_name),
                "Invalid psicl user"
            );
            ensure!(saved.chain.is_some(), "Missing chain in psicl session");
            ensure!(
                custom.as_ref().is_none_or(|p| Some(p) == ca.as_ref())
                    && proxy
                        .as_ref()
                        .is_none_or(|p| Some(p) == saved.proxy.as_ref()),
                "Use the CA and proxy saved by psicl, or sign in with psicl again"
            );
        } else if let Some(path) = custom {
            ca = Some(std::path::absolute(path)?);
        }
        let proxy = proxy.or_else(|| saved.proxy.clone());
        Ok(Self {
            api,
            ca,
            proxy,
            saved,
            explicit_token,
        })
    }

    pub(super) fn ca(&self) -> Option<&Path> {
        self.ca.as_deref()
    }

    pub(super) fn proxy(&self) -> Option<&str> {
        self.proxy.as_deref()
    }

    fn connect(&self, expected: Option<&str>) -> Result<(Public, String)> {
        let mut ca = self.ca.clone();
        if let Some(path) = &mut ca
            && path.is_dir()
        {
            path.push("ca.pem")
        }
        let mut public = Public::new(&self.api, ca.as_deref(), self.proxy.as_deref())?;
        // A network can be reset at the same HTTPS origin. Check its public
        // identity before attaching a saved bearer to any SDK or Files read.
        let id = super::sdk::identify(&public)?;
        check_chain(&id, self.saved.chain.as_deref())?;
        check_chain(&id, expected)?;
        if self.explicit_token {
            public.use_login()?
        } else if let Some(token) = &self.saved.token {
            public.bearer(token)?
        }
        Ok((public, id))
    }

    fn sign_in(&self) -> Result<Session> {
        ensure!(
            interactive() && !self.explicit_token && self.api.starts_with("https://"),
            "Sign-in required for {}. Run psicl -a {} and sign in before retrying",
            self.api,
            self.api
        );
        let program = find_psicl(
            &env::current_exe()?,
            &env::var_os("PATH").unwrap_or_default(),
        )?;
        let other = active_origin()?
            .map(|s| origin_url(&s))
            .transpose()?
            .is_some_and(|primary| {
                origin_url(&self.api).is_ok_and(|requested| requested != primary)
            });
        let renew = self.saved.token.is_some() && self.saved.key.is_some();
        if other && !renew {
            eprintln!("Signing in here will change the primary psicl network.");
        }
        eprintln!("Sign-in required for {} ({}).", self.api, program.display());
        let answer = ask("Sign in through psicl now? [Y/n] ")?;
        ensure!(
            matches!(answer.to_ascii_lowercase().as_str(), "" | "y" | "yes"),
            "Sign-in cancelled"
        );
        let mut cmd = Command::new(program);
        cmd.env_remove("PSIBASE_TOKEN")
            .env_remove("PSIBASE_CA")
            .args(["-a", &self.api]);
        if let Some(path) = &self.ca {
            cmd.arg("--ca").arg(path);
        }
        if let Some(proxy) = &self.proxy {
            cmd.arg("--proxy").arg(proxy);
        }
        if let (Some(_), Some(user), Some(key)) =
            (&self.saved.token, &self.saved.user, &self.saved.key)
        {
            eprintln!("Renewing the psicl login for {user}.");
            cmd.args(["login", user, "--key", key]);
            if other {
                ensure!(
                    self.proxy.is_none(),
                    "Renew this network's proxied session directly in psicl"
                );
                let address = self
                    .api
                    .trim_start_matches("https://")
                    .trim_end_matches('/');
                cmd.args(["--network", address]);
            }
        } else {
            eprintln!("Choose Sign in. When Your apps appears, press Ctrl-Q to return to psidk.");
            cmd.arg("open");
        }
        ensure!(
            cmd.status().context("Starting psicl")?.success(),
            "psicl sign-in failed"
        );
        let session = select(&home()?, Some(&origin_url(&self.api)?))?
            .context("psicl did not sign in to the selected network")?;
        ensure!(
            session.token.is_some()
                && session.user.as_deref().is_some_and(account_name)
                && session.chain.is_some(),
            "psicl closed without signing in"
        );
        ensure!(
            session.ca == self.ca && session.proxy == self.proxy,
            "psicl connection settings changed during sign-in. Retry the command"
        );
        Ok(session)
    }
}

fn check_chain(id: &str, expected: Option<&str>) -> Result<()> {
    if let Some(chain) = expected {
        ensure!(
            chain.len() == 64 && chain.bytes().all(|c| c.is_ascii_hexdigit()),
            "Invalid psicl chain ID"
        );
        ensure!(
            id.eq_ignore_ascii_case(chain),
            "Network differs from the signed-in psicl session. Check the network and sign in again"
        );
    }
    Ok(())
}

// Retry the complete read once, including locks and content IDs. Never retry
// a write, a transport error, a changed chain or an authorization refusal.
pub(super) fn read<T>(opts: &Options, f: impl Fn(&Public, &str) -> Result<T>) -> Result<T> {
    let target = Target::new(opts)?;
    Ok(target.read(f)?.0)
}

impl Target {
    // Only publication needs the checked transport after the preflight.
    pub(super) fn read<T>(
        mut self,
        f: impl Fn(&Public, &str) -> Result<T>,
    ) -> Result<(T, Public, String)> {
        let (client, id) = self.connect(None)?;
        match f(&client, &id) {
            Err(e) if e.is::<super::SignInRequired>() && !self.explicit_token => {
                self.saved = self.sign_in().with_context(|| e.to_string())?;
                let (fresh, _) = self.connect(Some(&id))?;
                Ok((f(&fresh, &id)?, fresh, id))
            }
            other => Ok((other?, client, id)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn fixture() -> Result<tempfile::TempDir> {
        let root = tempfile::tempdir()?;
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700))?;
        Ok(root)
    }
    fn save(path: &Path, value: serde_json::Value) -> Result<()> {
        fs::write(path, serde_json::to_vec(&value)?)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        Ok(())
    }

    #[test]
    fn psicl_home_and_executable_selection() -> Result<()> {
        let root = fixture()?;
        let dir = root.path();
        let home = |name: &str| (name == "HOME").then(|| dir.as_os_str().to_owned());
        assert_eq!(session_home(home)?, dir.join(".psicl"));
        let custom = |name: &str| match name {
            "PSICL_HOME" => Some(dir.join("custom").into_os_string()),
            _ => home(name),
        };
        assert_eq!(session_home(custom)?, dir.join("custom"));
        assert!(
            session_home(|name| match name {
                "CLPSI_HOME" => Some(dir.join("legacy").into_os_string()),
                _ => home(name),
            })
            .is_err()
        );

        let exe = dir.join("psidk");
        let bin = dir.join("bin");
        fs::create_dir(&bin)?;
        let path = env::join_paths([Path::new("."), &bin])?;
        assert!(find_psicl(&exe, &path).is_err());
        for client in [bin.join("psicl"), dir.join("psicl")] {
            fs::write(&client, b"fixture")?;
            fs::set_permissions(&client, fs::Permissions::from_mode(0o700))?;
            assert_eq!(find_psicl(&exe, &path)?, client);
        }
        Ok(())
    }

    #[test]
    fn only_the_home_network_is_implicit() -> Result<()> {
        let root = fixture()?;
        let dir = root.path();
        let networks = dir.join("networks");
        fs::create_dir(&networks)?;
        fs::set_permissions(&networks, fs::Permissions::from_mode(0o700))?;
        let side = origin_url("https://side.localhost:2345")?;
        let file = networks.join("side.localhost_2345.json");
        save(
            &file,
            serde_json::json!({"api":side.as_str(),"user":"bob","token":"fixture"}),
        )?;
        assert!(select(dir, None)?.is_none());
        assert_eq!(
            select(dir, Some(&side))?.unwrap().user.as_deref(),
            Some("bob")
        );
        let main = dir.join("session.json");
        save(
            &main,
            serde_json::json!({"api":"https://main.localhost","user":"alice","token":"fixture","sign_in":3}),
        )?;
        assert_eq!(select(dir, None)?.unwrap().user.as_deref(), Some("alice"));
        assert_eq!(
            select(dir, Some(&side))?.unwrap().user.as_deref(),
            Some("bob")
        );
        for other in [
            "https://other.localhost",
            "http://main.localhost",
            "https://main.localhost:1234",
        ] {
            assert!(select(dir, Some(&origin_url(other)?))?.is_none());
        }
        save(
            &file,
            serde_json::json!({"api":"https://another.localhost","token":"fixture"}),
        )?;
        assert!(select(dir, Some(&side))?.is_none());
        save(
            &main,
            serde_json::json!({"api":"https://main.localhost","user":null,"token":null}),
        )?;
        assert!(select(dir, None)?.unwrap().token.is_none());
        Ok(())
    }

    #[test]
    fn reject_untrusted_session_storage() -> Result<()> {
        let root = fixture()?;
        let dir = root.path();
        let path = dir.join("session.json");
        save(&path, serde_json::json!({"api":"https://main.localhost"}))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
        assert!(select(dir, None).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let copy = dir.join("copy");
        fs::hard_link(&path, &copy)?;
        assert!(select(dir, None).is_err());
        fs::remove_file(&path)?;
        symlink(&copy, &path)?;
        assert!(select(dir, None).is_err());
        fs::remove_file(&path)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o755))?;
        assert!(select(dir, None).is_err());
        Ok(())
    }
    #[test]
    fn check_saved_chain_before_auth_and_after_login() -> Result<()> {
        let actual = "ab".repeat(32);
        check_chain(&actual, None)?;
        check_chain(&actual, Some(&actual.to_uppercase()))?;
        for expected in ["cd".repeat(32), "ff".to_string(), "".to_string()] {
            assert!(check_chain(&actual, Some(&expected)).is_err());
        }
        Ok(())
    }

    #[test]
    fn only_unauthenticated_reads_request_sign_in() {
        let denied = super::super::check_login("ipfs", 403).unwrap_err();
        assert!(!denied.is::<super::super::SignInRequired>());
        let expired = super::super::check_login("ipfs", 401).unwrap_err();
        assert!(expired.is::<super::super::SignInRequired>());
    }
}
