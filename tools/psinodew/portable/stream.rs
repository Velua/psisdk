// Compiled inside the pinned state_delta module to preserve Reader's
// ordering, canonical lengths, database and XOR checks across fragments.
use super::*;
use crate::{
    db::Database,
    error::Error,
    state_deltas::{apply_record, Applied},
};

/// Preserve only a split record and the last complete key between calls.
/// All changes belong to a private owned write session until finalization.
#[derive(Default)]
pub struct Stream {
    carry: Vec<u8>,
    table: Option<u32>,
    key: Option<Vec<u8>>,
    range: Option<Applied>,
    done: bool,
}

impl Stream {
    pub fn result(&self) -> Result<Applied, Error> {
        self.range
            .filter(|_| self.done)
            .ok_or_else(|| Error::msg("Truncated state delta"))
    }

    /// Return the length used. A local snapshot has metadata after TAG_END.
    /// Network files must consume every byte.
    pub fn push(&mut self, db: &Database, bytes: &[u8]) -> Result<usize, Error> {
        if self.done {
            return Ok(0);
        }
        let mut old = std::mem::take(&mut self.carry);
        let previous = old.len();
        let data = if previous == 0 {
            bytes
        } else {
            old.extend_from_slice(bytes);
            &old
        };
        let malformed = |e: Malformed| Error::msg(e.to_string());
        let mut pos = 0;
        if self.range.is_none() {
            if data.len() < 13 {
                self.carry = data.to_vec();
                return Ok(bytes.len());
            }
            let reader = Reader::new(data).map_err(malformed)?;
            self.range = Some(Applied {
                first_block: reader.first_block,
                last_block: reader.last_block,
                ..Applied::default()
            });
            pos = reader.input.at;
        }
        let range = self.range.as_mut().expect("read header");
        // Reader::next consumes a table marker and the first row together.
        // A partial record is retried from its start, with the last accepted
        // key. In particular a split row can never reset the sort checks.
        let mut table = self.table;
        let mut key = self.key.as_deref();
        while pos < data.len() {
            let end = if data[pos] == TAG_END {
                pos + 1
            } else {
                data.len()
            };
            let mut reader = Reader {
                input: Input {
                    bytes: &data[..end],
                    at: pos,
                },
                first_block: range.first_block,
                last_block: range.last_block,
                database: table,
                last_key: key,
                no_row: false,
                done: false,
            };
            match reader.next() {
                Ok(Some(record)) => apply_record(db, record, range)?,
                Ok(None) => {
                    self.done = true;
                    return Ok(reader.input.at - previous);
                }
                Err(Malformed("the bytes end inside a record")) => break,
                Err(e) => return Err(malformed(e)),
            }
            table = reader.database;
            key = reader.last_key;
            pos = reader.input.at;
        }
        self.table = table;
        self.key = key.map(<[u8]>::to_vec);
        if pos < data.len() {
            if data.len() - pos > 32 << 20 {
                return Err(Error::msg("Incomplete state delta record exceeds 32 MiB"));
            }
            if pos == 0 && previous > 0 {
                self.carry = old;
            } else {
                self.carry = data[pos..].to_vec();
            }
        }
        Ok(bytes.len())
    }
}

impl Writer {
    pub fn buffered(&self) -> usize {
        self.out.len()
    }
    pub fn drain_bytes(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.out)
    }
}
