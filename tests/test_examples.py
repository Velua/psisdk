"""Check the release maintainer's example restore without network access."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import examples


class PinnedExample(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.repo = root / "upstream"
        self.repo.mkdir()
        self.editor = root / "ide"
        self.cache = self.editor / "examples/tickets"
        self.index = self.editor / "examples/index.json"
        self.index.parent.mkdir(parents=True)
        self.index.write_text('[{"folder":"tickets"}]')
        (self.editor / "sdk").mkdir()
        (self.editor / "sdk/cargo.lock").write_bytes(b"locked")
        (root / "native").mkdir()
        (root / "native/ide-hashes.json").write_text('{}')
        (root / "tools").mkdir()
        (root / "tools/pack_units.py").write_text('BASE_SHA = "' + '0' * 64 + '"\n')
        self.git("init", "-q")
        (self.repo / "pside.lock").write_bytes(b"locked")
        (self.repo / "README.md").write_bytes(b"first\n")
        self.commit = self.commit_files()
        with patch.object(examples, "ROOT", root):
            examples.restore(self.editor, self.repo, self.commit)

    def git(self, *args):
        return subprocess.check_output(["git", "-C", self.repo, "-c", "user.name=Fixture",
                                        "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
                                        "-c", "core.autocrlf=false", *args])

    def commit_files(self):
        self.git("add", ".")
        self.git("commit", "-qm", "snapshot")
        return self.git("rev-parse", "HEAD").decode().strip()

    def test_immutable_snapshot_and_disconnected_restore(self):
        (self.repo / "README.md").write_bytes(b"second\n")
        self.commit_files()
        (self.repo / "README.md").write_bytes(b"uncommitted")
        shutil.rmtree(self.cache)
        examples.restore(self.editor, self.repo)
        self.assertEqual((self.cache / "README.md").read_bytes(), b"first\n")
        self.assertEqual(json.loads(self.index.read_bytes())[0]["source"]["commit"], self.commit)
        with patch.object(examples, "read_source", side_effect=AssertionError("fetched twice")):
            examples.restore(self.editor)

    def test_cache_drift_never_overwrites_user_changes(self):
        for name in ("unexpected", "README.md"):
            file = self.cache / name
            file.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "pinned source"):
                examples.restore(self.editor, self.repo)
            self.assertEqual(file.read_bytes(), b"changed")
            file.unlink()

    def test_rejects_moving_refs_and_incompatible_lock(self):
        shutil.rmtree(self.cache)
        with self.assertRaisesRegex(ValueError, "full commit"):
            examples.restore(self.editor, self.repo, "HEAD")
        (self.editor / "sdk/cargo.lock").write_bytes(b"other")
        with self.assertRaisesRegex(ValueError, "Different SDK"):
            examples.restore(self.editor, self.repo)
        self.assertFalse(self.cache.exists())

    def test_rejects_symlink(self):
        (self.repo / "link").symlink_to("README.md")
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            examples.snapshot(self.repo, self.commit_files())


if __name__ == "__main__":
    unittest.main()
