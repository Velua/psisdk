#!/usr/bin/env python3
"""Collect the locked psidk executable's notices. Release maintainers only."""
import argparse
import base64
import concurrent.futures
import hashlib
import html
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tomllib
import urllib.request

NATIVE = Path(__file__).resolve().parents[1] / "native"
TARGETS = ["aarch64-apple-darwin", "aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu"]
LICENSE = re.compile(r"^(?:UNLICENSE|LICEN[CS]E|NOTICE|COPYING|COPYRIGHT|PATENTS)(?:$|[-_.])", re.I)

# Pinned upstream texts for crates missing license files, and rusty_v8
# f7258fb721d8c52a96ea366a94f67c17c846fbfe and its submodule revisions.
# SHA-256 covers the decoded file bytes. Gitiles returns base64.
SUPPLEMENTS = """
abseil c79a7fea0e3cac04cd43f20e7b648e5a0ff8fa5344e644b0ee09ca1162b62747 https://chromium.googlesource.com/chromium/src/third_party/abseil-cpp/+/9a0a43cbad88a77703bd73093011a62bbe0a6740/LICENSE?format=TEXT
chromium 368cca1106be99d39ecd32a38d8305585d802a475effb66380b91ffc9bcf709b https://raw.githubusercontent.com/chromium/chromium/249765936393e6222039dfbfc05f8ace9e561f32/LICENSE
chromium_build 8c19aaf4ec1d6a59bb2c946461110cc5aac2bdc5b9d2d79336e46354fc9f1d8a https://raw.githubusercontent.com/denoland/chromium_build/900eab7eb96fec2b619e5c62c41d6197457519c7/LICENSE
deno_core f62497fffecc0852960c8d3e6934b9db86d16396e9b604072e923892cae3a588 https://raw.githubusercontent.com/denoland/deno/1765cc7e12d0fc7a8a6c4f13196ac36cacf86d9c/LICENSE.md
deno_error_macro e70487678a799f089f7f78db7302e779d5dc7320ccd02cc13f494a4fb8b88300 https://raw.githubusercontent.com/denoland/deno_error/e806d735069caacf511b9a781ef2990a3651256f/LICENSE
dragonbox 9e45e856bedccee9f67254082ca11851d954de2fed7448c4bed19ad9aab99a91 https://chromium.googlesource.com/external/github.com/jk-jeon/dragonbox/+/beeeef91cf6fef89a4d4ba5e95d47ca64ccb3a44/LICENSE-Apache2-LLVM?format=TEXT
fast_float 097a889aa954d04e088b790b10a4014d6189561d0a6013935a73ce3d4ddaaf06 https://chromium.googlesource.com/external/github.com/fastfloat/fast_float/+/42f254836ee416ffcf2f4e6576260003ac33d48c/LICENSE-APACHE?format=TEXT
fp16 17e4f539024be2749ee729d1e2f01d24cef12ece8c9bf18e91a4349be29c80bf https://raw.githubusercontent.com/Maratyszcza/FP16/782eea126dc5c755827be751a099eb01826175cf/LICENSE
highway e340270d4f64384569a91d546acb5b094d69ce47f0c015db77abb74dc6f815af https://chromium.googlesource.com/external/github.com/google/highway/+/2607d3b5b0113992fe84d3848859eae13b3b52c1/LICENSE?format=TEXT
icu e55522d81edc687a341a4411e0776e54ca654e90147f354a90458aaced4116af https://chromium.googlesource.com/chromium/deps/icu/+/2a51536dfb3b448bdf3dae70c782ea2879c90904/LICENSE?format=TEXT
libc ebcd9bbf783a73d05c53ba4d586b8d5813dcdf3bbec50265860ccc885e606f47 https://chromium.googlesource.com/external/github.com/llvm/llvm-project/libc/+/631cc29c6dde5bafcf4b22674af6ecad67147977/LICENSE.TXT?format=TEXT
libcxx 539dd7aed86e8a4f12cbdd0e6c50c189c7d74847e4fecc64ce2c6ee3a01da38b https://chromium.googlesource.com/external/github.com/llvm/llvm-project/libcxx/+/9ba7713d3a0f1e179904c984bb626748b15e57d6/LICENSE.TXT?format=TEXT
libcxxabi e2b35be49f7284a45b7baca8fc7b3ab7440e7902392b2528a457816b5bb2a15c https://chromium.googlesource.com/external/github.com/llvm/llvm-project/libcxxabi/+/440f88852530ac197479edb1463dda1916692cce/LICENSE.TXT?format=TEXT
libunwind b5efebcaca80879234098e52d1725e6d9eb8fb96a19fce625d39184b705f7b6d https://chromium.googlesource.com/external/github.com/llvm/llvm-project/libunwind/+/9e44ea2ff4f53a60c2a3d2b6f511d7bab9ab12f0/LICENSE.TXT?format=TEXT
simdutf fc8dbc04e03ad4efc08a647ffe7f995b811a95bc04c0e85a56d5277c6593fa5f https://chromium.googlesource.com/chromium/src/third_party/simdutf/+/f7356eed293f8208c40b3c1b344a50bd70971983/LICENSE?format=TEXT
v8 1c6356fb751d45f0c53093ebf8a7f5e580e802f51999178e19d60f3ec39e147d https://raw.githubusercontent.com/denoland/rusty_v8/f7258fb721d8c52a96ea366a94f67c17c846fbfe/LICENSE
v8/LICENSE 6ab33af8774a0f396ee3aeeb761e3229057682d6f9fa7f572e390c2cb3a6e509 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/LICENSE
v8/LICENSE.fdlibm e7115e18444dae09d17f361ddc365fb1d342640fe500796209c63f7c80dfae10 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/LICENSE.fdlibm
v8/LICENSE.strongtalk 6a585a9f466654abc8fc0829d56b1bc987e3a073d31faa03bba37d33640a23cd https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/LICENSE.strongtalk
v8/LICENSE.v8 4af93c12062c58058378de2397dc1c92bbff9ddfb1d583a01c84127557ce97ca https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/LICENSE.v8
v8/third_party/colorama/LICENSE 15137d6c822e3ab097093a33c3a39a9df699f373f6438867ad534ff60762a947 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/colorama/LICENSE
v8/third_party/disarm/LICENSE 4f576036de0aef8e65f1909c2b08411902cd6de1f3b9d35e0cfe9c223aac2155 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/disarm/LICENSE
v8/third_party/fadec/LICENSE 859902e8fdb8978c08ddd9b3fd62f9b704f88fc8a696f7bfd451d54bfcd579dc https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/fadec/LICENSE
v8/third_party/fp16/LICENSE c91377adafa2f498211a4fe017788e20c38892124673860f068f2919c289193d https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/fp16/LICENSE
v8/third_party/highway/LICENSE 43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/highway/LICENSE
v8/third_party/inspector_protocol/LICENSE 450ebb9e9e50c2809d9ca581931fc8946d8d5aa0c8c35aae9ac471342fe4a88e https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/inspector_protocol/LICENSE
v8/third_party/jsoncpp/LICENSE 76c45ece83a26117f86f4e349e7df118708e061e87225328fb478ce1e8b3eb86 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/jsoncpp/LICENSE
v8/third_party/rapidhash-v8/LICENSE db672df7faf793fbe28b8074fdd10822363e1525816b45c9627754885de842b0 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/rapidhash-v8/LICENSE
v8/third_party/re2/LICENSE 6040cda75d90b1738292a631d89934c411ef7ffd543c4d6a1b7edfc8edf29449 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/re2/LICENSE
v8/third_party/siphash/LICENSE 36ffd9dc085d529a7e60e1276d73ae5a030b020313e6c5408593a6ae2af39673 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/siphash/LICENSE
v8/third_party/utf8-decoder/LICENSE 3f712e5fbdfdbd5ee7d9b8c8152580220df55de47f4eba2f26c95c4de19ad096 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/utf8-decoder/LICENSE
v8/third_party/v8/builtins/LICENSE b9a6d9320b8f2693e8d41e496ce56caadacaddcca9be2a64a61749278f425cf2 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/v8/builtins/LICENSE
v8/third_party/v8/codegen/LICENSE 17e4f539024be2749ee729d1e2f01d24cef12ece8c9bf18e91a4349be29c80bf https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/v8/codegen/LICENSE
v8/third_party/valgrind/LICENSE ebf25b8ce59c9e8883acd1ca75b6fc121937ca034f666c4077d2be739d2e1622 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/valgrind/LICENSE
v8/third_party/vtune/LICENSE 02aea3ade0c02470335987f7d93ffaed877bcefc8414a416e2e548665bb0bfd0 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/vtune/LICENSE
v8/third_party/wasm-api/LICENSE c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08 https://raw.githubusercontent.com/denoland/v8/297f7771e10071f09a77a53b3d1955957e4ceca5/third_party/wasm-api/LICENSE
vsimd 71674605ec4c087fe9eb534e3e4f9e26eb2e4aabcd76a29fd156c6a844d44b3d https://raw.githubusercontent.com/Nugine/simd/d74c030d9dc4f3cae02146d1f497ff62726ef09a/LICENSE
wasm-tools 268872b9816f90fd8e85db5a28d33f8150ebb8dd016653fb39ef1f94f2686bc5 https://raw.githubusercontent.com/bytecodealliance/wasm-tools/61b23615e3784c6e1aad8904e3832bb55ce9356e/LICENSE
""".strip().splitlines()

