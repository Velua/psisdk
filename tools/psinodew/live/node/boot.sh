#!/usr/bin/env bash
set -euo pipefail
umask 077
test -S run/sock
test ! -f run/booted
base=$(pwd -P)
# The stock boot command gives all its transactions 120 seconds from its
# start, which a large package set outlasts. PSINODEW_BOOT names a boot client
# that takes the stock command's arguments and sets a longer window (Psinet's
# tools/local-boot.rs, built by its tools/prepare-boot.sh from the same pin).
boot=("$base/kit/psibase" boot)
level=(-z 11)
if [[ -n ${PSINODEW_BOOT:-} ]]; then
    test -x "$PSINODEW_BOOT"
    boot=("$PSINODEW_BOOT")
    level=()
fi
env -i PATH="$PATH" HOME="$base/run/home" TMPDIR="$base/run/tmp" \
   "${boot[@]}" -a http://psinodew.localhost/ --proxy "unix:$base/run/sock" \
   --producer prod --block-key "$base/run/producer.pub" --account-key "$base/run/account.pub" \
   --package-source "$base/kit/share/psibase/packages" ${level[@]+"${level[@]}"} ProdDefault VerifyK1 >run/boot.log 2>&1
touch run/booted
bash tools/get.sh status
