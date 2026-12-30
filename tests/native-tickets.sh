#!/bin/sh
# psidk on macOS and Linux. No external program is on the driver's PATH.
set -eu
if [ "$#" -lt 3 ]; then
  echo 'usage: tests/native-tickets.sh /absolute/installed/psidk NEW_DIRECTORY MATERIALIZED_TICKETS [DIRECTORY_WITH_LANGUAGE/browser.zip]' >&2
  exit 2
fi
exe=$1
mkdir "$2"
out=$(cd "$2" && pwd -P)
refs=${4:-}
mkdir "$out/home" "$out/tmp"
invoke() {
  env -i PSIDK_HOME="${PSIDK_HOME:-$(dirname "$exe")}" HOME="$out/home" PATH=/nonexistent TMPDIR="$out/tmp" WASM_TOOLKIT_CACHE_DIR="$out/cache-$lang" "$exe" "$@"
}
tickets=$3
for lang in rust cpp; do
  dir=$out/$lang
  mkdir "$dir"
  cp -R "$tickets" "$dir/src"
  if [ "$lang" = cpp ]; then
    awk '{print} /^\[service\]$/{print "source = \"services/tickets.cpp\""}' "$tickets/app.toml" > "$dir/src/app.toml"
  fi
  test -s "$dir/src/app.toml"
  test ! -e "$dir/src/pside.json"
  test ! -e "$dir/src/psibase.json"
  grep -q '"handle": *"b' "$dir/src/pside.lock"
  if [ "$lang" = cpp ]; then
    grep -q 'source = "services/tickets.cpp"' "$dir/src/app.toml"
  elif grep -q 'services/tickets.cpp' "$dir/src/app.toml"; then
    echo "Unexpected C++ selection in Rust example" >&2; exit 1
  fi
  for pass in cold warm; do
    invoke build "$dir/src" --out "$dir/$pass" --zip "$dir/$pass.zip" -j 3 >"$dir/$pass.out" 2>"$dir/$pass.log" || { cat "$dir/$pass.log"; exit 1; }
    tail -3 "$dir/$pass.log"
  done
  cmp "$dir/src/app.toml" "$dir/cold/source/app.toml"
  cmp "$dir/src/pside.lock" "$dir/cold/source/pside.lock"
  cmp "$dir/cold.zip" "$dir/warm.zip"
  if [ -n "$refs" ]; then
    cmp "$dir/cold.zip" "$refs/$lang/browser.zip"
    zip=$refs/$lang/browser.zip
  else
    zip=$dir/cold.zip
  fi
  set --
  if [ "${PSIDK_METER_VERIFY:-0}" = 1 ]; then set -- --measure-gas; fi
  invoke verify "$zip" --report json -j 3 "$@" >"$dir/verify.json" 2>"$dir/verify.log" || { cat "$dir/verify.log"; exit 1; }
  tail -3 "$dir/verify.log"
  grep -q '"ok": true' "$dir/verify.json"
  invoke deploy "$zip" --network https://example.org --account tickets --list >"$dir/deploy.json"
  grep -q '"account": "tickets+255"' "$dir/deploy.json"
  grep -q '"dryRun": true' "$dir/deploy.json"
  if [ "${PSIDK_METER_VERIFY:-0}" = 1 ]; then
    actual=$(sed -n 's/.*"compilerFuel" *: *\([0-9]*\).*/\1/p' "$dir/verify.json")
    test "$actual" -gt 0
    echo "$lang compiler fuel $actual"
  fi
  grep -q 'Cache  Hit' "$dir/warm.log"
  if grep -q 'Cache  Hit' "$dir/verify.log"; then exit 1; fi
done