# The Wasmtime Project Developers' wasmtime-wasi crate with one downstream
# change to src/p1.rs. The vendored tree is the source Cargo actually builds.
WASI = ("wasmtime-wasi", "51.0.2")
WASI_REPO = "https://github.com/gofractally/wasm-toolchain"
WASI_REV = "272c235e64e8df410252074b05890eee100f7a5c"
WASI_TREE = "e6b5b922ca5a385cc3403e3928ce2be340357bd46d6468e133a238cf6d6873a9"
WASI_ARCHIVE = "bb8978b83085c49866e6801e28e4edde0dbd30867688958dfc14314302a066c6"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def command(*args):
    return subprocess.check_output(args, cwd=NATIVE, text=True)


def target_packages(target, offline):
    args = ["--locked", "--target", target, "--edges", "normal,build",
            "--prefix", "none", "--format", "{p}"]
    tree = command("cargo", "tree", *offline, *args)
    selected = {tuple(line.split()[:2]) for line in tree.splitlines()}
    info = command("cargo", "metadata", *offline, "--locked",
                   "--format-version", "1", "--filter-platform", target)
    for p in json.loads(info)["packages"]:
        key = (p["name"], "v" + p["version"])
        if key in selected:
            selected.remove(key)
            if p["source"]:
                yield p
            elif p["name"] != "psidk":
                raise ValueError(f"Review local dependency {key}")
    if selected:
        raise ValueError(f"Unresolved dependencies: {sorted(selected)}")


