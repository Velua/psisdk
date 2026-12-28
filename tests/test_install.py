"""Offline SDK data pack tests. The native installer tests live in native/src/install.rs."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(TOOLS))
import pack
import examples


class TestRelease(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.tmp = Path(work.name)
        self.tree = self.tmp / "tree"
        self.dist = self.tmp / "out"
        for kind in ("cpp", "optimizer", "rust"):
            (self.tree / "notices" / kind).mkdir(parents=True)
        for name in ("doc/vector", "relocation.json", "ide/sdk/cpp/clang.wasm",
                     "ide/sdk/cpp/fs.mjs", "ide/sdk/cpp/wasi.mjs", "ide/sdk/cargo/psidk.json",
                     "ide/sdk/cargo/crates", "ide/sdk/rust/rustc.wasm"):
            self.add(name)
        self.add("ide/sdk/cargo.lock")
        self.add("ide/examples/tickets/pside.lock")
        source = dict(repository=examples.REPOSITORY, commit="1" * 40,
                      fingerprint=examples.fingerprint({"pside.lock": examples.digest(b"fixture")}))
        catalog = [dict(folder="tickets", files=["pside.lock"], source=source)]
        (self.tree / "ide/examples/index.json").write_text(json.dumps(catalog))

    def test_no_pack_on_cache_drift(self):
        self.add("ide/examples/tickets/unreviewed")
        with self.assertRaisesRegex(ValueError, "pinned source"):
            self.assemble()
        self.assertFalse(self.dist.exists())

    def add(self, name):
        path = self.tree / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fixture")

    def assemble(self):
        # The real bootstrap checker needs a fully prepared compiler kit.
        with patch.object(pack.subprocess, "run") as checker, contextlib.redirect_stdout(io.StringIO()):
            pack.package(self.tree, self.dist, None, None)
        checker.assert_called_once_with(["node", "source-setup.mjs", "--check"],
                                        cwd=self.tree / "ide", check=True)

    def record(self):
        return subprocess.run([sys.executable, "-B", TOOLS / "record.py", "v1.0.0", self.dist],
                              capture_output=True, text=True)

    def test_data_only_release(self):
        self.assemble()
        result = self.record()
        self.assertEqual(result.returncode, 0, result.stderr)
        release = json.loads((self.dist / "release.json").read_text())
        self.assertEqual(set(release["packs"]), {"common", "cpp", "rust"})
        for kind, info in release["packs"].items():
            path = self.dist / info["name"]
            self.assertEqual(path.name, f"psisdk-{kind}.tar.xz")
            self.assertEqual(info["sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
            with tarfile.open(path, "r:xz") as tf:
                self.assertEqual(len(tf.getnames()), info["files"])
                self.assertTrue(all(pack.group(name) == kind for name in tf.getnames()))
        self.assertEqual(pack.group("ide/sdk/cargo/psidk.json"), "common")
        self.assertEqual(pack.group("ide/sdk/cpp/fs.mjs"), "common")
        self.assertEqual(pack.group("ide/sdk/cpp/wasi.mjs"), "common")
        self.assertEqual(release["packs"]["cpp"]["files"], 1)
        self.assertEqual(release["packs"]["rust"]["files"], 2)

    def test_separate_terminal_excluded(self):
        for name in ("clpsi", "vault.wasm"):
            self.add("ide/bin/" + name)
        self.assemble()
        archives = list(self.dist.glob("*.tar.xz"))
        self.assertEqual(len(archives), 3)
        for archive in archives:
            with tarfile.open(archive, "r:xz") as tf:
                self.assertFalse(any(name.startswith("ide/bin/") for name in tf.getnames()))

    def test_unexpected_host_artifact(self):
        self.add("ide/bin/other")
        with self.assertRaisesRegex(ValueError, "host artifact"):
            self.assemble()

    def test_symlink_rejected(self):
        (self.tree / "ide/link").symlink_to(self.tree / "doc/vector")
        with self.assertRaisesRegex(ValueError, "symlinks"):
            self.assemble()

    def test_record_rejects_wrong_digest(self):
        self.assemble()
        archive = self.dist / "psisdk-rust.tar.xz"
        data = archive.read_bytes()
        archive.write_bytes(bytes([data[0] ^ 1]) + data[1:])
        self.assertIn("Wrong archive for rust", self.record().stderr)
        self.assertFalse((self.dist / "release.json").exists())


if __name__ == "__main__":
    unittest.main()
