//! The caller supplies regular files only. A directory exists when it has
//! a descendant file, matching the folders visible in a source archive.

use super::*;

pub(super) struct Files<'a> {
    names: BTreeSet<&'a str>,
}

impl<'a> Files<'a> {
    pub(super) fn new(names: impl IntoIterator<Item = &'a str>) -> Result<Self, Fault> {
        let names = names.into_iter().collect::<BTreeSet<_>>();
        for name in &names {
            if name.contains(['\\', '\0'])
                || name.split('/').any(|part| matches!(part, "" | "." | ".."))
            {
                return fault(
                    None,
                    format!("expected a project-relative file name, got `{name}`"),
                );
            }
        }
        Ok(Self { names })
    }

    pub(super) fn is_dir(&self, path: &str) -> bool {
        if path == "." {
            return true;
        }
        let prefix = format!("{path}/");
        self.names
            .range(prefix.as_str()..)
            .next()
            .is_some_and(|s| s.starts_with(&prefix))
    }

    pub(super) fn is_file(&self, path: &str) -> bool {
        self.names.contains(path.strip_prefix("./").unwrap_or(path))
    }

    pub(super) fn exists(&self, path: &str) -> bool {
        self.is_file(path) || self.is_dir(path)
    }

    pub(super) fn cpp_files(&self, path: &str) -> Vec<String> {
        let prefix = if path == "." {
            String::new()
        } else {
            format!("{path}/")
        };
        self.names
            .range(prefix.as_str()..)
            .take_while(|name| name.starts_with(&prefix))
            .filter(|name| {
                name.ends_with(".cpp")
                    && !name[prefix.len()..]
                        .split('/')
                        .any(|part| part.starts_with('.'))
            })
            .map(|name| name.to_string())
            .collect()
    }
}
