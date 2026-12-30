use super::config::claim_weights;
use wasm_encoder::{BlockType, Encode, Instruction::*};
use guest_parser::{FunctionBody, Operator, Parser, Payload};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

include!("weights.rs");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Service,
    Index,
    Claim,
}

pub const STACK: &str = "__psinodew.stack";
pub const TRAP: &str = "__psinodew.trap";
pub const MEMORY: &str = "__psinodew.memory";
pub const START: &str = "__psinodew.start";
pub const GAS: &str = "__psinodew.gas";
pub const STACK_EXCEEDED: i32 = 1;

fn section(id: u8, payload: &[u8], out: &mut Vec<u8>) {
    out.push(id);
    payload.encode(out);
}
fn rest(payload: &[u8]) -> &[u8] {
    payload
        .iter()
        .position(|b| *b < 128)
        .map_or(&[], |i| &payload[i + 1..])
}

pub fn prepare(bytes: &[u8], costs: &[u32], mode: Mode) -> Result<(Vec<u8>, u64)> {
    use Payload::*;
    let mut before = Vec::from(&bytes[..8]);
    let mut after = vec![];
    let mut data = vec![];
    let mut globals = (0u32, &[][..]);
    let mut exports = (0u32, &[][..]);
    let mut start = None;
    let mut pages = None;
    let mut types = vec![];
    let mut functions = vec![];
    let mut code = vec![];
    let mut index = 0usize;
    for payload in Parser::new(0).parse_all(bytes) {
        let payload = payload?;
        let raw = payload.as_section();
        match payload {
            TypeSection(reader) => {
                for ty in reader.into_iter_err_on_gc_types() {
                    types.push(ty?.params().len() as u32);
                }
            }
            FunctionSection(reader) => {
                for idx in reader {
                    functions.push(types[idx? as usize]);
                }
            }
            MemorySection(reader) => {
                for mem in reader {
                    pages = Some(mem?.initial);
                }
            }
            GlobalSection(reader) => {
                globals = (reader.count(), rest(&bytes[reader.range()]));
                continue;
            }
            ExportSection(reader) => {
                exports = (reader.count(), rest(&bytes[reader.range()]));
                for export in reader {
                    if export?.name.starts_with("__psinodew.") {
                        return Err("reserved engine export".into());
                    }
                }
                continue;
            }
            StartSection { func, .. } => {
                start = Some(func);
                continue;
            }
            CustomSection(c) => {
                if c.name() == "psizam.execution" && c.data().iter().any(|x| *x != 0) {
                    return Err(
                        "memory16 execution profile is unsupported for browser replay".into(),
                    );
                }
                continue;
            }
            CodeSectionStart { count, .. } => {
                if count as usize != costs.len() || costs.len() != functions.len() {
                    return Err("admitted and parsed function counts disagree".into());
                }
                count.encode(&mut code);
                continue;
            }
            CodeSectionEntry(body) => {
                rewrite(bytes, body, globals.0, functions[index], costs[index], mode)?
                    .encode(&mut code);
                index += 1;
                continue;
            }
            _ => {}
        }
        if let Some((id, range)) = raw {
            section(
                id,
                &bytes[range],
                if id < 6 {
                    &mut before
                } else if id == 11 {
                    &mut data
                } else {
                    &mut after
                },
            );
        }
    }
    let fields = [(STACK, 0x7f), (TRAP, 0x7f), (GAS, 0x7e)];
    let count = match mode {
        Mode::Service => 2,
        Mode::Index | Mode::Claim => 3,
    };
    let mut g = vec![];
    (globals.0 + count).encode(&mut g);
    g.extend(globals.1);
    let mut x = vec![];
    (exports.0 + count + u32::from(start.is_some()) + u32::from(pages.is_some())).encode(&mut x);
    x.extend(exports.1);
    for (idx, (name, ty)) in fields.into_iter().take(count as usize).enumerate() {
        g.extend([ty, 1, if ty == 0x7f { 0x41 } else { 0x42 }, 0, 0x0b]);
        name.encode(&mut x);
        x.push(3);
        (globals.0 + idx as u32).encode(&mut x);
    }
    if pages.is_some() {
        MEMORY.encode(&mut x);
        x.extend([2, 0]);
    }
    if let Some(index) = start {
        START.encode(&mut x);
        x.push(0);
        index.encode(&mut x);
    }
    section(6, &g, &mut before);
    section(7, &x, &mut before);
    before.extend(after);
    if !code.is_empty() {
        section(10, &code, &mut before);
    }
    before.extend(data);
    Ok((before, pages.unwrap_or(0)))
}

