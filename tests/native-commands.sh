#!/bin/sh
# Run with an installed native psidk, or set PSIDK_HOME for an uninstalled binary.
set -eu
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
invoke new "$d/tickets" --example tickets --implementation rust
invoke audit "$d/tickets" --json > "$d/audit.json"
grep -q '"blocking":0' "$d/audit.json"
invoke deps check "$d/tickets" --report json > "$d/deps.json"
grep -q '"ok": true' "$d/deps.json"
invoke deps bindings "$d/tickets" --account tokens --out "$d/bindings"
test -s "$d/bindings/typescript/index.d.ts"
test -s "$d/bindings/rust/src/lib.rs"
test -s "$d/bindings/cpp/include/services/user/Tokens.hpp"
invoke test "$d/tickets" --suite tests/chain.json --json > "$d/chain.json"
invoke agent --project "$d/tickets" --tool read_file --path pside.json > "$d/manifest.txt"
grep -q Tickets "$d/manifest.txt"
for lang in rust cpp; do
    project=$d/$lang
    invoke new "$project" --account checksub --template "$lang"
    invoke build "$project" --out "$project-dev" --profile debug --zip "$project.zip"
    invoke verify "$project.zip" --profile debug
    if invoke verify "$project.zip" --profile release >"$project.log" 2>&1; then
        echo "Wrong profile accepted" >&2; exit 1
    fi
    grep -q "requested profile" "$project.log"
    invoke build "$project" --out "$project-release" --profile release --clear-cache --zip "$project-release.zip"
    if cmp -s "$project-release/server/checksub.wasm" "$project-dev/server/checksub.wasm"; then
        echo "Missing debug information" >&2; exit 1
    fi
    invoke agent --project "$project" --tool build >"$project.agent" 2>"$project.cache"
    grep -q 'Cache  Hit' "$project.cache"
    invoke verify "$project-release.zip" --profile release
done
echo "Native commands passed with an empty tool path"
