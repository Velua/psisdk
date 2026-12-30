//! Build an ordered units-v1 project. The pinned PsiDE driver validates the
//! graph and owns web bundling and schema generation. Only Wasmtime runs
//! compilers, with the same job, cache and resource policies as other builds.
use super::*;
impl Builder<'_> {
    pub(super) fn units(
        &self,
        vm: &mut Vm,
        meta: &Value,
        mode: &crate::profile::Profile,
    ) -> Result<Tree> {
        let (plan, project) = vm.call("unitPlan", Value::Null, Tree::new())?;
        let mut list: Vec<Unit> = serde_json::from_value(plan["units"].clone())?;
        for u in &mut list {
            u.package = json!({"description":u.name});
        }
        let spec = Graph {
            modules: vec![],
            externs: vec![],
            generator: String::new(),
            hack: String::new(),
            units: list.iter().map(|u| (u.name.clone(), u.clone())).collect(),
            pkg: plan["pkg"].clone(),
        };
        let root = scratch()?;
        let dir = root.path();
        mount_bootstrap(self.ide, dir, "units/")?;
        let read = |p: &str| sdk_read(self.ide, &format!("units/sdk/cargo/{p}"));
        let graph: Value = serde_json::from_slice(&read("manifest.json")?)?;
        ensure!(
            graph["compilerSha256"] == crate::install::units().files["sdk/rust/rustc.wasm"],
            "Wrong rustc for units libraries"
        );
        let test_kit = plan["units"]
            .as_array()
            .context("Expected units")?
            .iter()
            .find(|u| u["kit"].is_string());
        for entry in graph["files"].as_array().context("Missing units inputs")? {
            let sha = entry["sha256"].as_str().context("Dependency digest")?;
            let path = entry["path"]
                .as_str()
                .context("Dependency path")?
                .trim_start_matches('/');
            let key = format!("files/{sha}");
            ensure!(
                crate::install::units()
                    .files
                    .get(&format!("sdk/cargo/{key}"))
                    .map(String::as_str)
                    == Some(sha),
                "Inconsistent dependency inventory"
            );
            write(dir, path, &read(&key)?)?;
        }
        self.mount_platform(dir)?;
        let base = dir.join("work/application");
        for (p, b) in &project {
            // Match the editor. The prepared C++ translation units belong
            // only to Clang's private work tree and are invisible to rustc.
            if let Some(kit) = test_kit {
                if let Some(file) = p.strip_prefix(kit["kit"].as_str().context("Test kit mount")?) {
                    let folder = kit["root"].as_str().context("Test kit crate")?;
                    write(&base, &format!("{folder}/kit/{file}"), b)?;
                    continue;
                }
            }
            if !p.starts_with("__psidk_cpp__/") {
                write(&base, p, b)?;
            }
        }
        let ws = Workspace {
            spec,
            root,
            project: "/work/application".into(),
            key: format!("units/{}/{}", meta["sdk"], fingerprint(&project)),
            b: self,
            recipe: Some(mode),
        };
        let mut libs = Tree::new();
        let mut products = Tree::new();
        let mut pending: Vec<_> = list.iter().collect();
        while !pending.is_empty() {
            let (ready, rest): (Vec<_>, Vec<_>) = pending
                .into_iter()
                .partition(|u| dependencies(u).all(|k| libs.contains_key(k)));
            ensure!(!ready.is_empty(), "Unresolved units dependency");
            for (name, role, bytes) in self.parallel(&ready, |u| {
                let ty = match u.role.as_str() {
                    "plugin" | "cli" | "worker" => "cdylib",
                    _ => "rlib",
                };
                Ok((u.name.clone(), ty, ws.compile(u, ty, None, &libs)?))
            })? {
                if role == "rlib" {
                    libs.insert(name, bytes);
                } else {
                    products.insert(format!("module/{name}"), bytes);
                }
            }
            pending = rest;
        }
        if let Some(kit) = test_kit {
            let name = kit["name"].as_str().context("Test kit crate")?;
            let mut unit = ws.spec.units.get(name).context("Test kit unit")?.clone();
            unit.cfg = vec![r#"feature="live""#.into()];
            for name in ["test-chain", "debug-service"] {
                if name == "debug-service" {
                    unit.cfg.push(r#"feature="debug-hooks""#.into());
                }
                products.insert(
                    format!("kit/{name}"),
                    ws.compile(&unit, "cdylib", None, &libs)?,
                );
            }
        }
        let reflection = plan["reflectionSource"]
            .as_str()
            .context("Schema helper")?
            .as_bytes();
        let wrapper = read("service.rs")?;
        let mut helpers = Vec::new();
        for u in list.iter().filter(|u| {
            matches!(u.role.as_str(), "service" | "query" | "validate")
                || u.role.starts_with("index.")
        }) {
            let local = format!("@{}", u.name);
            let reflect = format!("reflect_{}", u.role.replace('.', "_"));
            let psio = u.externs.get("psio").context("Service needs psio")?;
            helpers.push((
                reflect.clone(),
                unit(
                    &reflect,
                    Deps::from([
                        ("application".into(), local.clone()),
                        ("psio".into(), psio.clone()),
                    ]),
                ),
                reflection,
            ));
            helpers.push((
                u.name.clone(),
                unit(
                    &format!("wrap_{}", u.name.replace('-', "_")),
                    Deps::from([("service".into(), local)]),
                ),
                wrapper.as_slice(),
            ));
        }
        let mut to_link = Tree::new();
        for (name, schema, bytes) in self.parallel(&helpers, |(name, u, source)| {
            Ok((
                name.clone(),
                u.externs.contains_key("application"),
                ws.compile(u, "cdylib", Some(source), &libs)?,
            ))
        })? {
            if schema {
                products.insert(format!("schema/{name}"), bytes);
            } else {
                to_link.insert(name, bytes);
            }
        }
        let (_, linked) = vm.call("unitLink", json!({"debug":mode.debug}), to_link)?;
        let linked: Vec<_> = linked.into_iter().collect();
        products.extend(self.parallel(&linked, |(name, code)| {
            if mode.debug {
                return Ok((format!("linked/{name}"), code.clone()));
            }
            let out = self.optimize_with(name, code, "units/sdk/cargo/wasm-opt.wasm", None)?;
            Ok((format!("optimized/{name}"), out))
        })?);
        let mut recipe = json!({"name":if mode.debug{"debug"}else{"release"}});
        if mode.debug {
            recipe["optLevel"] = "0".into();
        }
        products.extend(super::unit_cpp::build(self, &plan, &project, mode.debug)?);
        Ok(vm.call("unitFinish", recipe, products)?.1)
    }
}
