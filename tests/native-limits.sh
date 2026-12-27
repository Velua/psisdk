#!/bin/sh
# Usage: native-limits.sh /absolute/path/to/installed/psidk /new/test-directory
set -eu
exe=$1
mkdir "$2"
d=$(cd "$2" && pwd -P)
mkdir "$d/temp"
export TMPDIR="$d/temp" WASM_TOOLKIT_CACHE_DIR="$d/cache"
"$exe" new "$d/sample" --template cpp --account limitdemo
"$exe" build "$d/sample" --out "$d/release" --zip "$d/reference.zip" --clean
reject(){
  name=$1
  reason=$2
  shift 2
  if "$exe" build "$d/sample" --out "$d/$name" "$@" >"$d/$name.log" 2>&1; then
    echo "$name succeeded unexpectedly"; exit 1
  fi
  grep -iE "$reason" "$d/$name.log" || { cat "$d/$name.log"; exit 1; }
  test ! -e "$d/$name"
  test -z "$(ls -A "$d/temp")"
}
reject mem "memory limit" --max-mem 1MiB
reject disk "disk limit|file too large" --max-disk 10
reject cpu "cpu time limit|SIGXCPU" --max-cpu 1 --no-jit-cache
reject gas "gas limit" --gas-limit 1000
"$exe" build "$d/sample" --out "$d/metered" --zip "$d/metered.zip" --sandbox --measure-gas 2>"$d/meter.log" || { cat "$d/meter.log"; exit 1; }
cmp "$d/reference.zip" "$d/metered.zip"
fuel=$(sed -n 's/.*gas_used=\([0-9]*\).*/\1/p' "$d/meter.log" | head -1)
test "$fuel" -gt 1
"$exe" verify "$d/metered.zip" --gas-limit "$fuel" --report json >"$d/verified.json"
grep -q '"ok": true' "$d/verified.json"
reject cumulative "gas limit" --gas-limit $((fuel / 2))
echo "All limits enforced, fuel $fuel"
printf 'modified' >> "$d/release/site/index.html"
if "$exe" verify "$d/release" --report json >"$d/mismatch.json"; then exit 1; fi
grep -q '"status": "mismatch"' "$d/mismatch.json"
echo "Modified release refused"
