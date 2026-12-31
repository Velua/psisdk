//! Explicit anonymous transport for locked public repository exports.
//! This command has no agent, login, redirect, proxy or credential plumbing.
use crate::{files::Tree, vm::Vm};
use anyhow::{Context, Result, ensure};
use reqwest::{blocking::Client, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{io::Read, path::Path, thread, time::Duration};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    owner: String,
    repo: String,
    revision: String,
    path: Option<String>,
    limit: usize,
}

impl Request {
    fn url(&self) -> Result<String> {
        let clean = |v: &str, allowed: &[u8]| {
            !v.is_empty()
                && !v.starts_with('.')
                && !v.contains("..")
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || allowed.contains(&b))
        };
        ensure!(
            clean(&self.owner, b"-")
                && self.owner.len() <= 39
                && !self.owner.starts_with('-')
                && !self.owner.ends_with('-')
                && !self.owner.contains("--")
                && clean(&self.repo, b"-_.")
                && self.repo.len() <= 100
                && !self.repo.starts_with('-')
                && !self.repo.ends_with('.')
                && self.revision.len() == 40
                && self
                    .revision
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
            "Invalid public GitHub repository or revision"
        );
        let repo = format!("{}/{}", self.owner, self.repo);
        let rev = &self.revision;
        if let Some(path) = &self.path {
            let mut parts = path.split('/');
            let folder = match (parts.next(), parts.next()) {
                (Some("deps" | "inputs" | "libraries"), Some(id)) => {
                    clean(id, b"-_+") && id.len() <= 63
                }
                (Some("ui"), Some("vendor" | "common" | "psio" | "shared"))
                | (Some("tests"), Some("vendor" | "psio"))
                | (Some("rust"), Some("vectors")) => true,
                _ => false,
            };
            ensure!(
                path.len() <= 512
                    && self.limit <= 64 << 20
                    && folder
                    && parts.clone().next().is_some()
                    && parts.all(|s| clean(s, b"-_+.,@")),
                "Invalid public GitHub export path"
            );
            Ok(format!(
                "https://raw.githubusercontent.com/{repo}/{rev}/{path}"
            ))
        } else {
            ensure!(self.limit <= 8 << 20, "Oversized GitHub metadata request");
            Ok(format!(
                "https://api.github.com/repos/{repo}/git/trees/{rev}?recursive=1"
            ))
        }
    }

    fn read(&self, client: &Client) -> Result<Vec<u8>> {
        let response = client.get(self.url()?).send()?;
        ensure!(
            response.status().as_u16() == 200,
            "GitHub refused an anonymous read ({}). Check visibility and anonymous rate limits.",
            response.status()
        );
        ensure!(
            response
                .content_length()
                .is_none_or(|size| size <= self.limit as u64),
            "Oversized GitHub response"
        );
        let mut data = Vec::new();
        response
            .take(self.limit as u64 + 1)
            .read_to_end(&mut data)?;
        ensure!(data.len() <= self.limit, "Oversized GitHub response");
        Ok(data)
    }
}

pub(super) fn fetch(ide: &Path, mut options: Value, mut input: Tree) -> Result<(Value, Tree)> {
    let mut vm = Vm::new(ide)?;
    let client = Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(Policy::none())
        .user_agent("psidk-public-exports")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()?;
    let mut remaining = 96usize << 20;
    let mut count = 0usize;
    options["github"] = json!(true);
    loop {
        let (mut result, output) = vm.call("deps", options, input)?;
        if result.get("githubRequests").is_none() {
            return Ok((result, output));
        }
        let requests: Vec<Request> = serde_json::from_value(result["githubRequests"].take())?;
        count += requests.len();
        ensure!(
            output.is_empty() && (1..=6).contains(&requests.len()) && count <= 2048,
            "Invalid GitHub request batch"
        );
        let mut budget = remaining;
        for item in &requests {
            item.url()?;
            budget = budget
                .checked_sub(item.limit)
                .context("GitHub transfer limit exceeded")?;
        }
        input = thread::scope(|scope| {
            let workers = requests
                .iter()
                .map(|request| scope.spawn(|| request.read(&client)))
                .collect::<Vec<_>>();
            workers
                .into_iter()
                .enumerate()
                .map(|(index, worker)| {
                    let data = worker
                        .join()
                        .map_err(|_| anyhow::anyhow!("GitHub read failed"))??;
                    remaining -= data.len();
                    Ok((index.to_string(), data))
                })
                .collect::<Result<Tree>>()
        })?;
        options = json!({"github":true,"resume":true});
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn github_transport_has_no_arbitrary_url() {
        let mut req = Request {
            owner: "publisher".into(),
            repo: "example".into(),
            revision: "a".repeat(40),
            path: None,
            limit: 128,
        };
        assert!(
            req.url()
                .unwrap()
                .starts_with("https://api.github.com/repos/publisher/example/git/trees/")
        );
        req.path = Some("deps/producer/contract.json".into());
        assert!(
            req.url()
                .unwrap()
                .starts_with("https://raw.githubusercontent.com/publisher/example/")
        );
        for path in [
            "ui/vendor/react.js",
            "tests/psio/name.ts",
            "rust/vectors/data.bin",
        ] {
            req.path = Some(path.into());
            assert!(req.url().is_ok());
        }
        for path in [
            "ui/src/app.ts",
            "tests/fixtures/chain.json",
            "rust/auth/src/lib.rs",
            "deps/producer/../token",
            "deps/producer/a?b",
            "deps/producer/%2f",
            ".git/config",
            "inputs/a//b",
            "libraries/a/",
        ] {
            req.path = Some(path.into());
            assert!(req.url().is_err());
        }
        req.path = None;
        req.owner = "name@example.org".into();
        assert!(req.url().is_err());
    }
}
