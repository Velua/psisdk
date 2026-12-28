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
 invoke "$bin" build "$source/$app" --profile release --clean -j 4 --out "$dest/$app" --zip "$dest/$app.zip"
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
  if [ -n "${CHROME:-}" ]; then
   env -i PATH=/nonexistent HOME="$dest/home" TMPDIR="$dest/tmp/" CHROME="$CHROME" \
     "$bin" test "$source/$app" --all --json >"$dest/$app-test.json"
   grep -q '"passed": 48' "$dest/$app-test.json"
  fi
 fi
 echo "PASS $app"
done
