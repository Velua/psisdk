use super::*;
use serde_json::Value as Json;

fn pin() -> std::path::PathBuf {
    std::env::var_os("PSINODEW_PIN").unwrap().into()
}

#[test]
fn compile_real_services() {
    let runtime = Runtimes::<()>::with_defaults(false, &[]).unwrap();
    let cache = ModuleCache::new(&runtime, 0, None);
    let mut count = 0;
    let options = VmOptions::default();
    for path in std::fs::read_dir(pin().join("rust/node/psinode-native/tests/data")).unwrap() {
        let path = path.unwrap().path();
        if path.extension().is_none_or(|x| x != "wasm") {
            continue;
        }
        let wasm = std::fs::read(&path).unwrap();
        cache
            .obtain(
                &CodeKey::new([0; 32], &options, 0),
                &options,
                Scope::Local,
                || Ok::<_, String>(wasm),
                None,
            )
            .unwrap_or_else(|e| panic!("{}: {e:?}", path.display()));
        count += 1;
    }
    assert_eq!(count, 20);
}

fn gas_run(wasm: &[u8], gas: u64, argument: i32) -> (bool, u64) {
    let runtime = Runtimes::<()>::metered_every_operator(false, 64, &[]).unwrap();
    let cache = ModuleCache::new(&runtime, 0, None);
    let options = VmOptions::default();
    let key = CodeKey::new([0; 32], &options, 0);
    let compiled = cache
        .obtain(
            &key,
            &options,
            Scope::Module,
            || Ok::<_, String>(wasm.to_vec()),
            None,
        )
        .unwrap();
    let mut instance = cache
        .instantiate(&key, &compiled, || (), InstanceLimits::of(&options))
        .unwrap();
    instance.set_fuel(gas);
    let result = instance.init(1 << 20, 1).and_then(|_| {
        call(
            instance.store.as_context_mut(),
            "run",
            &[Val::I32(argument)],
            true,
        )
    });
    (result.is_ok(), instance.fuel().unwrap())
}

fn bytes(s: &Json) -> Vec<u8> {
    let s = s.as_str().unwrap();
    (0..s.len())
        .step_by(2)
        .map(|idx| u8::from_str_radix(&s[idx..idx + 2], 16).unwrap())
        .collect()
}

