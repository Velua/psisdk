#!/usr/bin/env bash
set -euo pipefail
umask 077
test -S run/sock
test ! -f run/booted
base=$(pwd -P)
env -i PATH="$PATH" HOME="$base/run/home" TMPDIR="$base/run/tmp" \
   "$base/kit/psibase" boot -a http://psinodew.localhost/ --proxy "unix:$base/run/sock" \
   --producer prod --block-key "$base/run/producer.pub" --account-key "$base/run/account.pub" \
   --package-source "$base/kit/share/psibase/packages" -z 11 ProdDefault VerifyK1 >run/boot.log 2>&1
touch run/booted
bash tools/get.sh status
