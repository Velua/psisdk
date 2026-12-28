// Pinned browser tools (TypeScript, PQL, Rollup, SWC, schema codecs) run in
// an embedded isolate. There is no Node compatibility, OS loader, or open URL.
use crate::{files::Tree, hashes, sdk_read};
use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use deno_core::{JsRuntime, ModuleSpecifier, OpState, RuntimeOptions, StaticModuleLoader, op2};
use deno_error::JsErrorBox;
use serde_json::Value;
use sha2::{Digest, Sha256, Sha512};
use std::{
    path::{Path, PathBuf},
    rc::Rc,
};

struct Data {
    ide: PathBuf,
    input: Tree,
    output: Tree,
}

#[op2]
#[buffer]
fn op_get(s: &mut OpState, #[string] name: &str, sdk: bool) -> Result<Vec<u8>, JsErrorBox> {
    let d = s.borrow::<Data>();
    if sdk {
        sdk_read(&d.ide, name).map_err(|e| JsErrorBox::generic(e.to_string()))
    } else {
        d.input
            .get(name)
            .cloned()
            .ok_or_else(|| JsErrorBox::generic(format!("missing input {name}")))
    }
}
#[op2(fast)]
fn op_put(s: &mut OpState, #[string] name: &str, #[buffer] data: &[u8]) {
    s.borrow_mut::<Data>()
        .output
        .insert(name.to_owned(), data.to_vec());
}
#[op2]
#[string]
fn op_keys(s: &mut OpState) -> String {
    serde_json::to_string(&s.borrow::<Data>().input.keys().collect::<Vec<_>>()).unwrap()
}
#[op2]
#[buffer]
fn op_hash(#[string] kind: &str, #[buffer] data: &[u8]) -> Result<Vec<u8>, JsErrorBox> {
    match kind {
        "SHA-256" => Ok(Sha256::digest(data).to_vec()),
        "SHA-512" => Ok(Sha512::digest(data).to_vec()),
        "SHA-1" => Ok(sha1::Sha1::digest(data).to_vec()),
        _ => Err(JsErrorBox::generic("unsupported digest")),
    }
}
#[op2]
#[string]
fn op_url_join(#[string] spec: &str, #[string] base: &str) -> Result<String, JsErrorBox> {
    ModuleSpecifier::parse(base)
        .and_then(|url| url.join(spec))
        .map(|u| u.to_string())
        .map_err(JsErrorBox::from_err)
}
#[op2]
#[buffer]
fn op_unbase(#[string] value: &str) -> Result<Vec<u8>, JsErrorBox> {
    STANDARD
        .decode(value)
        .map_err(|e| JsErrorBox::generic(e.to_string()))
}
#[op2]
#[string]
fn op_base(#[buffer] value: &[u8]) -> String {
    STANDARD.encode(value)
}
#[op2]
#[buffer]
fn op_gunzip(#[buffer] value: &[u8]) -> Result<Vec<u8>, JsErrorBox> {
    use std::io::Read;
    let mut data = Vec::new();
    flate2::read::GzDecoder::new(value)
        .take(256 << 20)
        .read_to_end(&mut data)
        .map_err(JsErrorBox::from_err)?;
    Ok(data)
}
deno_core::extension!(
    psidk_ops,
    ops = [
        op_get,
        op_put,
        op_keys,
        op_url_join,
        op_hash,
        op_unbase,
        op_base,
        op_gunzip
    ]
);
pub struct Vm {
    runtime: JsRuntime,
    executor: tokio::runtime::Runtime,
}
impl Vm {
    pub fn new(ide: &Path) -> Result<Self> {
        Self::for_project(ide, false)
    }
    pub fn for_project(ide: &Path, units: bool) -> Result<Self> {
        let origin = ModuleSpecifier::parse("https://sdk.invalid/")?;
        let mut modules = vec![];
        if units {
            crate::install::ensure_units(ide)?;
            for path in crate::install::units()
                .files
                .keys()
                .filter(|p| p.ends_with(".mjs") || p.ends_with(".js"))
            {
                let key = format!("units/{path}");
                let mut code = String::from_utf8(sdk_read(ide, &key)?)?;
                if path == "network/unit-project.mjs" {
                    code.push_str("\nexport {site};");
                }
                if path == "network/units.mjs" {
                    // Obtain the exact schema helper source from the locked driver.
                    let helper = code
                        .split_once("const source = `")
                        .and_then(|(_, s)| s.split_once("`;"))
                        .context("Unit reflection helper")?
                        .0
                        .to_owned();
                    code.push_str(&format!(
                        "\nexport const reflectionSource={};",
                        serde_json::to_string(&helper)?
                    ));
                }
                modules.push((origin.join(&key)?, code));
            }
        }
        for path in hashes().keys() {
            if !(path.ends_with(".mjs") || path.ends_with(".js"))
                || path.starts_with("test/")
                || path.starts_with("templates/")
                || path.starts_with("examples/")
                || !ide.join(path).is_file()
            {
                continue;
            }
            let mut code = String::from_utf8(sdk_read(ide, path)?)?;
            // Expose pure RC1 validators and profile data to the native scheduler.
            match path.as_str() {
                "store-read.mjs" => {
                    code = code.replace(
                        "signal: controller.signal,",
                        "signal: controller.signal, nativeLimit: max,",
                    )
                }
                "verify.mjs" => code.push_str(
                    "\nexport {recipe,copyTree,opaqueInput,simpleAsset,metadata,sidecars};",
                ),
                // The module digests are part of the binary. Expose the pinned
                // manifest readers and schema codecs without their JS job runner.
                "app-rust.mjs" | "appstore-rust.mjs" => {
                    let (prefix, _) = code
                        .split_once("  const driver = await lockedDriver(")
                        .context("Hosted SDK recipe")?;
                    code = format!("{prefix}  return {{project,graph,units,tools}};\n}}\n");
                    if path == "app-rust.mjs" {
                        let a = code
                            .find("  const services = await driver.batch(")
                            .context("Git schema boundary")?;
                        let b = code
                            .find("function sourceFiles(")
                            .context("Git source boundary")?;
                        code.replace_range(a..b, "}\nexport {reflection,buildServices};\n");
                    } else {
                        code.push_str("export {reflection,liveReflection,reflect};");
                    }
                }
                "self-host.mjs" => {
                    code = code
                        .replace(
                            "buildHosted(source, manifest, log = () => {})",
                            "buildHosted(source, manifest, log, generated)",
                        )
                        .replace("await buildAppStoreRust(source, log, account)", "generated")
                        .replace("await buildAppRust(app, source, log, account)", "generated");
                    anyhow::ensure!(
                        code.matches("artifacts = generated;").count() == 2,
                        "Unexpected hosted recipe"
                    );
                }
                "cargo.mjs" => code.push_str("\nexport {profile};"),
                _ => (),
            }
            modules.push((origin.join(path)?, code));
        }
        // These adapters are part of this executable. Never import command
        // implementations or host capabilities from a project checkout.
        for (name, code) in [
            ("native-units.mjs", include_str!("units.mjs")),
            ("native-agent.mjs", include_str!("agent/tool.mjs")),
            ("network-native.mjs", include_str!("network/codec.mjs")),
            ("ai-audit.mjs", include_str!("project/ai-audit.mjs")),
            (
                "audit-project.mjs",
                include_str!("project/audit-project.mjs"),
            ),
            ("audit-cli.mjs", include_str!("project/audit-cli.mjs")),
            ("native-deps.mjs", include_str!("project/deps.mjs")),
        ] {
            modules.push((origin.join(name)?, code.to_owned()));
        }
        let executor = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let entered = executor.enter();
        let mut runtime = JsRuntime::new(RuntimeOptions {
            module_loader: Some(Rc::new(StaticModuleLoader::new(modules))),
            extensions: vec![psidk_ops::init()],
            ..Default::default()
        });
        runtime.op_state().borrow_mut().put(Data {
            ide: ide.into(),
            input: Tree::new(),
            output: Tree::new(),
        });
        runtime
            .execute_script("host", include_str!("globals.js"))
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;

        executor.block_on(async {
            let id = runtime
                .load_main_es_module_from_code(
                    &origin.join("native.mjs")?,
                    include_str!("tools.mjs"),
                )
                .await?;
            let eval = runtime.mod_evaluate(id);
            runtime.run_event_loop(Default::default()).await?;
            eval.await?;
            Ok::<_, anyhow::Error>(())
        })?;
        drop(entered);
        Ok(Self { runtime, executor })
    }
    // Source text is always passed as opaque bytes and never as executable code.
    pub fn call(&mut self, op: &str, args: Value, tree: Tree) -> Result<(Value, Tree)> {
        let _entered = self.executor.enter();
        let state = self.runtime.op_state();
        let mut input = tree;
        // Only the WASI test chain needs entropy. Keep release builders pure.
        if op == "chainTest" {
            use std::io::Read;
            let mut random = vec![0; 65536];
            std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
            input.insert("entropy".into(), random);
        }
        state.borrow_mut().borrow_mut::<Data>().input = input;
        let script = format!(
            "callTool({}, {})",
            serde_json::to_string(op)?,
            serde_json::to_string(&args)?
        );
        let p = self
            .runtime
            .execute_script("stage", script)
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;
        let f = self.runtime.resolve(p);
        self.executor
            .block_on(self.runtime.with_event_loop_promise(f, Default::default()))
            .with_context(|| format!("SDK {op}"))?;
        let mut s = state.borrow_mut();
        let data = s.borrow_mut::<Data>();
        data.input.clear();
        let mut out = std::mem::take(&mut data.output);
        let report = out.remove("").context("missing result")?;
        Ok((serde_json::from_slice(&report)?, out))
    }
}
