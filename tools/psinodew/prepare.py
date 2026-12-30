#!/usr/bin/env python3
"""Stage the pinned node without modifying the checkout or its workspace."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
PIN = 'becb3265e6d1c9854b3ae8d80a005c6088356b3d'
source, out = (Path(p).resolve() for p in sys.argv[1:])
PSIO = 'c9504032f069cdb49c6d6b7f6cf6a7add4a0413d'
native = out / 'psinode-native/src'
out.mkdir(exist_ok=True, parents=True)
marker = out / '.psinodew'
if any(out.iterdir()) and (not marker.is_file() or marker.read_text() != PIN):
    sys.exit('Use a new, empty staging directory')
marker.write_text(PIN)

def snapshot(repo, commit, target):
    # Read immutable objects only. Ignore checkout edits, including untracked modules.
    target.mkdir(parents=True, exist_ok=True)
    with subprocess.Popen(['git','-C',repo,'archive',commit],stdout=subprocess.PIPE) as archive:
        subprocess.run(['tar','-x','-C',target,'-f','-'],stdin=archive.stdout,check=True)
        if archive.wait():
            sys.exit(f"Cannot read {commit} from {repo}")

psio = os.environ.get('PSIO_SOURCE', source/'external/psio')
if (out/'pin').exists():
    shutil.rmtree(out/'pin')
snapshot(source,PIN,out/'pin')
source = out/'pin'
snapshot(psio,PSIO,source/'external/psio')
node = source/'rust/node'
for name in ['psinode-native', 'psinode-storage', 'psizam', 'psinodew', 'psinode-vault']:
    if (out / name).exists():
        shutil.rmtree(out / name)
    (out / name / 'src').mkdir(parents=True)

def write(path, text):
    (out / path).write_text(text)

def manifest(name, deps='', features=''):
    write(name + '/Cargo.toml', f'''[package]
name="{name}"
version="0.29.0"
edition="2021"
{features}
[dependencies]
{deps}
''')

def disk(path):
    return '{ path = ' + json.dumps(str(source / path)) + ' }'

base = f'''psibase = {disk('rust/psibase')}
psio = {disk('external/psio/rust/psio')}
serde_json = "1.0"
'''
write('Cargo.toml','''[workspace]
members = ["psinodew"]
exclude = ["pin"]
resolver = "2"
[profile.release]
opt-level = 2
panic = "abort"
strip = "debuginfo"
''')
lock = HERE / 'Cargo.lock'
shutil.copyfile(lock, out/'Cargo.lock')
manifest('psinodew', base + 'psinode-native={path="../psinode-native"}\npsinode-storage={path="../psinode-storage"}', '[lib]\ncrate-type=["cdylib"]')
shutil.copytree(HERE / 'src', out / 'psinodew/src', dirs_exist_ok=True)
manifest('psizam', '', '[features]\ndefault=[]\nengine=[]\ntesting=[]')
for path in ['lib.rs','admission']:
    src = node / 'psizam/src' / path
    dest = out / 'psizam/src' / path
    (shutil.copytree if src.is_dir() else shutil.copyfile)(src, dest)
manifest('psinode-native', base + '''psinode-storage = {path="../psinode-storage"}
psinode-vault = {path="../psinode-vault"}
psizam = {path="../psizam", features=["engine"]}
sha2_11 = {package="sha2",version="0.11"}
log="0.4"
libc="0.2"''','''[features]
embedding=[]
consensus-mutations=[]
test-faults=[]
testing=[]''')
shutil.copytree(node / 'psinode-native/src', native, dirs_exist_ok=True)
manifest('psinode-vault')
shutil.copyfile(HERE / 'portable/vault.rs',out/'psinode-vault/src/lib.rs')
for name in ['storage', 'engine']:
    adapter = HERE / name / 'prepare.py'
    subprocess.run([sys.executable, adapter, source, out],check=True)
def patch(name, old, new):
    path = native / name
    text = path.read_text()
    if text.count(old) != 1:
        sys.exit(f"Unexpected source in {path} for {old[:50]}")
    path.write_text(text.replace(old, new))

shutil.copyfile(HERE/'portable/mount.rs', native/'mount.rs')
patch('file_store.rs','use std::os::unix::fs::{FileExt, OpenOptionsExt};','use crate::platform::FileExt;')
patch('file_store.rs','.mode(0o644)','')
patch('health/ring.rs','use std::os::unix::fs::FileExt;', 'use crate::platform::FileExt;')
delta_file = (native/'state_delta_set.rs').read_text()
patch('state_delta_set.rs',delta_file[delta_file.index('pub struct Mapped {'):delta_file.index('/// An input of a merge:')],'''pub enum Mapped {}
impl Mapped {
    pub fn open(_: &Path) -> std::io::Result<Self> {
        Err(std::io::ErrorKind::Unsupported.into())
    }
}
impl AsRef<[u8]> for Mapped { fn as_ref(&self) -> &[u8] { match *self {} } }

''')
for path in native.rglob('*.rs'):
    text = path.read_text()
    if 'Instant' in text or 'SystemTime::now' in text:
        text = text.replace('std::time::Instant','crate::platform::time::Instant')
        text = text.replace('std::time::{Duration, Instant','crate::platform::time::{Duration, Instant')
        text = text.replace('std::time::SystemTime::now()', 'crate::platform::time::wall()')
        text = text.replace('SystemTime::now()', 'crate::platform::time::wall()')
        path.write_text(text)
shutil.copyfile(HERE/'portable/platform.rs',native/'platform.rs')
with (native/'lib.rs').open('a') as f:
    f.write('\npub mod platform;\n')

# These RPC types are omitted from psibase on wasm. Keep the native refusal wire fields.
rpc = (source/'rust/psibase/src/rpc.rs').read_text()
for name in ['PushRefusal', 'PushRefusalError']:
    start = rpc.index('pub struct '+name+' {')
    with (native/'error.rs').open('a') as f:
        f.write('\n#[derive(serde::Serialize)]\n'+rpc[start:rpc.index('\n}',start)+2]+'\n')
    patch('error.rs', 'psibase::'+name+' {', name+' {')
with (native.parent/'Cargo.toml').open('a') as f:
    f.write('serde={version="1",features=["derive"]}\n')

# Drain completed logs inline at the same barrier where native waits for a worker.
# Keep the node's write log, make(), reference checks and apply unchanged.
delta = 'state_deltas.rs'
s = (native/delta).read_text()
patch(delta, '    thread: Option<std::thread::JoinHandle<()>>,', '''    database: crate::db::SharedDatabase,
    queue: Receiver<Job>,''')
patch(delta, s[s.index('        let thread_directory ='):s.index('        Ok(StateDeltas {')],'''        if directory.is_some() { return Err(Error::msg("in-memory delta storage only")); }
        let stopping = Arc::new(AtomicBool::new(false));
''')
patch(delta,'            thread: Some(thread),','            database: database.attach()?, queue,')
patch(delta,'''        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }''','')
patch(delta,'        let mut made = slot.made.lock().unwrap_or_else(|e| e.into_inner());','''        for job in self.queue.try_iter() {
            let target = job.slot.clone();
            match make(&self.database, job, &self.stopping) {
                Ok(Some((made, bytes, _))) => publish(&target, Ok((made, Some(Arc::new(bytes))))),
                Ok(None) => {},
                Err(e) => publish(&target, Err(e.to_string())),
            }
        }
        let made = slot.made.lock().unwrap_or_else(|e| e.into_inner());''')
patch(delta,'            made = slot.ready.wait(made).unwrap_or_else(|e| e.into_inner());','            return Err(Error::msg("delta log not closed"));')
patch(delta, s[s.index('fn next_of<T>'):s.index('fn publish(slot:')],'''fn next_of<T>(channel: &Receiver<T>, _: &AtomicBool) -> Option<T> {
    channel.try_recv().ok()
}

''')
write('psinodew/build.rs','''fn main(){
    println!("cargo:rustc-link-arg=-zstack-size=16777216");
    println!("cargo:rustc-link-arg=--max-memory=1073741824");
}
''')

patch(delta,'Receiver, RecvTimeoutError, Sender','Receiver, Sender')
patch(delta,'    pub fn bytes(&self, block_id: &Checksum256) -> Result<Option<Vec<u8>>> {','''    pub fn take_bytes(&self, block_id: &Checksum256) -> Result<Arc<Vec<u8>>> {
        self.settle(block_id, true)?;
        self.shared.memory.borrow_mut().remove(block_id).ok_or_else(|| Error::msg("missing sealed delta"))
    }

    pub fn bytes(&self, block_id: &Checksum256) -> Result<Option<Vec<u8>>> {''')
