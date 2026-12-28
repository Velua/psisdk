//! One private workspace per limited build. An out-of-process guard survives
//! CPU / RSS termination and removes all scratch, including incomplete output.
use crate::{Options, files, limits, write_zip};
use anyhow::{Context, Result, bail, ensure};
use std::sync::OnceLock;
use std::{
    env, fs, io::ErrorKind, os::unix::fs::PermissionsExt, path::Path, process::Command, thread,
    time::Duration,
};

static DISK: OnceLock<u64> = OnceLock::new();
// Only a limited child sets this guard. Host writes check the shared workspace
// synchronously. The parent also watches writes made through WASI.
pub fn before_write(size: u64) -> Result<()> {
    if let Some(limit) = DISK.get() {
        let current = footprint(&env::temp_dir())?;
        ensure!(
            current <= *limit && size <= limit - current,
            "Disk limit exceeded ({current} + {size} > {limit} bytes)"
        );
    }
    Ok(())
}
fn positive(raw: &str) -> Result<u64> {
    ensure!(
        !raw.is_empty() && raw.bytes().all(|x| x.is_ascii_digit()),
        "Expected a positive integer, got {raw}"
    );
    let n = raw.parse::<u64>()?;
    ensure!(n > 0, "Expected a positive limit");
    Ok(n)
}
fn bytes(raw: &str) -> Result<u64> {
    let (n, s) = raw.split_at(raw.bytes().take_while(u8::is_ascii_digit).count());
    let scale: u64 = match s.to_ascii_lowercase().as_str() {
        "" | "b" => 1,
        "k" | "kib" => 1 << 10,
        "m" | "mib" => 1 << 20,
        "g" | "gib" => 1 << 30,
        "kb" => 1000,
        "mb" => 1_000_000,
        "gb" => 1_000_000_000,
        _ => bail!("Expected bytes or KiB, MiB, GiB"),
    };
    positive(n)?
        .checked_mul(scale)
        .context("Byte limit is too large")
}