def wasi_license(p):
    root = Path(p["manifest_path"]).parent
    if p["source"] != f"git+{WASI_REPO}?rev={WASI_REV}#{WASI_REV}":
        raise ValueError("Review the wasmtime-wasi Git revision")
    if p["license"] != "Apache-2.0 WITH LLVM-exception":
        raise ValueError("Review wasmtime-wasi licensing")
    # Hash the complete checked-out crate, including its original LICENSE.
    # Paths are relative to the crate root, sorted, with sha256sum formatting.
    files = {}
    for path in root.rglob("*"):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError(f"Unexpected file type in wasmtime-wasi: {path}")
        if path.is_file():
            files[path.relative_to(root).as_posix()] = sha(path.read_bytes())
    manifest = "".join(f"{files[name]}  {name}\n" for name in sorted(files))
    if sha(manifest.encode()) != WASI_TREE:
        raise ValueError("Review the modified wasmtime-wasi source and its notices")
    return (root / "LICENSE").read_text(encoding="utf8")


def source_lines(key, checksums):
    name, version = key
    url = f"https://static.crates.io/crates/{name}/{name}-{version}.crate"
    if key == WASI:
        return [
            "The Wasmtime Project Developers",
            "gofractally modified src/p1.rs to sort fd_readdir entries by name",
            "and renumber continuation cookies before pagination. It also added",
            "optional per-invocation file IDs for compiler guests.",
            f"Patched source {WASI_REPO}/tree/{WASI_REV}/native/vendor/wasmtime-wasi",
            f"Patched file inventory SHA-256 {WASI_TREE}",
            f"Original crate {url}",
            f"Original archive SHA-256 {WASI_ARCHIVE}",
        ]
    return [url, "SHA-256 " + checksums[key]]


