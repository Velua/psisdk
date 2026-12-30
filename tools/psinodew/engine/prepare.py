"""Assemble the browser engine from this adapter and pinned psizam sources."""
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
pin, stage = map(Path, sys.argv[1:3])
src = pin / "rust/node/psizam/src/engine"
dest = stage / "psizam/src/engine"
dest.mkdir(parents=True, exist_ok=True)

def read(name):
    return (src / (name + ".rs")).read_text()

def write(name, data):
    (dest / (name + ".rs")).write_text(data)

def section(name, start, end):
    s = read(name)
    first = s.index(start)
    last = s.index(end, first)
    return s[first:last].rstrip() + "\n"

def strip_comments(code):
    return "\n".join(l for l in code.splitlines() if not l.lstrip().startswith("//")) + "\n"

manifest = stage / "psizam/Cargo.toml"
deps = '''
wasmi = { version = "=2.0.5", default-features = false, features = ["stable","simd","std","portable-dispatch","validate","deterministic","prefer-btree-collections"] }
wasmparser = { version = "=0.263.0", default-features = false, features = ["std","validate","features","simd","prefer-btree-collections"] }
guest-parser = { package = "wasmparser", version = "=0.228.0", default-features = false, features = ["std","simd","features","validate","prefer-btree-collections"] }
wasm-encoder = { version = "=0.228.0", default-features = false }
'''
toml = manifest.read_text()
if "wasmi =" not in toml:
    assert "[dependencies]" in toml
    manifest.write_text(toml.replace("[dependencies]", "[dependencies]" + deps, 1))

write("stack_meter", read("stack_meter"))
write("host", read("host").replace("use wasmtime::ValRaw;", "use super::runtime::ValRaw;"))
err = read("error").split("pub(crate) fn message(")[0]
err = err[:err.index("    pub(crate) fn of(trap:")] + err[err.index("    pub fn name("):]
write("error", strip_comments(err))
config = section("config", "pub const MAX_STACK_BYTES_CEILING", "pub struct EngineOptions").split("#[derive")[0]
config += section("config", "pub mod claim_draws", "pub fn every_operator_cost")
write("config", strip_comments(config))
cache = section("cache", "#[derive(Debug, Clone, PartialEq, Eq, Hash)]\npub struct CodeKey", "struct Entry {")
cache = cache.replace("Compile(CompileError)", "Compile(String)")
entry = section("runtime", "#[derive(Debug, Clone, Copy, PartialEq, Eq)]\n#[repr(u32)]", "type Entries")
entry += section("runtime", "#[derive(Debug, Clone, Copy, PartialEq, Eq)]\npub struct InstanceLimits", "pub struct Frame").split("#[derive(Debug, Clone, PartialEq, Eq)]")[0]
entry += section("runtime", "#[derive(Debug, Clone, Copy, PartialEq, Eq)]\npub struct Span", "pub struct HostContext")
grows = section("runtime", "#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]\npub struct Grows", "#[derive(Debug)]\nstruct GrowOverGas")
grows += section("runtime", "struct Limits {", "pub struct StoreData<T>")
grows = (grows.replace("wasmtime::ResourceLimiter", "wasmi::ResourceLimiter")
         .replace("wasmtime::Result<bool>", "Result<bool, LimiterError>")
         .replace("wasmtime::Result<()>", "Result<(), LimiterError>")
         .replace("wasmtime::Error::new(GrowOverGas)", "LimiterError::ResourceLimiterDeniedAllocation")
         .replace("memory_grow_failed(&mut self, error: wasmtime::Error", "memory_grow_failed(&mut self, error: &wasmi::errors::MemoryError")
         .replace("table_grow_failed(&mut self, error: wasmtime::Error", "table_grow_failed(&mut self, error: &wasmi::errors::TableError"))
write("pinned", strip_comments(cache + entry + grows))
weights = section("config", "pub fn every_operator_cost()", "impl EngineOptions")
cases = []
for weight, ops in re.findall(r'weigh!\((\w+);([^)]*)\)', weights):
    cases.append(" | ".join(f"Operator::{op} {{ .. }}" for op in ops.split()) + f" => claim_weights::{weight},")
if len(cases) != 17:
    raise ValueError("unexpected claim cost table")
write("weights", """fn claim_cost(op: &Operator<'_>) -> u8 {
    match op {
        Operator::End | Operator::Else => 0,
        """ + "\n        ".join(cases) + """
        _ => 1,
    }
}
""")
for name in ["mod", "runtime", "meter"]:
    write(name, (HERE / (name + ".rs")).read_text())