#[derive(Default)]
pub struct Policy {
    pub memory: Option<u64>,
    pub disk: Option<u64>,
    pub cpu: Option<u64>,
    pub gas: Option<u64>,
    pub meter: bool,
}
impl Policy {
    pub fn parse(opt: &Options) -> Result<Self> {
        let default = opt.get("--sandbox").is_some();
        let amount = |key: &str, fallback: u64| -> Result<Option<u64>> {
            Ok(opt
                .get(key)
                .map(bytes)
                .transpose()?
                .or(default.then_some(fallback)))
        };
        let gas = opt.get("--gas-limit").map(positive).transpose()?;
        Ok(Self {
            memory: amount("--max-memory", 8 << 30)?,
            disk: amount("--max-disk", 2 << 30)?,
            cpu: opt
                .get("--max-cpu")
                .map(positive)
                .transpose()?
                .or(default.then_some(600)),
            gas,
            meter: gas.is_some() || opt.get("--measure-gas").is_some(),
        })
    }
    pub fn supervise(&self) -> bool {
        self.memory.is_some() || self.disk.is_some() || self.cpu.is_some()
    }
    pub fn activate(&self) -> Result<()> {
        limits::enforce(self.cpu, self.memory)?;
        if let Some(disk) = self.disk {
            DISK.set(disk)
                .map_err(|_| anyhow::anyhow!("Disk policy already set"))?;
            // Enforce the single-file bound synchronously even between samples.
            // SAFETY: get/setrlimit take valid pointers, and only affect this child.
            unsafe {
                let mut limit: libc::rlimit = std::mem::zeroed();
                if libc::getrlimit(libc::RLIMIT_FSIZE, &mut limit) != 0 {
                    return Err(std::io::Error::last_os_error().into());
                }
                limit.rlim_cur = limit.rlim_cur.min(disk);
                if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0 {
                    return Err(std::io::Error::last_os_error().into());
                }
                libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
            }
        }
        Ok(())
    }
    pub fn check(&self) -> Result<()> {
        let (cpu, rss) = limits::usage()?;
        ensure!(
            self.cpu.is_none_or(|n| cpu < n as f64),
            "CPU time limit exceeded"
        );
        ensure!(
            self.memory.is_none_or(|n| rss <= n),
            "Memory limit exceeded"
        );
        Ok(())
    }
    pub fn supervise_build(&self, cmd: &str, opt: &Options) -> Result<()> {
        let root = tempfile::Builder::new()
            .prefix("psidk-build-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()?;
        let out = root.path().join("release");
        let mut child = Command::new(env::current_exe()?);
        child
            .arg("--build-worker")
            .arg(cmd)
            .arg(opt.arg.as_ref().unwrap())
            .env("TMPDIR", root.path());
        for (k, v) in &opt.flags {
            // The parent already selected and verified the SDK for local builds.
            if cmd == "build"
                && matches!(
                    k.as_str(),
                    "--network" | "--proxy" | "--ca" | "--use-login" | "--use-clpsi"
                )
            {
                continue;
            }
            if k == "--zip" || k == "--out" {
                continue;
            }
            child.arg(k);
            if !v.is_empty() {
                child.arg(v);
            }
        }
        if cmd == "build" {
            opt.need("--out")?;
            child.arg("--out").arg(&out);
        }
        // Isolate the worker's diagnostics from its file size limit.
        child.stderr(std::process::Stdio::piped());
        let mut process = child.spawn()?;
        let mut diagnostic = process.stderr.take().context("Worker diagnostics")?;
        let forward = thread::spawn(move || std::io::copy(&mut diagnostic, &mut std::io::stderr()));
        let mut peak = 0;
        let status = (|| -> Result<_> {
            loop {
                if let Some(limit) = self.disk {
                    peak = peak.max(footprint(root.path())?);
                    ensure!(
                        peak <= limit,
                        "Disk limit exceeded ({peak} > {limit} bytes)"
                    );
                }
                if let Some(exit) = process.try_wait()? {
                    return Ok(exit);
                }
                thread::sleep(Duration::from_millis(10));
            }
        })();
        let status = match status {
            Ok(status) => status,
            Err(e) => {
                let _ = process.kill();
                let _ = process.wait();
                return Err(e);
            }
        };
        forward
            .join()
            .map_err(|_| anyhow::anyhow!("Diagnostics worker failed"))??;
        ensure!(status.success(), "Build worker stopped ({status})");
        if self.disk.is_some() {
            peak = peak.max(footprint(root.path())?);
        }
        // Project output stays private until the last resource check succeeds.
        if cmd == "build" {
            let result = files::read_bundle(&out)?;
            let zip = opt.get("--zip");
            if let Some(limit) = self.disk {
                let published: u64 = result.values().map(|b| b.len() as u64).sum();
                let receipt = if opt.get("--release").is_some() {
                    std::fs::metadata(crate::receipt_path(&out))?.len()
                } else {
                    0
                };
                let extra = if zip.is_some() {
                    files::zip(&result)?.len() as u64
                } else {
                    0
                };
                peak = peak.max(published + extra + receipt);
                ensure!(
                    peak <= limit,
                    "Disk limit exceeded ({peak} > {limit} bytes)"
                );
            }
            files::write_dir(Path::new(opt.need("--out")?), &result)?;
            if opt.get("--release").is_some() {
                let record = std::fs::read(crate::receipt_path(&out))?;
                crate::create(&crate::receipt_path(Path::new(opt.need("--out")?)), &record)?;
            }
            if let Some(p) = zip {
                write_zip(Path::new(p), &result)?;
            }
        }
        if let Some(limit) = self.disk {
            eprintln!("disk_peak_sampled_bytes={peak} disk_limit_bytes={limit}");
        }
        Ok(())
    }
}
fn footprint(path: &Path) -> Result<u64> {
    walk(path, 0)
}
fn walk(path: &Path, depth: usize) -> Result<u64> {
    let mut total = 0u64;
    let entries = match fs::read_dir(path) {
        Ok(dir) => dir,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let entry = entry?;
        let meta = match entry.metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let size = if meta.is_dir() {
            // Only recognize the host-created read-only sysroot in a
            // top-level C++ job. Never exempt a project or guest subfolder.
            if depth == 1
                && entry.file_name() == "sdk"
                && path
                    .file_name()
                    .is_some_and(|n| n.as_encoded_bytes().starts_with(b"psidk-cpp-"))
            {
                crate::cpp::SERVICE_BYTES
            } else {
                walk(&entry.path(), depth + 1)?
            }
        } else {
            ensure!(meta.is_file(), "Unexpected file type in compiler scratch");
            meta.len()
        };
        total = total.checked_add(size).context("Disk usage overflow")?;
    }
    Ok(total)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn read_only_cpp_reservation_is_scoped_to_the_job() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let job = tmp.path().join("psidk-cpp-123");
        fs::create_dir_all(job.join("sdk/include"))?;
        fs::write(job.join("sdk/include/example.h"), b"header")?;
        fs::create_dir_all(job.join("work/psidk-cpp-abc/sdk"))?;
        fs::write(job.join("work/psidk-cpp-abc/sdk/output"), b"other")?;
        fs::create_dir_all(tmp.path().join("release/sdk"))?;
        fs::write(tmp.path().join("release/sdk/foo"), b"input")?;
        assert_eq!(footprint(tmp.path())?, crate::cpp::SERVICE_BYTES + 10);
        Ok(())
    }
    #[test]
    fn sizes() {
        assert_eq!(bytes("2GiB").unwrap(), 2 << 30);
        assert_eq!(bytes("24MiB").unwrap(), 24 << 20);
        assert_eq!(bytes("20kb").unwrap(), 20000);
        for s in ["0", "-2", "1.5G", "3Ki", "18446744073709551615G", "auto"] {
            assert!(bytes(s).is_err());
        }
    }
}
