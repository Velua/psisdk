#!/usr/bin/env bash
# Stop this test instance only. Keep its data for a local restart.
set -euo pipefail
pid=$(cat run/node.pid)
[[ $pid =~ ^[1-9][0-9]+$ ]]
expected="$(pwd -P)/scratch/target/debug/psinode-rs"
if [[ $(ps -ww -p "$pid" -o comm=) != "$expected" && \
      $([[ -L /proc/$pid/exe ]] && readlink "/proc/$pid/exe") != "$expected" ]]; then
    echo 'Refusing to stop an unrecognized process' >&2
    exit 1
fi
kill -TERM "$pid"
for n in {1..90}; do
    if ! kill -0 "$pid" 2>/dev/null; then
        if [[ -S run/sock && ! -L run/sock ]]; then rm run/sock; fi
        rm run/node.pid
        exit 0
    fi
    sleep 1
done
echo 'Node has not exited yet' >&2
exit 1
