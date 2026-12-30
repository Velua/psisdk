//! Pinned release recipes from cpp-service.mjs and cpp.mjs. Each compilation
//! stages only declared inputs and passes the resulting private tree to WASI.
use crate::{files::Tree, host::Host, sdk_read};
use anyhow::{Context, Result, ensure};
use flate2::read::GzDecoder;
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    time::{Duration, SystemTime},
};

const EPOCH: SystemTime = SystemTime::UNIX_EPOCH;
// Total payload bytes of the exact service.pack in ide-hashes.json.
// Reserve once. The 18,011 files are mounted read-only for both jobs.
pub(crate) const SERVICE_BYTES: u64 = 200_378_375;
const CLANG: &str = "sdk/cpp/clang.wasm";
const LDLINK: &str = "sdk/cpp/wasm-ld.wasm";

fn create(root: &Path, name: &str) -> Result<File> {
    ensure!(
        !name.contains('\\') && name.split('/').all(|part| !matches!(part, "" | "." | "..")),
        "Invalid C++ input path {name:?}"
    );
    let dest = root.join(name);
    fs::create_dir_all(dest.parent().context("Invalid C++ input")?)?;
    Ok(File::create_new(dest)?)
}

fn timestamp(file: &File) -> Result<()> {
    Ok(file.set_modified(EPOCH + Duration::from_secs(946_684_800))?)
}

// service.pack stores a gzip stream of (name length, file size, UTF-8 path,
// contents). Stream directly to the job so the entire sysroot isn't duplicated.
fn mount_sdk(ide: &Path, sdk: &Path) -> Result<()> {
    let pack = sdk_read(ide, "sdk/cpp/service.pack")?;
    crate::sandbox::before_write(SERVICE_BYTES)?;
    let mut remaining = SERVICE_BYTES;
    let mut input = BufReader::new(GzDecoder::new(&pack[..]));
    let mut budget = 256 * 1024 * 1024u64;
    while !input.fill_buf()?.is_empty() {
        let mut header = [0; 8];
        input.read_exact(&mut header)?;
        let len = u32::from_le_bytes(header[..4].try_into()?) as usize;
        let size = u32::from_le_bytes(header[4..].try_into()?) as u64;
        ensure!(len <= 4096, "Oversized C++ SDK path");
        budget = budget
            .checked_sub(8 + len as u64 + size)
            .context("Oversized C++ SDK archive")?;
        let mut name = vec![0; len];
        input.read_exact(&mut name)?;
        let mut file = create(sdk, std::str::from_utf8(&name)?)?;
        remaining = remaining
            .checked_sub(size)
            .context("C++ SDK exceeds its reservation")?;
        let written = io::copy(&mut input.by_ref().take(size), &mut file)?;
        ensure!(written == size, "Truncated C++ SDK archive");
        timestamp(&file)?;
    }
    ensure!(remaining == 0, "C++ SDK reservation mismatch");
    Ok(())
}

fn workspace(files: &Tree) -> Result<tempfile::TempDir> {
    let tmp = tempfile::Builder::new()
        .prefix("psidk-cpp-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    for dir in ["work", "tmp", "bindings"] {
        fs::create_dir(tmp.path().join(dir))?;
    }
    for (path, data) in files {
        ensure!(
            path.starts_with("work/") || path.starts_with("bindings/generated/"),
            "Unexpected C++ input {path:?}"
        );
        let mut file = create(tmp.path(), path)?;
        crate::sandbox::before_write(data.len() as u64)?;
        file.write_all(data)?;
        timestamp(&file)?;
    }
    Ok(tmp)
}

