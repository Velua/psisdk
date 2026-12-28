//! Platform apps have a separate locked dependency profile. The SDK parsers
//! validate the manifests and reflect schemas; this driver schedules all rustc,
//! linking and Binaryen commands under the same budgets as regular projects.
use super::*;
impl Builder<'_> {
    pub(super) fn hosted(&self, vm: &mut Vm, meta: &Value) -> Result<()> {
        let id = meta["selfApp"].as_str().context("Missing app profile")?;
        let name = match id {
            "git" => "Git",
            "github" => "Github",
            "appstore" => "AppStore",
            "pside" => "PsiDE",
            _ => anyhow::bail!("Unknown platform profile"),
        };
        let (plan, project) = vm.call("hostedPlan", Value::Null, Tree::new())?;
        let units: BTreeMap<String, Unit> = serde_json::from_value(plan["units"].clone())?;
        let spec = Graph {
            modules: vec![],
            externs: vec![],
            generator: String::new(),
            units,
            pkg: plan["pkg"].clone(),
            hack: String::new(),
        };
        let root = scratch()?;
        let dir = root.path();
        bootstrap(self.ide, dir)?;
        let base = dir.join("work").join(name);
        for entry in plan["files"].as_array().context("Hosted compiler inputs")? {
            let digest = entry["sha256"].as_str().context("Dependency hash")?;
            let p = entry["path"]
                .as_str()
                .context("Dependency input")?
                .trim_start_matches('/');
            let data = sdk_read(self.ide, &format!("sdk/cargo/files/{digest}"))?;
            write(dir, p, &data)?;
            if id == "pside" && p.starts_with("work/kit/") {
                write(&base, &format!("test-chain/{}", &p[5..]), &data)?;
            }
        }
        if id == "appstore" {
            let profile: Value =
                serde_json::from_slice(&sdk_read(self.ide, "sdk/store-rust/manifest.json")?)?;
            for file in profile["files"].as_array().context("App Store support")? {
                let path = file["path"]
                    .as_str()
                    .context("Support file")?
                    .trim_start_matches('/');
                let digest = file["sha256"].as_str().context("Support digest")?;
                write(
                    dir,
                    path,
                    &sdk_read(self.ide, &format!("sdk/store-rust/{digest}"))?,
                )?;
            }
        }
        for (p, b) in &project {
            write(&base, p, b)?;
        }
        let mut ws = Workspace {
            spec,
            root,
            key: format!("{id}/{}", fingerprint(&project)),
            project: format!("/work/{name}"),
            b: self,
            recipe: None,
        };
        let mut libs = Tree::new();
        let mut pending = ws
            .spec
            .units
            .values()
            .filter(|u| {
                id == "appstore"
                    || u.name == "pside-test-chain"
                    || !u.types.iter().any(|s| s == "cdylib")
            })
            .collect::<Vec<_>>();
        while !pending.is_empty() {
            let (ready, rest): (Vec<_>, Vec<_>) = pending
                .into_iter()
                .partition(|u| dependencies(u).all(|k| libs.contains_key(k)));
            ensure!(!ready.is_empty(), "Unresolved hosted dependencies");
            libs.extend(self.parallel(&ready, |u| {
                Ok((u.name.clone(), ws.compile(u, "rlib", None, &libs)?))
            })?);
            pending = rest;
        }
        let mut modules = Tree::new();
        if matches!(id, "git" | "appstore") {
            let mut reflect = Tree::new();
            for (helper, code) in plan["helpers"]
                .as_object()
                .context("Missing compiler helpers")?
            {
                let mut deps = if helper == "appstore_live" {
                    Deps::from([(
                        "appstore_client_plugin".into(),
                        "@appstore-client-plugin".into(),
                    )])
                } else {
                    Deps::from([
                        (id.to_string(), format!("@{id}")),
                        (format!("r_{id}"), format!("@r-{id}")),
                    ])
                };
                deps.insert("psio".into(), ws.spec.units[id].externs["psio"].clone());
                reflect.insert(
                    helper.clone(),
                    ws.compile(
                        &unit(helper, deps),
                        "cdylib",
                        Some(code.as_str().context("Missing helper source")?.as_bytes()),
                        &libs,
                    )?,
                );
            }
            modules = vm.call("hostedSchemas", Value::Null, reflect)?.1;
            if id == "appstore" {
                write(
                    &base,
                    "client-plugin/api/schema.bin",
                    modules
                        .get("schema/live.bin")
                        .context("Missing live schema")?,
                )?;
                ws.key.push_str(&fingerprint(&modules));
                let api = &ws.spec.units["appstore-client-api"];
                libs.insert(api.name.clone(), ws.compile(api, "rlib", None, &libs)?);
            }
        }
        let plugin = format!("{id}-client-plugin");
        let query = format!("r-{id}");
        let mut jobs = vec![("client/client-plugin.wasm", plugin.as_str())];
        if matches!(id, "appstore" | "git") {
            jobs.extend([
                ("server/service.wasm", id),
                ("server/query.wasm", query.as_str()),
            ]);
        }
        if id == "pside" {
            jobs.extend([
                ("cli/cli.wasm", "pside-cli-view"),
                ("site/sdk/test-chain.wasm", "pside-test-chain"),
                ("site/sdk/debug-service.wasm", "pside-test-chain"),
            ]);
        }
        let raw = self.parallel(&jobs, |(path, name)| {
            let data = if path.starts_with("server/") {
                let helper = unit(
                    &format!("wrap_{}", name.replace('-', "_")),
                    Deps::from([("service".into(), format!("@{name}"))]),
                );
                ws.compile(
                    &helper,
                    "cdylib",
                    Some(&sdk_read(self.ide, "sdk/cargo/service.rs")?),
                    &libs,
                )?
            } else {
                let mut u = ws.spec.units[*name].clone();
                if path.starts_with("site/") {
                    u.cfg = vec![r#"feature="live""#.into()];
                    if path.ends_with("debug-service.wasm") {
                        u.cfg.push(r#"feature="debug-hooks""#.into());
                    }
                }
                ws.compile(&u, "cdylib", None, &libs)?
            };
            Ok(((*path).to_owned(), data))
        })?;
        let (_, linked) = vm.call("hostedLink", Value::Null, raw.into_iter().collect())?;
        for (path, data) in linked {
            let data = if path.starts_with("server/") || id == "appstore" {
                self.optimize(&path, &data)?
            } else {
                data
            };
            modules.insert(path, data);
        }
        vm.call("hosted", Value::Null, modules)?;
        Ok(())
    }
}
