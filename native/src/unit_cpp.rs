//! Prepared C++ server roles in otherwise Rust units projects.
//! The trusted planner supplies sources and roles, never compiler arguments.
use super::Builder;
use crate::{
    cpp,
    files::{Tree, fingerprint},
    sdk_read,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Job {
    role: String,
    source: String,
}

pub(super) fn build(
    builder: &Builder<'_>,
    plan: &Value,
    project: &Tree,
    debug: bool,
) -> Result<Tree> {
    let ide = builder.ide;
    if plan["cpp"].is_null() {
        return Ok(Tree::new());
    }
    let units: Vec<Job> = serde_json::from_value(plan["cpp"].clone())?;
    ensure!(units.len() == 2, "Expected a C++ service and query pair");
    ensure!(
        sdk_read(ide, "units/sdk/cargo/psidk.json")? == sdk_read(ide, "sdk/cargo/psidk.json")?,
        "C++ target requires the full SDK. Install with --sdk all"
    );
    let mut inputs = Tree::new();
    for (path, bytes) in project {
        if let Some(name) = path.strip_prefix("__psidk_cpp__/services/") {
            ensure!(
                !name.is_empty() && !name.contains('/'),
                "Invalid C++ unit input {path}"
            );
            inputs.insert(format!("work/services/{name}"), bytes.clone());
        } else if let Some(path) = path.strip_prefix("__psidk_cpp__/inputs/") {
            let (_, name) = path.split_once('/').context("Invalid C++ input mount")?;
            ensure!(
                name.starts_with("include/") && name.ends_with(".hpp"),
                "Invalid C++ unit declaration {path}"
            );
            inputs.insert(format!("work/inputs/{path}"), bytes.clone());
        }
    }
    ensure!(units[0].role != units[1].role, "Duplicate C++ unit role");
    let hash = fingerprint(&inputs);
    let jobs = builder.parallel(&units, |job| {
        ensure!(
            matches!(job.role.as_str(), "service" | "query"),
            "Invalid C++ unit role"
        );
        let key = format!("cpp/{}", job.role);
        let code = builder.cached(
            &job.source,
            json!(["unit-cpp-v2", hash, job.source, debug]),
            || {
                eprintln!("Clang  {} · C++23", job.source);
                cpp::unit_service(&builder.host, ide, &inputs, &job.source, debug).with_context(
                    || {
                        format!(
                            "Compiling {} with the prepared C++ SDK. Install with --sdk all.",
                            job.source
                        )
                    },
                )
            },
        )?;
        Ok((key, code))
    })?;
    Ok(jobs.into_iter().collect())
}