def crate_texts(p, checksums):
    key = (p["name"], p["version"])
    if key == WASI:
        yield wasi_license(p)
        return
    checksum = checksums[key]
    root = Path(p["manifest_path"]).parent
    archive = root.parents[2] / "cache" / root.parent.name / (root.name + ".crate")
    if sha(archive.read_bytes()) != checksum:
        raise ValueError(f"Source archive does not match Cargo.lock: {archive}")
    nested = {"zstd/lib/dictBuilder/divsufsort.h", "zstd/lib/common/xxhash.h"}
    required = nested | {"LICENSE", "LICENSE.BSD-2-Clause", "LICENSE.BSD-3-Clause", "zstd/LICENSE"}
    # Read the archive directly, without extracting paths from a dependency.
    with tarfile.open(archive, mode="r|gz") as tar:
        for member in tar:
            if not member.isfile():
                continue
            path = Path(member.name).relative_to(root.name)
            if p["name"] == "zstd-sys":
                required.discard(path.as_posix())
                # Use Zstandard's BSD option. Retain the additional notices
                # embedded in the bundled C sources and the legacy BSD terms.
                if path.as_posix() == "zstd/COPYING":
                    continue
                if path.as_posix() in nested:
                    header, end, _ = tar.extractfile(member).read().decode("utf8").partition("*/")
                    if not end or "Copyright" not in header:
                        raise ValueError(f"Review Zstandard notice at {path}")
                    yield header + end
            if LICENSE.match(path.name) and path.suffix not in (".rs", ".cc", ".h"):
                yield tar.extractfile(member).read().decode("utf8")
            elif p["name"] == "sha2-asm" and path.suffix == ".S":
                header = tar.extractfile(member).read().decode("utf8").partition("*/")
                if header[1] and "Copyright" in header[0]:
                    yield header[0] + header[1]
    if p["name"] == "zstd-sys" and required:
        raise ValueError(f"Missing Zstandard notices: {sorted(required)}")


