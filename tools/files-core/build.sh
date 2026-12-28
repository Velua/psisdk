#!/bin/sh
# Maintenance only. Refuse drift from the reviewed portable guest.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec python3 "$here/build_files_core.py" "${1:?Supply the Psibase checkout}" "$here" "${2:?Supply a fresh output path}"
