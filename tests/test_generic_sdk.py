"""Prove that app modules and guest library pins do not leak across profiles."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import json
import sys
import tempfile
import unittest

tools = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(tools))
spec = spec_from_file_location("generic", tools / "generic-sdk.py")
generic = module_from_spec(spec)
spec.loader.exec_module(generic)


class GenericTests(unittest.TestCase):
    def setUp(self):
        self.guest = "/deps/libpsibase.rlib"
        self.old = b"platform and app interfaces"
        self.files = {
            self.guest: self.old,
            "/deps/libpsio.rlib": b"keep me",
            "/deps/libtokens_client_api-deadbabe.rlib": b"provider",
            "/work/Cargo.toml": b'[workspace]\nmembers=["example"]\n[workspace.package]\nversion="1.2.3"\n[workspace.dependencies]\n',
            "/work/application.rs": b"local source",
        }

    def load(self, key):
        if key == generic.GRAPH:
            return generic.pretty(dict(
                files=[dict(path=path, sha256=generic.digest(data), size=len(data))
                       for path, data in self.files.items()],
                bindings={"tokens_client_api":[]}, libraryProfiles={"tokens_client_api": {}},
                packageManifestSha256="", crates={"app": {}}))
        return {generic.BLOBS + generic.digest(b): b for b in self.files.values()}[key]

    def test_clean_graph(self):
        graph, blobs, changed = generic.graph_inputs(self.load, {})
        graph = json.loads(graph)
        self.assertEqual(list(graph["bindings"]), [])
        self.assertEqual(list(graph["libraryProfiles"]), [])
        self.assertNotIn("crates", graph)
        self.assertNotIn("packageManifestSha256", graph)
        self.assertEqual(graph["workspace"]["package"], {"version":"1.2.3"})
        self.assertEqual([f["path"] for f in graph["files"]],
                         [self.guest, "/deps/libpsio.rlib", "/work/Cargo.toml"])
        self.assertIn(self.old, blobs.values())
        self.assertNotIn(b"example", b"".join(blobs.values()))
        self.assertEqual(changed, {})

    def test_guest_replaces_entire_blob_and_marks_prefetch_change(self):
        new = b"platform"
        graph, blobs, changed = generic.graph_inputs(self.load, {self.guest:new})
        self.assertEqual(changed, {generic.digest(self.old): generic.digest(new)})
        self.assertNotIn(self.old, blobs.values())
        self.assertEqual(json.loads(graph)["files"][0],
                         dict(path=self.guest, size=len(new), sha256=generic.digest(new)))

    def test_guest_must_be_a_known_target(self):
        with self.assertRaisesRegex(ValueError, "missing in the input"):
            generic.graph_inputs(self.load, {"/deps/foreign.rlib": b"unknown"})

    def test_guest_must_match_reviewed_bytes(self):
        self.assertEqual(generic.guest_inputs(None), {})
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "libpsibase.rlib").write_bytes(self.old)
            with self.assertRaisesRegex(ValueError, "differs from the reviewed pin"):
                generic.guest_inputs(Path(tmp))


if __name__ == "__main__":
    unittest.main()
