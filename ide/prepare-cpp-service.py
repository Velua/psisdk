#!/usr/bin/env python3
"""Build the C++ service support pack with the released Wasm compilers.

Only SDK maintainers run this step. The installed psidk and PsiDE need none
of the host programs used to stage these inputs. Supply a Psibase checkout
with the matching Psio and rapidjson, its prepared CMake wasm build directory
(Boost 1.81, OpenSSL 3.0.7 and zlib 1.2.13), WASI SDK 29.0, and the extracted
wasm-toolchain kit. All code and library inputs are content checked before
compilation. The published stream uses zlib 1.2.12.

The command creates a new output directory containing sdk/cpp/service.pack
and sdk/cargo/psidk.json. The matching unchanged compiler programs belong
in sdk/cpp/{clang,wasm-ld}.wasm. Keep the applicable licenses with the kit.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tempfile
import time
import zlib


PSIBASE = "becb3265e6d1c9854b3ae8d80a005c6088356b3d"
PSIO = "c9504032f069cdb49c6d6b7f6cf6a7add4a0413d"
INPUTS = "fbfc7ccd604450c08a24f15409e44c548b726e607ab15cce691d65d16ae32b19"
PACK = "4d2ee5e6d432a2e4e1eb788c631e7444f3c0ff13ba57f48a60c2c7e31cf9521a"
PAYLOAD_BYTES = 200_977_134
TOOLS = {
    "cpp/tools/clang.wasm": "0cda841425f6881dadd5ec6fa08b78b2723ada24899959601f4a2819ddcfdf2f",
    "cpp/tools/wasm-ld.wasm": "259aace4f92e118c9d274b933500f6b35bc7e5a23433bde0eccdfa564060b7c4",
    "binutils/tools/llvm-ar.wasm": "606fdf6cc45c1b3afaed5c0582cb045a27932f86d1d34ae30c9d3d33f62edde0",
}


def digest(data):
    return sha256(data).hexdigest()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def stage(args):
    root = args.checkout
    psio = args.psio or root / "external/psio"
    rapidjson = args.rapidjson or root / "external/rapidjson"
    build = args.wasm_build
    libc = args.wasi_sdk / "share/wasi-sysroot"
    clang = args.wasi_sdk / "lib/clang/21"
    target = Path("sdk")

    def copy(src, dst):
        require(not src.is_symlink() and src.is_file(), "Unexpected input " + str(src))
        if dst.exists():
            require(src.read_bytes() == dst.read_bytes(), "Conflicting input " + str(dst))
        else:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)

    def tree(src, dst):
        require(src.is_dir(), "Missing tree " + str(src))
        for path in sorted(src.rglob("*")):
            if path.is_file():
                copy(path, dst / path.relative_to(src))

    for part in ("common", "service"):
        tree(root / "libraries/psibase" / part / "src", Path("src") / part)
    tree(libc / "include/wasm32-wasip1", target / "include/wasm32-wasip1")
    tree(clang / "include", target / "clang")
    # Platform time.h wraps the WASI header using include_next.
    tree(root / "libraries/psibase/wasm32-psibase", target / "platform")
    tree(root / "libraries/psibase/common/include/psibase", target / "include/psibase")
    tree(rapidjson / "include/rapidjson", target / "include/rapidjson")
    tree(psio / "cpp/include/psio", target / "include/psio")
    copy(psio / "cpp/external/xxhash/xxhash.h", target / "include/xxhash.h")
    tree(build / "boost/boost", target / "include/boost")
    tree(build / "deps/include/openssl", target / "include/openssl")
    for name in ("zlib.h", "zconf.h"):
        copy(build / "deps/include" / name, target / "include" / name)
    for package in sorted((root / "packages").glob("*/*")):
        for directory in ("include", "service/cpp/include"):
            if (package / directory).is_dir():
                tree(package / directory, target / "include")
    for name in ("libz.a", "libcrypto.a"):
        copy(build / "deps/lib" / name, target / "lib" / name)
    copy(clang / "lib/wasm32-unknown-wasip1/libclang_rt.builtins.a", target / "lib/rt.a")
    lib = libc / "lib/wasm32-wasip1"
    copy(lib / "libc++.a", target / "lib/libc++.a")
    for name in ("libc.a", "libc++abi.a"):
        copy(lib / name, Path(name))
    source = {p.as_posix(): digest(p.read_bytes()) for p in Path(".").rglob("*") if p.is_file()}
    actual = digest(json.dumps(source, sort_keys=True, separators=(",", ":")).encode())
    require(actual == INPUTS, f"Wrong sources or dependencies for Psibase {PSIBASE}, Psio {PSIO}: {actual}")


@contextmanager
def compiler_env(kit, jobs, socket_dir):
    # Commands and source paths are relative to the staged directory. The
    # local compiler helper accepts only work within that directory.
    env = {key: value for key, value in os.environ.items() if not key.startswith("WASM_TOOLCHAIN_")}
    env.update(LANG="C", LC_ALL="C", SOURCE_DATE_EPOCH="946684800")
    socket = socket_dir / "s"
    if len(os.fsencode(socket)) >= 103:
        # UNIX socket paths on Darwin cannot exceed 103 bytes.
        yield env
        return
    env.update(WASM_TOOLCHAIN_SOCKET=str(socket), WASM_TOOLCHAIN_JOBS=str(jobs))
    proc = subprocess.Popen([kit / "bin/wasm-toolchain", "serve", socket], env=env)
    try:
        for _ in range(400):
            if socket.is_socket():
                break
            require(proc.poll() is None, "Compiler helper failed to start")
            time.sleep(0.05)
        require(socket.is_socket(), "Compiler helper timed out")
        yield env
    finally:
        proc.terminate()
        proc.wait()


def compile_libraries(kit, jobs, env):
    driver = kit / "bin"
    ar = driver / "llvm-ar"

    def run(*args):
        subprocess.run(args, check=True, env=env)

    # Match libraries/psibase/CMakeLists.txt. Order inside each archive
    # remains fixed, independently of compiler worker scheduling.
    entries = {
        "libpsibase-service-base.a": [
            f"service/{name}.cpp"
            for name in ("arguments", "callInto", "intrinsic", "Service", "Table")
        ],
        "libpsibase-service-verbose-abort.a": ["service/verbose_abort_message.cpp"],
        "libpsibase-service-wasi-polyfill.a": [
            "service/ossl.c", "service/time.c",
            *sorted(p.relative_to("src").as_posix() for p in Path("src/service/wasi-polyfill").glob("*.cpp")),
        ],
        "libc-simple-malloc.a": ["service/simple_malloc.cpp"],
        "libc++abi-replacements.a": ["service/abort_message.cpp"],
        "libpsibase.a": sorted(p.relative_to("src").as_posix() for p in Path("src/common").glob("*.cpp")),
    }
    flags = [
        "--target=wasm32-wasip1", "-msign-ext", "-mnontrapping-fptoint",
        "-mbulk-memory", "-mwide-arithmetic", "-mthread-model", "single",
        "-fno-stack-protector", "-DPSIO_EXCEPTIONS_ENABLED=0", "-DPSIO_HAVE_SIMDJSON=0",
        "-DPSIO_CODEC_ABORT_HANDLER=psibase_psio_codec_abort", "-DCOMPILING_WASM",
        "-Werror=date-time", "-Os", "-nostdinc", "-fdebug-compilation-dir=/sdk",
    ]
    headers = [
        "-isystem", "sdk/platform", "-isystem", "sdk/include/wasm32-wasip1/c++/v1",
        "-isystem", "sdk/clang", "-isystem", "sdk/include/wasm32-wasip1", "-isystem", "sdk/include",
    ]
    Path("obj").mkdir()

    def compile_one(source):
        obj = "obj/" + Path(source).name + ".o"
        cxx = source.endswith(".cpp")
        args = [driver / ("clang++" if cxx else "clang"), *flags]
        if cxx:
            args.extend(["-fno-exceptions", "-std=c++23"])
        if source.startswith("service/"):
            args.append("-DCOMPILING_SERVICE")
        # LLD treats callInto's inline-assembly stack pointer as a function
        # in LLVM bitcode. Compile this one translation unit directly.
        if not source.endswith("callInto.cpp"):
            args.append("-flto=full")
        run(*args, *headers, "-c", "src/" + source, "-o", obj)
        return obj

    replacements = {
        "libc-simple-malloc.a": ("libc.a", "dlmalloc.o"),
        "libc++abi-replacements.a": ("libc++abi.a", "abort_message.cpp.o"),
    }
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        futures = {lib: [pool.submit(compile_one, s) for s in names] for lib, names in entries.items()}
        for lib, units in futures.items():
            objects = [unit.result() for unit in units]
            out = "sdk/lib/" + lib
            if lib in replacements:
                orig, drop = replacements[lib]
                shutil.copyfile(orig, out)
                run(ar, "dD", out, drop)
            run(ar, "rcsD", out, *objects)
            print("Built", lib, flush=True)


def portable(path, data):
    if path == "include/psio/psio.hpp":
        # Drop a workstation-only comment, keeping line numbers intact.
        data = re.sub(rb"// spec and /Users/[^\n]+\n// for the phase-by-phase plan\.\n",
                      b"// spec.\n//\n", data)
    # Upstream WASI SDK contains absolute CI paths in object diagnostics.
    # Preserve offsets in all binary sections.
    data = data.replace(b"/Users/runner/", b"/build/runner/")
    require(not any(marker in data for marker in
                    (b"/Users/", b"Documents/Codex", b"/private/tmp/", b"/.claude/")),
            "Unexpected build path in " + path)
    return data


def package(dest):
    root = Path("sdk")
    files = sorted((p.relative_to(root).as_posix(), p) for p in root.rglob("*") if p.is_file())
    arch = Path("service.pack")
    total = 0
    with arch.open("wb") as target, gzip.GzipFile(
        filename="", fileobj=target, mode="wb", compresslevel=5, mtime=0
    ) as pack:
        for path, p in files:
            require(not p.is_symlink() and not any(x.startswith(".") for x in path.split("/")),
                    "Unexpected header " + path)
            name = path.encode()
            data = portable(path, p.read_bytes())
            total += len(data)
            pack.write(struct.pack("<II", len(name), len(data)) + name + data)
    sha = digest(arch.read_bytes())
    require(total == PAYLOAD_BYTES, f"Unexpected C++ SDK payload: {total} bytes")
    require(sha == PACK, f"Unexpected service.pack SHA-256 {sha} with zlib {zlib.ZLIB_RUNTIME_VERSION}")
    pins = {Path(k).name: v for k, v in TOOLS.items() if k.startswith("cpp/")}
    pins["service.pack"] = sha
    dest.mkdir(parents=True)
    (dest / "sdk/cpp").mkdir(parents=True)
    (dest / "sdk/cargo").mkdir()
    shutil.copyfile(arch, dest / "sdk/cpp/service.pack")
    (dest / "sdk/cargo/psidk.json").write_text(json.dumps(pins, separators=(",", ":")) + "\n")
    print(len(files), "files,", total, "bytes,", sha)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("checkout", "wasm-build", "wasi-sdk", "kit", "destination"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--psio", type=Path)
    parser.add_argument("--rapidjson", type=Path)
    parser.add_argument("-j", "--jobs", type=int, default=2, choices=range(1, 65))
    args = parser.parse_args()
    for key, value in vars(args).items():
        if isinstance(value, Path):
            setattr(args, key, value.resolve())
    require(not args.destination.exists(), "Use an unused output path")
    for key, expected in TOOLS.items():
        require(digest((args.kit / "compilers" / key).read_bytes()) == expected, "Wrong " + key)
    original = Path.cwd()
    with tempfile.TemporaryDirectory(prefix="cpp-") as tmp:
        try:
            root = Path(tmp).resolve()
            (root / "work").mkdir()
            os.chdir(root / "work")
            stage(args)
            with compiler_env(args.kit, args.jobs, root) as env:
                compile_libraries(args.kit, args.jobs, env)
            package(args.destination)
        finally:
            os.chdir(original)


if __name__ == "__main__":
    main()