#[test]
fn claim_gas_protocol_vectors() {
    let vectors: Json = serde_json::from_slice(
        &std::fs::read(pin().join("doc/consensus/vectors/claim-gas-unit.json")).unwrap(),
    )
    .unwrap();
    let mut checks = 0;
    let mut failures = vec![];
    for suite in ["counts", "limits", "no_end"] {
        for case in vectors[suite].as_array().unwrap() {
            let wasm = bytes(&case["module"]);
            let arg = case["argument"].as_i64().unwrap_or(0) as i32;
            let mut check = |given, expected| {
                let actual = gas_run(&wasm, given, arg);
                checks += 1;
                if expected != actual {
                    failures.push(format!(
                        "{} given {given}: {actual:?}, expected {expected:?}",
                        case["name"]
                    ));
                }
            };
            if let Some(cost) = case["gas"].as_u64() {
                check(1_000_000, (true, 1_000_000 - cost));
            }
            for limit in case["given"].as_array().into_iter().flatten() {
                if let Some(given) = limit.as_u64() {
                    check(given, (false, 0));
                } else {
                    check(
                        limit["gas"].as_u64().unwrap(),
                        (
                            limit["ends"].as_bool().unwrap(),
                            limit["left"].as_u64().unwrap_or(0),
                        ),
                    );
                }
            }
        }
    }
    println!("{checks} metering checks");
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn deferred_start_unexported_memory_and_reentry() {
    let wasm = wat::parse_str(
        r#"(module
        (import "env" "writeConsole" (func $report (param i32 i32)))
        (memory 1 3)
        (data (i32.const 0) "xy")
        (func $begin (i32.store8 (i32.const 0) (i32.const 65)))
        (start $begin)
        (func (export "start") (param i64)
            (i32.store8 (i32.const 1) (i32.wrap_i64 (local.get 0))))
        (func (export "psibase_alloc") (param i32) (result i32)
            (drop (memory.grow (i32.const 1))) (i32.const 65536))
        (func (export "called") (param i64 i64 i64 i32 i32)
            (call $report (local.get 3) (local.get 4))))"#,
    )
    .unwrap();
    let imports = [Import::<Vec<u8>> {
        name: "writeConsole",
        local: false,
        params: &[0x7f, 0x7f],
        results: &[],
        call: |cx, args| {
            let frame_remaining = cx.stack_remaining();
            let span = Span {
                ptr: unsafe { args[0].assume_init().get_i32() as u32 },
                len: unsafe { args[1].assume_init().get_i32() as u32 },
            };
            let data = cx.memory().slice(span)?.to_vec();
            let ptr = cx.alloc(data.len() as u32)?.unwrap();
            assert_eq!(frame_remaining, cx.stack_remaining());
            let (mut memory, host) = cx.memory_and_host();
            memory.copy_to(Span { ptr, ..span }, &data)?;
            host.extend(&data);
            Ok(())
        },
    }];
    let runtime = Runtimes::with_defaults(false, &imports).unwrap();
    let cache = ModuleCache::new(&runtime, 1, None);
    let options = VmOptions::default();
    let key = CodeKey::new([0; 32], &options, 0);
    let compiled = cache
        .obtain(&key, &options, Scope::Local, || Ok::<_, String>(wasm), None)
        .unwrap();
    let mut guest = cache
        .instantiate(&key, &compiled, Vec::new, InstanceLimits::of(&options))
        .unwrap();
    assert_eq!(&guest.memory()[..2], b"xy");
    guest.init(1 << 20, 66).unwrap();
    guest.enter(EntryPoint::Called, &[0, 0, 0, 0, 2]).unwrap();
    assert_eq!(&guest.memory()[65536..65538], b"AB");
    assert_eq!(guest.host(), b"AB");
    assert!(matches!(
        guest.enter(EntryPoint::Called, &[0, 0, 0, 131071, 2]),
        Err(CallError::Host(_))
    ));
    assert_eq!(guest.host(), b"AB");
}

#[test]
fn stack_budget_is_the_pinned_per_function_cost() {
    let wasm = wat::parse_str(
        r#"(module
        (memory 1)
        (func $leaf)
        (func (export "called") (param i64 i64 i64 i32 i32)
            (call $leaf) (call $leaf)))"#,
    )
    .unwrap();
    let options = VmOptions::default();
    let cost = admit_with(&wasm, &options, 0, Scope::Local)
        .unwrap()
        .costs
        .iter()
        .sum::<u32>();
    let runtime = Runtimes::<()>::with_defaults(false, &[]).unwrap();
    let cache = ModuleCache::new(&runtime, 1, None);
    let key = CodeKey::new([0; 32], &options, 0);
    let compiled = cache
        .obtain(&key, &options, Scope::Local, || Ok::<_, String>(wasm), None)
        .unwrap();
    let mut guest = cache
        .instantiate(&key, &compiled, || (), InstanceLimits::of(&options))
        .unwrap();
    guest.init(cost, 0).unwrap();
    guest.enter(EntryPoint::Called, &[0; 5]).unwrap();
    let failure = guest
        .run(cost - 1, |cx| cx.enter(EntryPoint::Called, &[0; 5]))
        .unwrap_err();
    assert_eq!(failure.trap_kind(), Some(TrapKind::StackOverflow));
    guest.enter(EntryPoint::Called, &[0; 5]).unwrap();
}

