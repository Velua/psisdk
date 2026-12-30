#!/bin/sh
# Run with an installed native psidk, or set PSIDK_HOME for an uninstalled binary.
set -eu
if [ "$#" -ne 3 ]; then
    echo 'usage: tests/native-commands.sh SDK/psidk NEW_DIRECTORY MATERIALIZED_TICKETS' >&2
    exit 2
fi
exe=$1
sdk=${PSIDK_HOME:-$(dirname "$exe")}
mkdir "$2"
d=$(cd "$2" && pwd -P)
mkdir "$d/home" "$d/tmp"
invoke() {
    env -i PATH=/nonexistent HOME="$d/home" TMPDIR="$d/tmp" PSIDK_HOME="$sdk" \
      WASM_TOOLKIT_CACHE_DIR="$d/cache" "$exe" "$@"
}
invoke doctor
cp -R "$3" "$d/tickets"
invoke new "$d/web" --account demo
test -s "$d/web/src/main.tsx"
test -s "$d/tickets/app.toml"
test -s "$d/tickets/tests/suite.json"
test ! -e "$d/tickets/pside.json"
test ! -e "$d/tickets/psibase.json"
grep -q '"handle": *"b' "$d/tickets/pside.lock"
# Preserve the three existing JS modules used by the browser suite. Keep
# the audit live: no unexpected findings or incomplete checks are accepted.
if invoke audit "$d/tickets" --json > "$d/audit.json"; then
    grep -q '"blocking":0' "$d/audit.json"
else
    test "$?" = 1
    grep -q '"count":3,' "$d/audit.json"
    grep -q '"blocking":3,' "$d/audit.json"
    for path in run.mjs spec.mjs tickets.test.mjs; do
        grep -Fq '"path":"tests/'"$path"'","line":1,"layer":"other","rule":"typescript-required"' "$d/audit.json"
    done
fi
invoke deps check "$d/tickets" --report json > "$d/deps.json"
grep -q '"ok": true' "$d/deps.json"
invoke deps bindings "$d/tickets" --account tokens --out "$d/bindings"
test -s "$d/bindings/typescript/index.d.ts"
test -s "$d/bindings/rust/src/lib.rs"
test -s "$d/bindings/cpp/include/services/user/Tokens.hpp"
invoke test "$d/tickets" --suite tests/chain.json --json > "$d/chain.json"
grep -q '"passed": 22' "$d/chain.json"
invoke agent --project "$d/tickets" --tool read_file --path app.toml > "$d/manifest.txt"
grep -q 'account = .*tickets' "$d/manifest.txt"
for lang in rust cpp; do
    project=$d/$lang
    invoke new "$project" --account checksub --template "$lang"
    test -s "$project/app.toml"
    test ! -e "$project/release/psibase.json"
    invoke build "$project" --out "$project-dev" --profile debug --zip "$project.zip"
    invoke verify "$project.zip" --profile debug
    if invoke verify "$project.zip" --profile release >"$project.log" 2>&1; then
        echo "Wrong profile accepted" >&2; exit 1
    fi
    grep -q "requested profile" "$project.log"
    invoke build "$project" --out "$project-release" --profile release --clear-cache --zip "$project-release.zip"
    test -s "$project-release/site/tables.wasm"
    test -s "$project-dev/site/tables.wasm"
    cmp "$project/app.toml" "$project-release/source/app.toml"
    if cmp -s "$project-release/site/tables.wasm" "$project-dev/site/tables.wasm"; then
        echo "Missing debug information" >&2; exit 1
    fi
    invoke agent --project "$project" --tool build >"$project.agent" 2>"$project.cache"
    grep -q 'Cache  Hit' "$project.cache"
    invoke verify "$project-release.zip" --profile release
done
echo "Native commands passed with an empty tool path"
