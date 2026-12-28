#!/bin/bash
# Maintainer-only test. Snapshot the harness and use an isolated local node.
set -euo pipefail
umask 077

canonical() { (cd "$1" && pwd -P); }

cleanup() {
  # Only this invocation's newly created private working directory is eligible.
  python3 -I - "$tmp" "${KEEP_LOGS:-0}" <<'PY'
from pathlib import Path
import os, shutil, sys
base=Path(sys.argv[1]).resolve(strict=True)
if base != Path.cwd() or base.stat().st_uid != os.getuid() or not (base/'.fresh-chain').is_file():
    raise SystemExit("Unexpected workspace, refusing cleanup")
if sys.argv[2] == '1':
    for name in ('sd/keys', 'sd/data', 'home', 'tmp', 'wasm-cache'):
        path=base/name
        if path.is_dir():
            shutil.rmtree(path)
    for name in ('sd/context','sd/old-context'):
        (base/name).unlink(missing_ok=True)
else:
    shutil.rmtree(base)
PY
}

main() {
  if [ "$#" != 3 ]; then
    echo 'Usage: PSINET=/.../psinet KIT=/.../sdk ./run.sh DEVSTORE TICKETS_RUST TICKETS_CPP' >&2
    exit 2
  fi
  here=$(canonical "$(dirname "$0")")
  export PSINET KIT
  PSINET=$(canonical "${PSINET:?path to prepared psinet checkout}")
  KIT=$(canonical "${KIT:?path to installed SDK}")
  export PQL_SDK="$KIT/ide/sdk/pql"
  test -f "$PQL_SDK/pql-runtime.js"
  test -f "$PQL_SDK/pql-prepare.js"
  pin=becb3265e6d1c9854b3ae8d80a005c6088356b3d
  export PSI_DEPS=${PSI_DEPS:-"$PSINET/out/target/$pin/rust/release/build"}
  if [ -n "${PSIDK_BIN:-}" ]; then
    test -x "$PSIDK_BIN"
    PSIDK_BIN="$(canonical "$(dirname "$PSIDK_BIN")")/$(basename "$PSIDK_BIN")"
    export PSIDK_BIN
  fi
  dev=$(canonical "$1")
  rust=$(canonical "$2")
  cpp=$(canonical "$3")
  if [ -n "${TEST_DIR:-}" ]; then
    mkdir -m 700 "$TEST_DIR"
    tmp=$(canonical "$TEST_DIR")
  else
    tmp=$(mktemp -d "${TEST_ROOT:-/tmp}/sdk.XXXXXXXX")
  fi
  cd "$tmp"
  tmp=$(pwd -P)
  touch .fresh-chain
  trap cleanup EXIT
  if [ "${#tmp}" -ge 97 ]; then
    echo 'Use a shorter TEST_ROOT directory for Unix sockets' >&2
    exit 1
  fi
  cp "$here"/{setup,accept,start-node,newacc,deploy,*.py,*.mjs,consume.rs} .
  chmod u+x start-node newacc deploy
  unset PYTHONOPTIMIZE
  export run=sd
  python3 rust.py >&2
  if bash ./accept "$dev" "$rust" "$cpp" >&2; then
    python3 evidence.py "$dev" "$rust" "$cpp"
  else
    for file in boot-sd.log sd/{boot,create,funding,deploy-*,flow-*}.log; do
      if [ -s "$file" ]; then
        echo "Check $file" >&2
        tail -12 "$file" >&2
      fi
    done
    exit 1
  fi
}
main "$@"
