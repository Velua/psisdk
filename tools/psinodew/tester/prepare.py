#!/usr/bin/env python3
"""Stage the tester for a page: Psibase's chains of a test and the host
functions over them (rust/node/psitest-chain), and this folder's exports.

    prepare.py PSIBASE STAGE

The tester has a stage of its own. It starts as the node's stage
(../prepare.py), so the chain code is the browser node's, and then gets what
a tester needs and the node does not; the node's own stage and build are
left as they are.

psitest-chain is read from the pinned tree. A pin from before the crate
existed has none: PSITEST_CHAIN_SOURCE then names the crate's folder."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
NODE = HERE.parent
stage = Path(sys.argv[2]).resolve()
subprocess.run([sys.executable, NODE / 'prepare.py', sys.argv[1], stage], check=True)
pin = stage / 'pin'
source = Path(os.environ.get('PSITEST_CHAIN_SOURCE') or pin / 'rust/node/psitest-chain')
if not (source / 'src/chain.rs').is_file():
    sys.exit('The pinned tree has no rust/node/psitest-chain: name its folder in PSITEST_CHAIN_SOURCE')

def patch(path, old, new, count=1):
    text = path.read_text()
    if text.count(old) != count:
        sys.exit(f"Unexpected source in {path} for {old[:50]}")
    path.write_text(text.replace(old, new))

chain = stage / 'psitest-chain'
if chain.exists():
    shutil.rmtree(chain)
shutil.copytree(source / 'src', chain / 'src')
(chain / 'Cargo.toml').write_text('''[package]
name="psitest-chain"
version="0.29.0"
edition="2021"
[dependencies]
psibase = { path = "../pin/rust/psibase" }
psio = { path = "../pin/external/psio/rust/psio" }
psinode-native = { path = "../psinode-native" }
psinode-storage = { path = "../psinode-storage" }
psizam = { path = "../psizam", features = ["engine"] }
''')
# The page's clocks, as in the staged node.
patch(chain / 'src/chain.rs', 'use std::time::{Duration, Instant};',
      'use psinode_native::platform::time::{Duration, Instant};')
patch(chain / 'src/host.rs', 'use std::time::Instant;', 'use psinode_native::platform::time::Instant;')
patch(chain / 'src/logger.rs', 'std::time::SystemTime::now()', 'psinode_native::platform::time::wall()')
for path in (chain / 'src').glob('*.rs'):
    text = path.read_text()
    if 'std::time::Instant' in text or 'SystemTime::now' in text:
        sys.exit(f"A clock of the machine is left in {path}")
# A chain keeps its state deltas in memory: there is no folder beside it.
patch(chain / 'src/chain.rs', 'Some(psinode_native::state_deltas::directory_of(&db.directory())),', 'None,')
# Nor a folder of compiled code beside the tester.
patch(stage / 'psizam/src/engine/runtime.rs', 'pub struct ArtifactCache;\n', '''pub struct ArtifactCache;
impl ArtifactCache {
    pub fn in_directory(_: std::path::PathBuf) -> Self {
        Self
    }
}
''')
# No thread looks at the clock for a run's limit: a run is not cut by time.
watchdog = stage / 'psinode-native/src/watchdog.rs'
text = watchdog.read_text()
start = text.index('        let worker = {\n            let shared = shared.clone();\n            std::thread::Builder::new()')
end = text.index('        WatchdogManager {\n            shared,\n            worker: Some(worker),\n        }', start)
watchdog.write_text(text[:start] + text[end:])
patch(watchdog, '            worker: Some(worker),', '            worker: None,')
patch(watchdog, 'fn run(shared: &Shared) {', '#[allow(dead_code)]\nfn run(shared: &Shared) {')

# A service asks the node for random bytes (`getRandom`), and the node reads
# the machine's source. In a page whoever embeds the tester names one.
natives = stage / 'psinode-native/src/native_functions.rs'
patch(natives, '''    use std::io::Read;
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(dest))
        .map_err(|e| Error::caused(Cause::Node, format!("getRandom: {e}")))
''', '''    match RANDOM.get() {
        Some(fill) => Ok(fill(dest)),
        None => Err(Error::caused(Cause::Node, "getRandom: no source of randomness was named")),
    }
''')
natives.write_text(natives.read_text()
                   + '\npub static RANDOM: std::sync::OnceLock<fn(&mut [u8])> = std::sync::OnceLock::new();\n')

# Each chain of a test has a vault of its own, and node-local services ask it
# in ordinary tests. So where the node has a stand-in the tester has Psibase's
# own vault: kept in memory, reading the page's clock, and drawing randomness
# from whoever embeds it.
vault = stage / 'psinode-vault'
shutil.rmtree(vault)
(vault / 'src').mkdir(parents=True)
(vault / 'Cargo.toml').write_text('''[package]
name="psinode-vault"
version="0.29.0"
edition="2021"
[dependencies]
psibase_vault = { path = "../pin/rust/psibase_vault" }
psio = { path = "../pin/external/psio/rust/psio" }
p256 = { version = "=0.13.2", default-features = false, features = ["ecdsa", "ecdh", "pkcs8", "pem", "sha256", "std"] }
aes-gcm = { version = "=0.10.3", default-features = false, features = ["aes", "alloc"] }
hmac = "0.12"
sha2 = "0.10"
rand_core = "0.6"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
''')
whole = vault / 'src/lib.rs'
shutil.copyfile(pin / 'rust/node/psinode-vault/src/lib.rs', whole)
shutil.copyfile(NODE / 'portable/platform.rs', vault / 'src/platform.rs')
shutil.copyfile(HERE / 'random.rs', vault / 'src/random.rs')
patch(whole, 'use rand_core::{OsRng, RngCore};', 'use crate::random::OsRng;\nuse rand_core::RngCore;')
patch(whole, 'use std::time::{Duration, Instant};', 'use crate::platform::time::{Duration, Instant};')
patch(whole, 'use std::io::Write;\n', '')
patch(whole, 'Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,',
      'Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::Unsupported) => None,')
text = whole.read_text()
start = text.index('        let tmp = self.path.with_extension("new");\n        let write = || -> std::io::Result<()> {')
end = text.index('        write().map_err(|e| format!("{}: {e}", self.path.display()))', start)
end = text.index('\n', end) + 1
text = text[:start] + '        let _ = (text, &self.path);\n        Ok(())\n' + text[end:]
if 'std::fs::' in text.replace('std::fs::read(&path)', ''):
    sys.exit(f"A file of the machine is left in {whole}")
whole.write_text(text + '\n#[allow(dead_code)]\nmod platform;\nmod random;\npub use random::RANDOM;\n')

exports = stage / 'psitestw'
if exports.exists():
    shutil.rmtree(exports)
(exports / 'src').mkdir(parents=True)
shutil.copyfile(HERE / 'lib.rs', exports / 'src/lib.rs')
(exports / 'Cargo.toml').write_text('''[package]
name="psitestw"
version="0.29.0"
edition="2021"
[lib]
crate-type=["cdylib"]
[dependencies]
psinode-native = { path = "../psinode-native" }
psinode-vault = { path = "../psinode-vault" }
psitest-chain = { path = "../psitest-chain" }
''')
(exports / 'build.rs').write_text('''fn main(){
    println!("cargo:rustc-link-arg=-zstack-size=16777216");
    println!("cargo:rustc-link-arg=--max-memory=1073741824");
}
''')
patch(stage / 'Cargo.toml', 'members = ["psinodew"]\nexclude = ["pin"]', 'members = ["psitestw"]\nexclude = ["pin", "psinodew"]')
lock = HERE / 'Cargo.lock'
if lock.is_file():
    shutil.copyfile(lock, stage / 'Cargo.lock')