def upstream(spec, cache, offline):
    key, digest, url = spec.split()
    file = cache / key.replace("/", "-")
    if file.exists():
        data = file.read_bytes()
    else:
        if offline:
            raise FileNotFoundError(f"Missing {file} for offline build")
        with urllib.request.urlopen(url, timeout=40) as response:
            data = response.read()
        if url.endswith("?format=TEXT"):
            data = base64.b64decode(data)
    if sha(data) != digest:
        raise ValueError(f"Check the license pin for {url}")
    if not file.exists():
        file.write_bytes(data)
    return key, url, data.decode("utf8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--target", action="append", choices=TARGETS)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    targets = sorted(set(args.target or TARGETS))
    cache = args.cache or args.output.parent / "native-licenses"
    cache.mkdir(exist_ok=True, parents=True)
    offline = ["--offline"] if args.offline else []
    lock = (NATIVE / "Cargo.lock").read_bytes()
    checksums = {(p["name"], p["version"]): p["checksum"]
                 for p in tomllib.loads(lock.decode())["package"] if "checksum" in p}
    crates = {(p["name"], p["version"]): p
              for target in targets for p in target_packages(target, offline)}
    if ("v8", "158.1.0") not in crates or ("deno_core", "0.415.0") not in crates:
        raise ValueError("Update and review upstream notice pins for this engine.")
    if WASI not in crates:
        raise ValueError("Review the wasmtime-wasi source pin")
    rust = command("rustc", "--version").strip()
    docs = Path(command("rustc", "--print", "sysroot").strip()) / "share/doc/rust"
    texts = {}

    def add(text):
        text = text.replace("\r\n", "\n").strip()
        if not text:
            raise ValueError("Empty license")
        return texts.setdefault(text, len(texts) + 1)

    lines = [
        "PsiSDK native CLI (psidk) • third-party notices",
        "Targets: " + ", ".join(targets),
        f"Cargo.lock SHA-256: {sha(lock)}", rust,
        "The inventory includes build dependencies and supplementary notices.",
        "License choices and attribution remain with each upstream project.",
        "The wasmtime-wasi entry identifies both the original crate and our modified source.",
        "The bundled Zstandard C library uses its BSD licensing option.",
        "In particular the source for MPL-2.0 components cooked-waker and option-ext",
        "is available at their respective URLs below under the Mozilla Public License 2.0.",
        "", "PsiDE test runner and project tools",
        (NATIVE / "src/browser_cmd/tests/LICENSE").read_text().strip(),
        "", "Upstream notices for Deno, V8 and related libraries", ""
    ]
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        upstream_ids = {}
        for name, url, text in pool.map(lambda spec: upstream(spec, cache, offline), SUPPLEMENTS):
            i = upstream_ids[name] = add(text)
            lines.append(f"{name} [{i}] {url}")
    # Some workspace members ship only the SPDX field. Use the license from
    # their own project, including the corresponding LLVM exception.
    missing = {
        "deno_core": "deno_core", "deno_ops": "deno_core", "deno_v8": "deno_core",
        "serde_v8": "deno_core", "deno_error_macro": "deno_error_macro",
        "base64-simd": "vsimd", "vsimd": "vsimd", "wast": "wasm-tools", "v8": "v8",
    }
    rows = {}
    for key, package in sorted(crates.items()):
        rows[package["name"]] = sorted({add(s) for s in crate_texts(package, checksums)})
        # Distinct versions may carry different attribution.
        package["notices"] = rows[package["name"]]
    lines.extend(["", "Cargo sources and notice references", ""])
    for key, package in sorted(crates.items()):
        name, version = key
        notices = set(package["notices"])
        if name in missing:
            notices.add(upstream_ids[missing[name]])
        # Both alloc crates come from dropbox/rust-alloc-no-stdlib.
        if name == "alloc-stdlib" and not notices:
            notices.update(rows["alloc-no-stdlib"])
        if name == "sys_traits_macros":
            notices.update(rows["sys_traits"])
        if not notices and name.startswith(("cranelift-", "wasmtime-", "pulley-")):
            notices.update(rows["wasmtime"])
        if not notices:
            raise ValueError(f"Review missing attribution for {name} {version}")
        ids = ", ".join(map(str, sorted(notices)))
        lines.extend([f"{name} {version}   {package['license']}   [{ids}]",
                      *source_lines(key, checksums), ""])
    lines.append("Notice texts")
    for text, i in texts.items():
        lines.extend(["", f"---------- [{i}] ----------", text])
    lines.extend(["", "Rust Standard Library", ""])
    for name in ["MIT.txt", "Apache-2.0.txt"]:
        lines.append((docs / "licenses" / name).read_text(encoding="utf8"))
    body = (docs / "COPYRIGHT-library.html").read_text(encoding="utf8")
    plain = html.unescape(re.sub(r"<[^>]+>", "", body))
    lines.append(re.sub(r"\n(?: *\n)+", "\n\n", plain))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(("\n".join(lines) + "\n").encode())
    print(f"{len(crates)} Cargo packages, {len(texts)} notice texts, {sha(args.output.read_bytes())}")


if __name__ == "__main__":
    main()
