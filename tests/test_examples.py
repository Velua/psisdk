"""The toolchain contains starters. Projects own their deployment and test data."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

tools = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(tools))
from pack import check_platform
from simulator.prepare import stage_tickets


class SeparateApplications(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.editor = self.root / "ide"
        self.index = self.editor / "examples/index.json"
        self.index.parent.mkdir(parents=True)
        self.index.write_text("[]")

    def test_platform_templates(self):
        for name in ("rust", "cpp", "react", "skills"):
            (self.editor / "templates" / name).mkdir(parents=True)
        check_platform(self.editor)
        (self.editor / "templates/example").mkdir()
        with self.assertRaisesRegex(ValueError, "Unexpected SDK template"):
            check_platform(self.editor)

    def test_extra_checkout_never_packaged(self):
        (self.index.parent / "example").mkdir()
        with self.assertRaisesRegex(ValueError, "own repositories"):
            check_platform(self.editor)

    def test_rejects_hidden_application_dependencies(self):
        for name in ("sdk/nft.wasm", "sdk/cargo/targets.json", "sdk/test-chain.wasm",
                     "sdk/store/deps.json", "git-clients.lock.json", "test-funding.mjs"):
            with self.subTest(name=name):
                path = self.editor / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("unexpected")
                with self.assertRaisesRegex(ValueError, "out of SDK"):
                    check_platform(self.editor)
                path.unlink()

    def handle(self, folder):
        return subprocess.check_output(["node", tools / "handles.mjs", "--folder", folder],
                                       text=True, stderr=subprocess.PIPE).strip()

    def test_fixture_reads_only_the_separately_pinned_source(self):
        release = self.root / "release"
        source = release / "source"
        kit = self.root / "kit"
        kit.mkdir()
        (source / "tests").mkdir(parents=True)
        for name in ("chain.json", "branch.chain.json"):
            (source / "tests" / name).write_text("[]")
        (release / "server").mkdir()
        (release / "server/tickets.schema.json").write_text("{}")
        pin = self.handle(source)
        stage_tickets(kit, release, pin)
        self.assertEqual((kit / "chain.json").read_text(), "[]")
        self.assertEqual(json.loads((kit / "tickets.json").read_bytes())["schema"], {})
        (source / "tests/chain.json").write_text("[1]")
        with self.assertRaisesRegex(ValueError, "differs from the reviewed fixture"):
            stage_tickets(kit, release, pin)
        self.assertEqual((kit / "chain.json").read_text(), "[]")

    def test_rejects_symlink(self):
        (self.index.parent / "link").symlink_to("index.json")
        with self.assertRaises(subprocess.CalledProcessError):
            self.handle(self.index.parent)


if __name__ == "__main__":
    unittest.main()
