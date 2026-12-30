#!/usr/bin/env bash
# Launch only the private socket. No network port, no peers.
set -euo pipefail
umask 077
base=$(pwd -P)
test -r run/chain/config
test ! -S run/sock
python3 - <<'PY'
import os,pathlib,subprocess
d=pathlib.Path.cwd()
r=d/'run'
assert len(str(r/'sock').encode())<104, "Use a shorter absolute path on macOS"
args=[d/'scratch/target/debug/psinode-rs', r/'chain',
    '--host','psinodew.localhost','--listen',r/'sock',
    '--producer','prod','--confirm-retention','0',
    '--service-threads','2','--query-threads','1','--insecure-test-mode']
env=dict(PATH=os.environ['PATH'], HOME=str(r/'home'),TMPDIR=str(r/'tmp'),
 PSINODE_RS_PREFIX=str(d/'kit'),PSINODE_RS_STATE_DELTA_SLOWEST_RATE='1')
with (r/'node.log').open('ab') as log:
 p=subprocess.Popen(args,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
(r/'node.pid').write_text(str(p.pid)+'\n')
PY
pid=$(cat run/node.pid)
for n in {1..180}; do
    kill -0 "$pid" || { echo 'Node stopped. Check private run/node.log.' >&2; exit 1; }
    if [[ -S run/sock ]] && bash tools/get.sh status >run/first-status.json 2>/dev/null; then
        printf 'Ready on %s/run/sock (pid %s)\n' "$base" "$pid"
        exit 0
    fi
    sleep 1
done
echo 'Node did not become ready' >&2
exit 1
