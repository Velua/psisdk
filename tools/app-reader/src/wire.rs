//! Synchronous, import-free Wasm bridge used only by reader.mjs. All
//! lengths and counts are little-endian u32, strings UTF-8, tags one byte.
//! The pointer returned by input/output is valid until the next call.
//! No pointer from the host is dereferenced.

use super::*;
use std::cell::RefCell;

thread_local! {
    static BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn input(n: usize) -> *mut u8 {
    BUF.with_borrow_mut(|buf| {
        buf.resize(n, 0);
        buf.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    BUF.with_borrow(|buf| buf.as_ptr())
}

#[no_mangle]
pub extern "C" fn plan() -> usize {
    BUF.with_borrow_mut(|buf| {
        let result = decode(buf).unwrap_or_else(|| fault(None, "malformed reader input"));
        buf.clear();
        let mut writer = Writer(buf);
        match result {
            Err(fault) => {
                writer.tag(false);
                writer.number(fault.line.unwrap_or(0));
                writer.text(&fault.to_string());
            }
            Ok(app) => {
                writer.tag(true);
                writer.app(&app);
            }
        }
        buf.len()
    })
}

fn decode(mut buf: &[u8]) -> Option<Result<App, Fault>> {
    fn take<'a>(buf: &mut &'a [u8]) -> Option<&'a [u8]> {
        let size = u32::from_le_bytes(buf.get(..4)?.try_into().ok()?) as usize;
        let (bytes, rest) = buf[4..].split_at_checked(size)?;
        *buf = rest;
        Some(bytes)
    }
    let description = take(&mut buf)?;
    let mut names = vec![];
    while !buf.is_empty() {
        names.push(std::str::from_utf8(take(&mut buf)?).ok()?);
    }
    Some(read(description, names))
}

struct Writer<'a>(&'a mut Vec<u8>);

impl Writer<'_> {
    fn tag(&mut self, value: bool) {
        self.0.push(value as u8);
    }
    fn number(&mut self, n: usize) {
        self.0.extend_from_slice(&(n as u32).to_le_bytes());
    }
    fn text(&mut self, value: &str) {
        self.number(value.len());
        self.0.extend_from_slice(value.as_bytes());
    }
    fn option(&mut self, value: &Option<String>) {
        self.tag(value.is_some());
        if let Some(value) = value {
            self.text(value);
        }
    }
    fn list(&mut self, values: &[String]) {
        self.number(values.len());
        for item in values {
            self.text(item);
        }
    }
    fn app(&mut self, app: &App) {
        self.option(&app.account);
        self.option(&app.name);
        self.number(app.units.len());
        for unit in &app.units {
            self.text(&unit.role.table());
            self.text(&unit.source);
            match &unit.language {
                Language::Rust => self.tag(false),
                Language::Cpp { sources } => {
                    self.tag(true);
                    self.list(sources);
                }
            }
            self.list(&unit.uses);
            self.number(unit.stack_size.unwrap_or(0) as usize);
            self.option(&unit.own_headers);
            self.text(&app.file(unit.role));
        }
        self.tag(app.pages.is_some());
        if let Some(p) = &app.pages {
            self.option(&p.source);
            self.option(&p.entry);
            self.tag(p.single_page);
            self.text(&p.policy);
        }
        self.number(app.libraries.len());
        for lib in &app.libraries {
            self.text(&lib.name);
            self.number(lib.used_by.len());
            for role in &lib.used_by {
                self.text(&role.table());
            }
            match &lib.origin {
                Origin::Project { folder } => {
                    self.tag(false);
                    self.text(folder);
                }
                Origin::Outside {
                    handle,
                    locations,
                    include,
                    include_as,
                    sources,
                    defines,
                } => {
                    self.tag(true);
                    self.text(handle);
                    self.list(locations);
                    self.text(include);
                    self.option(include_as);
                    self.tag(sources.is_some());
                    if let Some(items) = sources {
                        self.list(items);
                    }
                    self.list(defines);
                }
            }
        }
        self.list(&app.carried);
        self.number(app.dependencies.len());
        for dep in &app.dependencies {
            self.text(&dep.account);
            self.text(&dep.reason);
            self.tag(dep.by_build);
        }
        self.text(&manifest(app));
    }
}

// Cargo metadata is a second input to compilation, never interpreted as
// an application description. Preserve nested/inline tables and arrays,
// including target-specific dependencies, for the kit to check by name.
#[no_mangle]
pub extern "C" fn cargo() -> usize {
    BUF.with_borrow_mut(|buf| {
        let mut result = Vec::new();
        let mut writer = Writer(&mut result);
        writer.tag(true);
        if let Err((line, text)) = writer.cargo_table_input(buf) {
            writer.0.clear();
            writer.tag(false);
            writer.number(line);
            writer.text(&format!("Cargo.toml line {line}: {text}"));
        }
        std::mem::swap(buf, &mut result);
        buf.len()
    })
}

type DataError = (usize, String);

impl Writer<'_> {
    fn cargo_table_input(&mut self, buf: &[u8]) -> Result<(), DataError> {
        if buf.len() < 4 || buf[..4] != ((buf.len() - 4) as u32).to_le_bytes() {
            return Err((1, "malformed reader input".into()));
        }
        let data = &buf[4..];
        let line = |at: usize| 1 + data[..at].iter().filter(|&&b| b == b'\n').count();
        let text = std::str::from_utf8(data)
            .map_err(|e| (line(e.valid_up_to()), "expected UTF-8".to_string()))?;
        let doc = ImDocument::parse(text).map_err(|e| {
            (
                line(e.span().map_or(0, |s| s.start)),
                e.message().to_string(),
            )
        })?;
        self.cargo_table(doc.as_table()).map_err(|item| {
            (
                line(item.span().map_or(0, |s| s.start)),
                "unsupported Cargo metadata value".into(),
            )
        })
    }

    fn cargo_table<'a>(&mut self, table: &'a dyn TableLike) -> Result<(), &'a toml_edit::Value> {
        self.0.push(0);
        self.number(table.len());
        for (key, item) in table.iter() {
            self.text(key);
            match item {
                Item::Table(table) => self.cargo_table(table)?,
                Item::ArrayOfTables(items) => {
                    self.0.push(1);
                    self.number(items.len());
                    for item in items {
                        self.cargo_table(item)?;
                    }
                }
                Item::Value(value) => self.cargo_value(value)?,
                Item::None => unreachable!("parsed items have a value"),
            }
        }
        Ok(())
    }

    fn cargo_value<'a>(&mut self, value: &'a toml_edit::Value) -> Result<(), &'a toml_edit::Value> {
        use toml_edit::Value;
        match value {
            Value::InlineTable(table) => self.cargo_table(table)?,
            Value::Array(items) => {
                self.0.push(1);
                self.number(items.len());
                for item in items {
                    self.cargo_value(item)?;
                }
            }
            Value::String(s) => {
                self.0.push(2);
                self.text(s.value());
            }
            Value::Boolean(b) => {
                self.0.push(3);
                self.tag(*b.value());
            }
            Value::Integer(n) if n.value().unsigned_abs() < 1 << 53 => {
                self.0.push(4);
                self.0.extend_from_slice(&(*n.value() as f64).to_le_bytes());
            }
            Value::Float(n) if n.value().is_finite() => {
                self.0.push(4);
                self.0.extend_from_slice(&n.value().to_le_bytes());
            }
            _ => return Err(value),
        }
        Ok(())
    }
}
