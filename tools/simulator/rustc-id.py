#!/usr/bin/env python3
"""Use lockfile disambiguators for code built outside the simulator workspace.

Cargo includes absolute source paths when assigning -C metadata to sibling
path dependencies. Remapping diagnostic paths alone doesn't fix those IDs,
which affect symbol ordering. Keep the SDK's recorded path-crate IDs. Cargo
still uses all source inputs, versions and features for dependency checks.
"""
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
if "--crate-name" in args and "--target" in args and args[args.index("--target")+1] == "wasm32-wasip1":
    name = args[args.index("--crate-name")+1]
    if name in {"psibase", "psio", "pside_test_chain", "tickets_core", "psibase_code", "psibase_names", "psibase_client_plugin", "psibase_macros", "psibase_checker_list"}:
        key = name + (":debug" if 'feature="debug-hooks"' in args else "")
        pins = json.loads(Path(__file__).with_name("crate-ids.json").read_text())
        if key not in pins:
            raise SystemExit("Missing a simulator crate ID for " + key)
        matches = [i for i,x in enumerate(args) if x.startswith("metadata=")]
        if len(matches) != 1:
            raise SystemExit("Expected one rustc metadata option for " + name)
        args[matches[0]] = "metadata=" + pins[key]
os.execvp(args[0],args)