fn rewrite(
    bytes: &[u8],
    body: FunctionBody<'_>,
    base: u32,
    params: u32,
    stack_cost: u32,
    mode: Mode,
) -> Result<Vec<u8>> {
    let mut out = vec![];
    let p = &mut out;
    let locals = body.get_locals_reader()?;
    (locals.get_count() + 1).encode(p);
    let mut saved = params;
    for local in locals {
        saved += local?.0;
    }
    let mut ops = body.get_operators_reader()?;
    p.extend(rest(&bytes[body.range().start..ops.original_position()]));
    p.extend([2, 0x7f]);
    let len = saved + 1;
    let stack = base;
    let trap = base + 1;
    let gas = base + 2;
    macro_rules! emit { ($($op:expr),+ $(,)?) => { $( $op.encode(p); )+ } }
    emit!(
        GlobalGet(stack),
        I32Const(stack_cost as i32),
        I32LtU,
        If(BlockType::Empty),
        I32Const(STACK_EXCEEDED),
        GlobalSet(trap),
        Unreachable,
        End,
        GlobalGet(stack),
        I32Const(stack_cost as i32),
        I32Sub,
        GlobalSet(stack)
    );
    if mode != Mode::Service {
        emit!(
            GlobalGet(gas),
            I64Const(1),
            I64LeU,
            If(BlockType::Empty),
            I64Const(0),
            GlobalSet(gas),
            Unreachable,
            End,
            GlobalGet(gas),
            I64Const(1),
            I64Sub,
            GlobalSet(gas)
        );
    }
    let mut charge = 0i64;
    // Native index gas charges constant growth of <=128 upfront. Track literals and
    // straight-line local aliases. This cannot reproduce every Cranelift SSA fold.
    let mut small_constant = false;
    let mut small_locals = vec![
        false;
        if mode == Mode::Service {
            0
        } else {
            saved as usize
        }
    ];
    while !ops.eof() {
        let (op, offset) = ops.read_with_offset()?;
        let mut check_after = matches!(op, Operator::Loop { .. });
        let call = matches!(op, Operator::Call { .. } | Operator::CallIndirect { .. });
        let tail = matches!(
            op,
            Operator::ReturnCall { .. } | Operator::ReturnCallIndirect { .. }
        );
        let grow = mode == Mode::Index
            && matches!(op, Operator::MemoryGrow { .. } | Operator::TableGrow { .. });
        let deferred_growth = grow && !small_constant;
        if mode != Mode::Service {
            let variable = matches!(
                op,
                Operator::MemoryCopy { .. }
                    | Operator::MemoryFill { .. }
                    | Operator::MemoryInit { .. }
                    | Operator::TableCopy { .. }
                    | Operator::TableFill { .. }
                    | Operator::TableInit { .. }
            ) || grow && !deferred_growth;
            check_after |= variable && !small_constant;
            small_constant = match op {
                Operator::I32Const { value: 0..=128 } => true,
                Operator::LocalGet { local_index } => small_locals[local_index as usize],
                Operator::LocalSet { local_index } | Operator::LocalTee { local_index } => {
                    small_locals[local_index as usize] = small_constant;
                    matches!(op, Operator::LocalTee { .. }) && small_constant
                }
                Operator::Loop { .. } | Operator::Else | Operator::End => {
                    small_locals.fill(false);
                    false
                }
                _ => false,
            };
            charge += if mode == Mode::Claim {
                i64::from(claim_cost(&op))
            } else {
                i64::from(!matches!(
                    op,
                    Operator::Nop
                        | Operator::Drop
                        | Operator::Block { .. }
                        | Operator::Loop { .. }
                        | Operator::Return
                        | Operator::Unreachable
                        | Operator::End
                        | Operator::Else
                ))
            };
            if variable
                || grow
                || call
                || tail
                || matches!(
                    op,
                    Operator::Loop { .. }
                        | Operator::If { .. }
                        | Operator::End
                        | Operator::Else
                        | Operator::Return
                        | Operator::Unreachable
                        | Operator::Br { .. }
                        | Operator::BrIf { .. }
                        | Operator::BrTable { .. }
                        | Operator::MemoryGrow { .. }
                )
            {
                if variable {
                    emit!(LocalTee(len));
                }
                if variable || charge != 0 {
                    emit!(GlobalGet(gas), I64Const(charge));
                    if variable {
                        emit!(LocalGet(len), I64ExtendI32U, I64Add);
                    }
                    emit!(
                        I64LtU,
                        If(BlockType::Empty),
                        I64Const(0),
                        GlobalSet(gas),
                        Else,
                        GlobalGet(gas),
                        I64Const(charge),
                        I64Sub
                    );
                    if variable {
                        emit!(LocalGet(len), I64ExtendI32U, I64Sub);
                    }
                    emit!(GlobalSet(gas), End);
                    charge = 0;
                }
            }
            if deferred_growth {
                emit!(LocalTee(len));
            }
        }
        if call {
            emit!(GlobalGet(stack), LocalSet(saved));
        }
        if tail {
            emit!(
                GlobalGet(stack),
                I32Const(stack_cost as i32),
                I32Add,
                GlobalSet(stack)
            );
        }
        p.extend(&bytes[offset..ops.original_position()]);
        if deferred_growth {
            emit!(
                LocalTee(saved),
                LocalGet(saved),
                I32Const(-1),
                I32Ne,
                If(BlockType::Empty),
                GlobalGet(gas),
                LocalGet(len),
                I64ExtendI32U,
                I64LeU,
                If(BlockType::Empty),
                I64Const(0),
                GlobalSet(gas),
                Unreachable,
                End,
                GlobalGet(gas),
                LocalGet(len),
                I64ExtendI32U,
                I64Sub,
                GlobalSet(gas),
                End
            );
        }
        if mode != Mode::Service && check_after {
            emit!(
                GlobalGet(gas),
                I64Eqz,
                If(BlockType::Empty),
                Unreachable,
                End
            );
        }
        if call {
            emit!(LocalGet(saved), GlobalSet(stack));
        }
    }
    Ok(out)
}
