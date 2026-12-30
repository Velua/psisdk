#!/usr/bin/env bash
set -euo pipefail
[[ $# = 1 ]] || exit 2
case "$1" in
  status|state-checksum|state-delta-set|delta-set-attested|delta-set-proof/newest) ;;
  *) [[ "$1" =~ ^state-delta/[0-9]+(/(next-header|block|signed-block|signed-header|signed-headers/[0-9]+))?$ ]] || exit 2 ;;
esac
exec curl -q -sSf --noproxy '*' --max-time 60 --unix-socket "$PWD/run/sock" \
    "http://x-admin.psinodew.localhost/native/admin/rs/$1"