#[test]
fn index_grow_charges_match_pinned_psizam() {
    let vectors: Json = serde_json::from_slice(
        &std::fs::read(pin().join("doc/consensus/vectors/claim-gas-unit.json")).unwrap(),
    )
    .unwrap();
    let mut cases = vectors["counts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["name"].as_str().unwrap().contains("grow"))
        .map(|v| {
            (
                v["text"]
                    .as_str()
                    .unwrap()
                    .replace("\"run\"", "\"psibase_alloc\""),
                v["argument"].as_u64().unwrap() as u32,
            )
        })
        .collect::<Vec<_>>();
    for arg in ["(local.get 0)", "(i32.const 129)", "(i32.const 128)"] {
        cases.push((format!("(module (memory 1 1) (func (export \"psibase_alloc\") (param i32) (result i32) (memory.grow {arg})))"),129));
    }
    // psizam::engine::Runtimes::metered on the pinned Wasmtime fork, with the same argument.
    let costs = [6, 6, 3, 4, 6, 9, 9, 4, 5, 3, 3, 131];
    assert_eq!(cases.len(), costs.len());
    let runtime = Runtimes::<()>::metered(false, 8, &[]).unwrap();
    let cache = ModuleCache::new(&runtime, 1, None);
    let options = VmOptions::default();
    for (i, ((text, arg), cost)) in cases.iter().zip(costs).enumerate() {
        let wasm = wat::parse_str(text).unwrap();
        let key = CodeKey::new([i as u8; 32], &options, 0);
        let compiled = cache
            .obtain(
                &key,
                &options,
                Scope::Module,
                || Ok::<_, String>(wasm),
                None,
            )
            .unwrap();
        let mut guest = cache
            .instantiate(&key, &compiled, || (), InstanceLimits::of(&options))
            .unwrap();
        guest.set_fuel(100_000);
        guest.init(1 << 20, 1).unwrap();
        let result = guest.alloc(*arg).unwrap();
        assert_eq!(
            result,
            if matches!(i, 0 | 1 | 6) { 1 } else { u32::MAX },
            "{text}"
        );
        assert_eq!(100_000 - guest.fuel().unwrap(), cost, "{text}");
    }
}

#[test]
fn claim_growth_gate_respects_maximum_and_the_last_host_budget() {
    let runtime = Runtimes::<()>::metered_every_operator(false, 8, &[]).unwrap();
    let cache = ModuleCache::new(&runtime, 1, None);
    let options = VmOptions::default();
    let wasm = wat::parse_str(
        r#"(module (memory 1 4)
      (func (export "psibase_alloc") (param i32) (result i32) (memory.grow (local.get 0))))"#,
    )
    .unwrap();
    let key = CodeKey::new([0; 32], &options, 0);
    let compiled = cache
        .obtain(
            &key,
            &options,
            Scope::Module,
            || Ok::<_, String>(wasm),
            None,
        )
        .unwrap();
    let mut guest = cache
        .instantiate(&key, &compiled, || (), InstanceLimits::of(&options))
        .unwrap();
    guest.init(1 << 20, 1).unwrap();
    guest.gate_grows(1000);
    guest.set_fuel(2000);
    assert_eq!(guest.alloc(4).unwrap(), u32::MAX);
    assert_eq!(guest.grows().asked, 0);
    assert_eq!(guest.alloc(2).unwrap(), 1);
    assert_eq!(guest.grows().granted, 2);
    assert!(guest.alloc(1).is_err());
    assert!(guest.grows().refused);
    assert_eq!(guest.memory().len(), 3 * 65536);
}

#[test]
fn type_changing_tail_calls_keep_the_callers_stack_charge() {
    let wasm = wat::parse_file(pin().join("doc/consensus/vectors/tail-calls/types.wat")).unwrap();
    let options = VmOptions::default();
    let runtime = Runtimes::<()>::with_defaults(false, &[]).unwrap();
    let cache = ModuleCache::new(&runtime, 1, None);
    let key = CodeKey::new([0; 32], &options, 2);
    let compiled = cache
        .obtain(
            &key,
            &options,
            Scope::Module,
            || Ok::<_, String>(wasm),
            None,
        )
        .unwrap();
    let mut guest = cache
        .instantiate(&key, &compiled, || (), InstanceLimits::of(&options))
        .unwrap();
    let single = [Val::I32(17)];
    let pair = [Val::I32(0), Val::I32(17)];
    for (name, args, needed) in [
        ("same", &single[..], 280),
        ("another", &pair[..], 312),
        ("same_through_the_table", &single[..], 280),
        ("another_through_the_table", &pair[..], 312),
        ("under_another_index", &single[..], 280),
    ] {
        guest.set_stack_remaining(needed - 1);
        let trap = call(guest.store.as_context_mut(), name, args, true).unwrap_err();
        assert_eq!(trap.trap_kind(), Some(TrapKind::StackOverflow), "{name}");
        guest.set_stack_remaining(needed);
        assert_eq!(
            call(guest.store.as_context_mut(), name, args, true).unwrap(),
            17,
            "{name}"
        );
    }
}
