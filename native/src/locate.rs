//! Resolve a trap in an explicitly selected debug build. This is data
//! inspection only. Never instantiate the module or open a DWARF path.
use crate::{Options, files};
use anyhow::{Context, Error, Result, ensure};
use gimli::{ColumnType, Dwarf, EndianSlice, LittleEndian};
use std::collections::BTreeMap;
use wasmparser::{Encoding, Parser, Payload};

fn offset(input: &str) -> Result<u32> {
    let (digits, base) = input
        .strip_prefix("0x")
        .or_else(|| input.strip_prefix("0X"))
        .map_or((input, 10), |n| (n, 16));
    if !digits.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::msg("Use a decimal or hexadecimal byte offset."));
    }
    u32::from_str_radix(digits, base).map_err(|_| Error::msg("Expected a 32-bit byte offset."))
}

pub fn run(words: &[String]) -> Result<()> {
    let options = Options::parse("locate", words.iter().cloned())?;
    let pc = offset(options.need("--offset")?)?;
    let module = options.need("--module")?;
    ensure!(
        module.ends_with(".wasm"),
        "Select a .wasm file inside the release"
    );
    let tree = files::read_bundle(options.arg.as_ref().unwrap())?;
    let bytes = tree.get(module).context("No such module in the release")?;
    let line = locate(bytes, pc)?;
    println!("{module} + 0x{pc:x}  {line}");
    Ok(())
}

fn locate(bytes: &[u8], pc: u32) -> Result<String> {
    let mut sections = BTreeMap::new();
    let mut start = None;
    let mut in_body = false;
    for part in Parser::new(0).parse_all(bytes) {
        match part.map_err(|_| Error::msg("Invalid Wasm module."))? {
            Payload::Version { encoding, .. } if encoding != Encoding::Module => {
                return Err(Error::msg("Choose a core Wasm module."));
            }
            Payload::CodeSectionStart {
                unchecked_range: range,
                ..
            } => {
                if start.replace(range.start).is_some() {
                    return Err(Error::msg("Repeated Wasm code section."));
                }
            }
            Payload::CodeSectionEntry(body) => in_body |= body.range().contains(&(pc as u64)),
            Payload::CustomSection(c)
                if c.name().starts_with(".debug_")
                    && (sections.len() >= 64 || sections.insert(c.name(), c.data()).is_some()) =>
            {
                return Err(Error::msg("Unexpected or repeated debug sections."));
            }
            _ => {}
        }
    }
    // Trap offsets are relative to the file. DWARF addresses start at
    // the code section payload, immediately before the function count.
    let target = start
        .and_then(|base| (pc as u64).checked_sub(base))
        .filter(|_| in_body)
        .ok_or_else(|| Error::msg("Offset is outside the Wasm function bodies."))?;
    if !sections.contains_key(".debug_line") || !sections.contains_key(".debug_info") {
        return Err(Error::msg(
            "This Wasm has no embedded DWARF lines. Select a debug build.",
        ));
    }
    lookup(&sections, target)
        .map_err(|_| Error::msg("Invalid DWARF line data."))?
        .ok_or_else(|| Error::msg("No source line covers this offset within the lookup limits."))
}

fn lookup(sections: &BTreeMap<&str, &[u8]>, target: u64) -> gimli::Result<Option<String>> {
    let dw = Dwarf::load(|id| {
        Ok::<_, gimli::Error>(EndianSlice::new(
            sections.get(id.name()).copied().unwrap_or_default(),
            LittleEndian,
        ))
    })?;
    let mut units = dw.units();
    let mut budget = 250_000;
    for _ in 0..4096 {
        let Some(header) = units.next()? else { break };
        let unit = dw.unit(header)?;
        let Some(program) = unit.line_program.clone() else {
            continue;
        };
        let mut rows = program.rows();
        let mut current = None;
        while let Some((header, row)) = rows.next_row()? {
            if budget == 0 {
                return Ok(None);
            }
            budget -= 1;
            // A line covers [address, next_address), never a gap between sequences.
            if row.address() > target {
                if let Some((index, line, column)) = current.take() {
                    let Some(file) = header.file(index) else {
                        return Ok(None);
                    };
                    let name = dw.attr_string(&unit, file.path_name())?.to_string()?;
                    let mut path = String::new();
                    if !name.starts_with('/')
                        && let Some(dir) = file.directory(header)
                    {
                        path.push_str(dw.attr_string(&unit, dir)?.to_string()?);
                        if !path.is_empty() && !path.ends_with('/') {
                            path.push('/');
                        }
                    }
                    path.push_str(name);
                    if name.is_empty() || path.len() > 4096 || path.chars().any(|c| c.is_control()
                        || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')) {
                        return Ok(None);
                    }
                    return Ok(Some(format!("{path}:{line}:{column}")));
                }
            } else if row.end_sequence() {
                current = None;
            } else {
                current = row.line().map(|n| {
                    (
                        row.file_index(),
                        n.get(),
                        match row.column() {
                            ColumnType::Column(c) => c.get(),
                            ColumnType::LeftEdge => 0,
                        },
                    )
                });
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    // Minimal DWARF v4 fixture. The first two instructions are mapped to
    // sample.cpp:1 and sample.cpp:2. The function's end is outside both rows.
    #[test]
    fn respects_section_base_and_line_sequence_end() {
        let mut module = b"\0asm\x01\0\0\0".to_vec();
        module.extend([1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 1, 1, 0x0b]);
        let code = module.len() - 6;
        let mut section = |name: &str, data: &[u8]| {
            module.extend([0, (1 + name.len() + data.len()) as u8, name.len() as u8]);
            module.extend_from_slice(name.as_bytes());
            module.extend_from_slice(data);
        };
        // A single compile unit pointing to line table zero.
        section(".debug_abbrev", &[1, 0x11, 0, 0x10, 0x17, 0, 0, 0]);
        section(
            ".debug_info",
            &[12, 0, 0, 0, 4, 0, 0, 0, 0, 0, 4, 1, 0, 0, 0, 0],
        );
        let mut header = vec![1, 1, 1, 251, 14, 13, 0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1, 0];
        header.extend_from_slice(b"sample.cpp\0\0\0\0\0");
        let program = [0, 5, 2, 3, 0, 0, 0, 1, 2, 1, 3, 1, 1, 2, 1, 0, 1, 1];
        let mut table = vec![
            (6 + header.len() + program.len()) as u8,
            0,
            0,
            0,
            4,
            0,
            header.len() as u8,
            0,
            0,
            0,
        ];
        table.extend(header);
        table.extend(program);
        section(".debug_line", &table);
        assert_eq!(
            locate(&module, (code + 3) as u32).unwrap(),
            "sample.cpp:1:0"
        );
        assert_eq!(
            locate(&module, (code + 4) as u32).unwrap(),
            "sample.cpp:2:0"
        );
        assert!(locate(&module, (code + 5) as u32).is_err());
    }

    #[test]
    fn offset_rejects_overflow_and_non_code() {
        assert_eq!(offset("0x123").unwrap(), 291);
        assert_eq!(offset("291").unwrap(), 291);
        for bad in ["", "+1", "-1", "0X", "0xffffffffff"] {
            assert!(offset(bad).is_err())
        }
        assert!(locate(b"\0asm", 0).is_err());
        assert!(locate(b"\0asm\x01\0\0\0", 1).is_err());
    }
}