// Prefer authenticated provider declarations over generated fallback aliases.
// Generated ABI assertions are always reachable via /bindings/generated/.
fn headers(files: &Tree) -> Vec<String> {
    let mut roots = BTreeSet::new();
    let mut generated = BTreeSet::new();
    for path in files.keys() {
        let Some(local) = path.strip_prefix("work/") else {
            continue;
        };
        let mut parts = local.splitn(3, '/');
        let (Some(kind), Some(name), Some(rest)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if matches!(kind, "deps" | "libraries" | "inputs") && rest.starts_with("include/") {
            roots.insert(format!("/work/{kind}/{name}/include"));
        } else if kind == "deps" && rest.starts_with("cpp/include/") {
            generated.insert(format!("/work/deps/{name}/cpp/include"));
        }
    }
    roots.into_iter().chain(generated).collect()
}

fn words(s: &str) -> Vec<String> {
    s.split_ascii_whitespace().map(str::to_owned).collect()
}

fn compile(
    host: &Host,
    dirs: &[(&str, &Path, bool)],
    env: &[(&str, &str)],
    clang: Vec<String>,
    ld: Vec<String>,
    output: &Path,
) -> Result<Vec<u8>> {
    let env: Vec<_> = env
        .iter()
        .map(|&(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    host.run(CLANG, dirs, &clang, &env)?;
    host.run(LDLINK, dirs, &ld, &env)?;
    let meta = fs::symlink_metadata(output)?;
    ensure!(
        meta.is_file() && meta.len() <= 64 << 20,
        "Invalid C++ linker output"
    );
    let code = fs::read(output)?;
    // Service builds target the Psibase wide-arithmetic proposal. This
    // validator never executes application bytes. Freestanding UI Wasm
    // still has to work with the baseline browser feature set.
    let mut features = wasmtime::Config::new();
    features.wasm_wide_arithmetic(clang.iter().any(|arg| arg == "-mwide-arithmetic"));
    wasmtime::Module::validate(
        &wasmtime::Engine::new(&features)
            .map_err(|e| anyhow::anyhow!("Invalid validation engine: {e:#}"))?,
        &code,
    )
    .map_err(|e| anyhow::anyhow!("Invalid linked C++ module: {e:#}"))?;
    Ok(code)
}

pub fn service(host: &Host, ide: &Path, files: &Tree, source: &str) -> Result<Vec<u8>> {
    ensure!(
        source.starts_with("services/") && source.ends_with(".cpp"),
        "Invalid service path {source}"
    );
    unit_service(host, ide, files, source, false)
}

// The SDK selects the translation unit. No project arguments or linker scripts.
pub(crate) fn unit_service(
    host: &Host,
    ide: &Path,
    files: &Tree,
    entry: &str,
    debug: bool,
) -> Result<Vec<u8>> {
    let input = format!("work/{entry}");
    ensure!(files.contains_key(&input), "Missing C++ source {entry}");
    let tmp = workspace(files)?;
    let root = tmp.path();
    let sdk = root.join("sdk");
    mount_sdk(ide, &sdk)?;
    let mut clang =
        words("clang++ --target=wasm32-wasip1 -std=c++23 -fno-exceptions -fno-stack-protector");
    clang.extend(words(if debug {
        "-O0 -g -gdwarf-4"
    } else {
        "-Os -flto=full"
    }));
    clang.extend(words(
        "-DPSIO_EXCEPTIONS_ENABLED=0 -DPSIO_HAVE_SIMDJSON=0 -DPSIO_CODEC_ABORT_HANDLER=psibase_psio_codec_abort -DCOMPILING_WASM -DCOMPILING_SERVICE \
        -msign-ext -mnontrapping-fptoint -mbulk-memory -mwide-arithmetic -mthread-model single -Werror=date-time -nostdinc",
    ));
    let roots = headers(files);
    for include in [
        "/sdk/platform",
        "/sdk/include/wasm32-wasip1/c++/v1",
        "/sdk/clang",
        "/sdk/include/wasm32-wasip1",
        "/sdk/include",
        "/bindings",
    ]
    .into_iter()
    .chain(roots.iter().map(String::as_str))
    {
        clang.extend(["-isystem".to_owned(), include.to_owned()]);
    }
    clang.extend([
        "-c".into(),
        format!("/{input}"),
        "-o".into(),
        "/tmp/service.o".into(),
    ]);
    let mut ld = words(
        "wasm-ld --stack-first --threads=1 --lto-O2 --entry=start --export=called --export=psibase_alloc -z stack-size=65536 \
        --no-merge-data-segments --strip-all /tmp/service.o -L/sdk/lib -lpsibase-service-base -lpsibase \
        -lpsibase-service-verbose-abort -lcrypto -lz -lc++ -lc++abi-replacements -lc-simple-malloc \
        -lpsibase-service-wasi-polyfill /sdk/lib/rt.a -o /tmp/service.wasm",
    );
    if debug {
        ld.retain(|item| item != "--strip-all");
    }
    compile(
        host,
        &[
            ("/", root, false),
            ("/work", &root.join("work"), false),
            ("/sdk", &sdk, false),
            ("/bindings", &root.join("bindings"), false),
            ("/tmp", &root.join("tmp"), true),
        ],
        &[
            ("LANG", "C"),
            ("PWD", "/work"),
            ("TMPDIR", "/tmp"),
            ("SOURCE_DATE_EPOCH", "946684800"),
        ],
        clang,
        ld,
        &root.join("tmp/service.wasm"),
    )
}

pub fn standalone(
    host: &Host,
    files: &Tree,
    mode: &crate::profile::Profile,
    path: &str,
) -> Result<Vec<u8>> {
    let entry = if mode.debug {
        format!("work/{path}")
    } else {
        "work/main.cpp".into()
    };
    ensure!(files.contains_key(&entry), "Missing standalone C++ source");
    let tmp = workspace(files)?;
    let root = tmp.path();
    fs::create_dir(root.join("sysroot"))?;
    let mut clang = words(
        "clang++ --target=wasm32-unknown-unknown -std=c++20 -ffreestanding -fno-exceptions -fno-rtti -nostdinc",
    );
    clang.extend(headers(files).into_iter().map(|p| format!("-I{p}")));
    clang.push("-Werror=date-time".into());
    let level = if mode.debug { "0" } else { "s" };
    clang.push(format!("-O{level}"));
    clang.extend(words(if mode.debug {
        "-g -gdwarf-4"
    } else {
        "-flto=full"
    }));
    clang.extend([
        "-c".into(),
        format!("/{entry}"),
        "-o".into(),
        "/work/main.o".into(),
    ]);
    let mut ld = words("wasm-ld --threads=1 --no-entry --export-all");
    if !mode.debug {
        ld.extend(words("--strip-all --lto-O2"));
    }
    ld.extend(words("/work/main.o -o /work/main.wasm"));
    compile(
        host,
        &[
            ("/", root, false),
            ("/work", &root.join("work"), true),
            ("/tmp", &root.join("tmp"), true),
        ],
        &[
            ("PWD", "/work"),
            ("TMPDIR", "/tmp"),
            ("LANG", "C"),
            ("SOURCE_DATE_EPOCH", "946684800"),
        ],
        clang,
        ld,
        &root.join("work/main.wasm"),
    )
}
