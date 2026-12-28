"""Maintainer prebuild of the temporary Files ABI. Never run in an app build."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

RUST_VERSION = "1.100.0"
RUST_COMMIT = "0ef1bc386059596dada8fb65b50425aab2ea637a"
LIB_SHA = "f02d87bc8b6934301ac0e422fd85672333be39a450c9a6358d35f85b5e730495"
WASM_SHA = "c72a9918a4dc8f6a476d64dddec301f0e8e36ade1178f38a3b7e19a74044a803"
TARGET = "wasm32-unknown-unknown"


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("psibase", type=Path, help="Psibase snapshot, including external/psio")
    p.add_argument("wrapper", type=Path, help="The supplied rc6/core directory")
    p.add_argument("output", type=Path, help="New output file, never overwritten")
    opts = p.parse_args()
    base = opts.psibase.resolve(strict=True)
    src = base / "packages/user/Ipfs/core"
    wrapper = opts.wrapper.resolve(strict=True)
    if sha256((src / "src/lib.rs").read_bytes()).hexdigest() != LIB_SHA:
        p.error("unexpected ipfs-core source pin")
    if not (base / "packages/user/Cargo.toml").is_file():
        p.error("the source snapshot must include packages/user/Cargo.toml")
    env = dict(os.environ, RUSTUP_TOOLCHAIN=RUST_VERSION)
    for key in ("RUSTC", "RUSTFLAGS", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER"):
        env.pop(key, None)
    rustc = subprocess.check_output(["rustc", "-vV"], env=env, text=True)
    if f"commit-hash: {RUST_COMMIT}" not in rustc or f"release: {RUST_VERSION}" not in rustc:
        p.error(f"expected Rust {RUST_VERSION}, {RUST_COMMIT}")
    with TemporaryDirectory(prefix="files-wasm.") as tmp:
        stage = Path(tmp).resolve()
        for name in ("lib.rs", "Cargo.lock"):
            shutil.copyfile(wrapper / name, stage / name)
        manifest = (wrapper / "Cargo.toml.in").read_text()
        manifest = manifest.replace('"@CORE@"', json.dumps(str(src), ensure_ascii=False))
        (stage / "Cargo.toml").write_text(manifest)
        # Cargo's ordinary RUSTFLAGS splits on spaces even inside a path.
        cargo = Path(env.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
        env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join([
            f"--remap-path-prefix={cargo}=/cargo",
            f"--remap-path-prefix={base}=/source/psibase",
            f"--remap-path-prefix={stage}=/source/handle",
        ])
        env["CARGO_TARGET_DIR"] = str(stage / "target")
        subprocess.run(["cargo", "build", "--frozen", "--release", "--target", TARGET],
                       cwd=stage, env=env, check=True)
        body = (stage / "target" / TARGET / "release/files_handle.wasm").read_bytes()
        for private in (base, stage, wrapper, cargo, Path.home()):
            if os.fsencode(private) in body:
                p.error("private path present in guest module")
        digest = sha256(body).hexdigest()
        if digest != WASM_SHA:
            p.error(f"different Wasm bytes, review required ({digest})")
        with opts.output.open("xb") as output:
            output.write(body)
        print(f"Verified {len(body):,} bytes, SHA-256 {digest}")


if __name__ == "__main__":
    main()
