//! What the node's plan for a reply that names rows (`native_rows.rs`,
//! taken unchanged from the pinned node by prepare.py) reads of a request
//! and writes on a response. The node's own types hold sockets, files and
//! usage handles that this build has none of, so only these fields are here.

pub struct Field {
    pub name: String,
    pub value: Vec<u8>,
}

#[derive(Default)]
pub struct Fields(pub Vec<Field>);

impl Fields {
    pub fn get(&self, name: &str) -> Option<&[u8]> {
        self.0
            .iter()
            .find(|f| f.name.eq_ignore_ascii_case(name))
            .map(|f| f.value.as_slice())
    }
    pub fn text(&self, name: &str) -> &str {
        self.get(name)
            .and_then(|v| std::str::from_utf8(v).ok())
            .unwrap_or("")
    }
    pub fn contains(&self, name: &str) -> bool {
        self.get(name).is_some()
    }
    pub fn set(&mut self, name: &str, value: impl Into<Vec<u8>>) {
        self.0.retain(|f| !f.name.eq_ignore_ascii_case(name));
        self.0.push(Field {
            name: name.to_string(),
            value: value.into(),
        });
    }
}

pub struct Request {
    pub method: String,
    pub headers: Fields,
}

pub struct Response {
    pub status: u16,
    pub headers: Fields,
}
