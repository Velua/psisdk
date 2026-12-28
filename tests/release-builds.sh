#!/usr/bin/env bash
# Run a release binary with isolated settings and no development tools on PATH.
set -euo pipefail
umask 077
exe=$1
archives=$2
source=$3
dest=$4
mkdir "$dest"
dest=$(cd "$dest" && pwd -P)
mkdir "$dest/home" "$dest/tmp"
invoke() {
 env -i PATH=/nonexistent HOME="$dest/home" TMPDIR="$dest/tmp/" WASM_TOOLKIT_CACHE_DIR="$dest/cache" "$@"
}
invoke "$exe" install --dest "$dest/all" --sdk all --offline "$archives"
invoke "$exe" install --dest "$dest/units" --sdk units --offline "$archives"
for app in devstore rust cpp; do
 bin="$dest/all/psidk"
 if [ "$app" = devstore ]; then bin="$dest/units/psidk"; fi
 test -s "$source/$app/app.toml"
 test ! -e "$source/$app/psibase.json"
 test ! -e "$source/$app/pside.json"
 grep -q '"handle": *"b' "$source/$app/pside.lock"
 invoke "$bin" build "$source/$app" --profile release --clean -j 4 --out "$dest/$app" --zip "$dest/$app.zip"
 cmp "$source/$app/app.toml" "$dest/$app/source/app.toml"
 cmp "$source/$app/pside.lock" "$dest/$app/source/pside.lock"
 test -s "$dest/$app/psibase.json"
 invoke "$bin" verify "$dest/$app.zip" -j 4 --report json >"$dest/$app.json"
 grep -q '"status": "verified"' "$dest/$app.json"
 account=tickets
 if [ "$app" = devstore ]; then account=devstore;fi
 invoke "$bin" deploy "$dest/$app" --account "$account" -a https://example.org >"$dest/$app-plan.json"
 grep -q '"dryRun": true' "$dest/$app-plan.json"
 if [ "$app" != devstore ];then
  grep -q '"account": "tickets+255"' "$dest/$app-plan.json"
  # Select just the chain suites on machines with no browser.
  for name in chain branch.chain; do
   invoke "$bin" test "$source/$app" --suite "tests/$name.json" --json >"$dest/$app-$name.json"
   grep -q '"failed": 0' "$dest/$app-$name.json"
   n=22
   if [ "$name" = branch.chain ];then n=9;fi
   grep -q "\"passed\": $n" "$dest/$app-$name.json"
  done
 fi
 if [ -n "${CHROME:-}" ]; then
   env -i PATH=/nonexistent HOME="$dest/home" TMPDIR="$dest/tmp/" CHROME="$CHROME" \
     "$bin" test "$source/$app" --all --json >"$dest/$app-test.json"
   count=48
   if [ "$app" = devstore ]; then count=11; fi
   grep -q "\"passed\": $count" "$dest/$app-test.json"
   grep -q '"errors": 0' "$dest/$app-test.json"
 fi
 echo "PASS $app"
done
