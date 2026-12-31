#!/bin/sh
# Run on an installed units kit with a clean checkout of gofractally/devstore
# at this commit, whose pside.lock names the SDK under test. The file counts
# below are of its release with that SDK: update them together.
devstore=0818d2d79764bfceb169263eaf761b9046b30e7d
set -eu
test "$#" = 3 || { echo 'usage: native-units.sh /absolute/path/to/psidk DEVSTORE NEW_DIRECTORY' >&2; exit 2; }
test "$(git -C "$2" rev-parse HEAD)" = "$devstore" || { echo "native-units.sh: $2 is not at Dev Store commit $devstore" >&2; exit 2; }
exe=$1
mkdir "$3"
out=$(cd "$3" && pwd -P)
mkdir "$out/home" "$out/tmp" "$out/app"
cp -R "$2"/. "$out/app/"
run() {
  env -i HOME="$out/home" PATH=/nonexistent TMPDIR="$out/tmp" "$exe" "$@"
}
test -s "$out/app/app.toml"
test ! -e "$out/app/psibase.json"
test ! -e "$out/app/pside.json"
cp "$out/app/pside.lock" "$out/pin"
mv "$out/app/site/index.html" "$out/index.html"
sed 's/"handle": *"[^"]*"/"handle": "unknown"/' "$out/pin" >"$out/app/pside.lock"
if run build "$out/app" --out "$out/wrong" --profile release 2>"$out/refusal"; then exit 1; fi
grep -q 'pside.lock.*pside-units' "$out/refusal"
if grep -q index.html "$out/refusal" || test -e "$out/wrong"; then exit 1; fi
mv "$out/index.html" "$out/app/site/index.html"
cp "$out/pin" "$out/app/pside.lock"
mv "$out/app/app.toml" "$out/missing"
printf '{}\n' >"$out/app/pside.json"
if run build "$out/app" --out "$out/retired" 2>"$out/migration"; then exit 1; fi
grep -q 'app.toml.*convert.py' "$out/migration"
test ! -e "$out/retired"
mv "$out/app/pside.json" "$out/retired-fixture"
mv "$out/missing" "$out/app/app.toml"
run build "$out/app" --out "$out/release" --profile release --zip "$out/release.zip"
cmp "$out/pin" "$out/app/pside.lock"
cmp "$out/app/app.toml" "$out/release/source/app.toml"
test -s "$out/release/psibase.json"
run verify "$out/release.zip" --report json >"$out/report.json" 2>"$out/verify.log"
grep -q '"status": "verified"' "$out/report.json"
grep -q '"matched": 18' "$out/report.json"
grep -q '"generated": 15' "$out/report.json"
if grep -q 'Cache  Hit' "$out/verify.log"; then exit 1; fi
printf x >>"$out/release/server/devstore.wasm"
if run verify "$out/release" --report json >"$out/changed.json" 2>"$out/changed.log"; then exit 1; fi
grep -q '"status": "mismatch"' "$out/changed.json"
echo 'Units lock, clean build, verification and mismatch checks passed.'
