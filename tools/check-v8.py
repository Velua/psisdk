#!/usr/bin/env python3
"""Holds a build of the program to the V8 archive native/v8.sums names.

    check-v8.py <cargo target folder> [profile, release unless given]

The v8 crate's build step leaves librusty_v8.a and librusty_v8.sum (the
address it downloaded, the archive's sha256, the library's sha256) under the
profile's build folder. This reads that record, checks the library on disk
is the one recorded, and checks the address and the archive's sha256 are a
line of native/v8.sums. It fails when any of that is not so."""
import hashlib, sys
from pathlib import Path

def fail(why):
    sys.exit("check-v8: " + why)

if len(sys.argv) not in (2, 3):
    fail("usage: check-v8.py <cargo target folder> [profile]")
build = Path(sys.argv[1]) / (sys.argv[2] if len(sys.argv) == 3 else "release") / "build"
records = sorted(build.glob("**/librusty_v8.sum"))
if len(records) != 1:
    fail(f"{len(records)} records of a V8 library under {build}; one is wanted (build the program first)")
record = dict(line.split(" ", 1) for line in records[0].read_text().splitlines() if line.strip())
if set(record) != {"url", "archive-sha256", "sha256"}:
    fail(f"{records[0]} is not the record this check reads: {sorted(record)}")
digest = hashlib.sha256()
with (records[0].parent / "librusty_v8.a").open("rb") as library:
    for block in iter(lambda: library.read(1 << 20), b""):
        digest.update(block)
if digest.hexdigest() != record["sha256"]:
    fail("the library on disk is not the one its record names")
sums = Path(__file__).resolve().parent.parent / "native" / "v8.sums"
named = [line.split() for line in sums.read_text().splitlines() if line.strip() and not line.startswith("#")]
for target, sha256, address in named:
    if address == record["url"]:
        if sha256 != record["archive-sha256"]:
            fail(f"the archive from {address} has sha256 {record['archive-sha256']}, and native/v8.sums says {sha256}")
        print(f"check-v8: the program links the V8 archive native/v8.sums names for {target}")
        break
else:
    fail(f"native/v8.sums has no line for {record['url']}")
