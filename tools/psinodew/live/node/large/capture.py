"""Read the local signed node's checkpoint, native checksums and successors."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import time
from types import SimpleNamespace

# The five-node mesh uses the same admin API behind a different local socket.
mesh = sys.argv[-1] == "--mesh"
if mesh:
    sys.argv.pop()
# The large-set fixture proves a merged file above 32 MiB. A capture of a real
# network's own state (Psinet's booted set is about 16 MiB) is taken as it is.
any_size = sys.argv[-1] == "--any-size"
if any_size:
    sys.argv.pop()
if len(sys.argv) != 3:
    raise SystemExit("usage: capture.py <psinodew tools directory> <new capture dir> [--mesh | --any-size]")
sys.path.insert(0, str(Path(sys.argv[1]).resolve() / "live"))
import bridge

NODE = SimpleNamespace(socket=str(Path("run/prod/sock" if mesh else "run/sock").absolute()),
                       host="x-admin.psinodew.localhost", header=None)


def write(path, data):
    path.write_text(json.dumps(data, sort_keys=True) + "\n")


def wait_height(target):
    deadline = time.monotonic() + 140
    while time.monotonic() < deadline:
        status = json.loads(bridge.get(NODE, "status", 1 << 20))
        if status["irreversible"]["blockNum"] >= target:
            return
        time.sleep(0.2)
    raise TimeoutError("Node did not advance")


def tail(out, low):
    root = bridge.inspect(NODE)
    hi = root["height"]
    if hi <= low:
        raise ValueError("Expected a later native checkpoint")
    wait_height(hi + 1)
    out.mkdir(exist_ok=True)
    for name, count in (("headers", hi - low + 1), ("delta", hi - low)):
        raw = b"".join(bridge.batch(NODE, name, low + 1 + i, min(256, count - i))
                       for i in range(0, count, 256))
        pos = 0
        for _ in range(count):
            pos += 4 + struct.unpack_from("<I", raw, pos)[0]
        if pos != len(raw):
            raise ValueError("Incomplete native tail")
        (out / (name + ".bin")).write_bytes(raw)
    write(out / "native.json", root)
    print("Terminal height", hi)
    return hi


def checkpoint(out, att):
    n = att["through"]
    proof = bridge.get(NODE, f"delta-set-proof/before/{n + 1}")
    (out / "proof.bin").write_bytes(proof)
    lengths = []
    with bridge.set_stream(NODE, n) as fp, tempfile.TemporaryFile(dir=str(out)) as files:
        directory = bridge.read_directory(fp, n)
        if sha256(directory).hexdigest() != att["id"]:
            raise ValueError("Directory differs from native attestation")
        with (out / "stream.bin").open("wb") as stream:
            stream.write(struct.pack("<IB", len(directory) + 1, 3) + directory)
            for prefix, size, parts in bridge.file_frames(fp, n):
                stream.write(struct.pack("<I", len(prefix) + size) + prefix)
                if prefix[0] == 1:
                    # Legacy offline fixture only. No limit change in the live bridge.
                    with (out / "set.bin").open("wb") as bundle:
                        bundle.write(struct.pack("<I", len(directory)) + directory)
                        bundle.write(struct.pack("<I", size))
                        for part in parts:
                            stream.write(part)
                            bundle.write(part)
                        files.seek(0)
                        for chunks in lengths:
                            bundle.write(struct.pack("<I", sum(chunks)))
                            for length in chunks:
                                bundle.write(files.read(length))
                    break
                _, chunk = struct.unpack_from("<II", prefix, 1)
                if chunk == 0:
                    lengths.append([])
                lengths[-1].append(size)
                for part in parts:
                    stream.write(part)
                    files.write(part)
            else:
                raise ValueError("Missing checkpoint delta")
    sizes = list(map(sum, lengths))
    if mesh and sum(sizes) <= 8 << 20:
        raise ValueError("Expected a merged set larger than the 8 MiB budget")
    if not mesh and not any_size and max(sizes) <= 32 << 20:
        raise ValueError("Expected at least one merged file above 32 MiB")
    print("Checkpoint", n, "file sizes", sizes)
    write(out / "files.json", dict(attested=att, sizes=sizes, chunks=lengths, headDelta=size))


def digest(path):
    with path.open("rb") as f:
        d = sha256()
        for block in iter(lambda: f.read(1 << 20), b""):
            d.update(block)
    return d.hexdigest()


if __name__ == "__main__":
    out = Path(sys.argv[2])
    out.mkdir(mode=0o700)
    shutil.copyfile("run/proof/pin.json", out / "pin.json")
    att = json.loads(bridge.get(NODE, "delta-set-attested"))["attested"]
    checkpoint(out, att)
    wait_height(att["revealedBy"] + 2)
    last = tail(out, att["through"])
    wait_height(last + 5)
    tail(out / "more", last)
    (out / "SHA256SUMS").write_text("".join(
        digest(p) + "  " + str(p.relative_to(out)) + "\n"
        for p in sorted(out.rglob("*")) if p.is_file()))
