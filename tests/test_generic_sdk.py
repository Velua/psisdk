"""Prove that app modules and guest library pins do not leak across profiles."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import json
import sys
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
        self.outside = "/deps/libserde-0123456789abcdef.rlib"
        self.files = {
            self.guest: self.old,
            "/deps/libpsibase_service-1234.rlib": b"guest service layer",
            self.outside: b"keep me",
            "/deps/libtokens_client_api-deadbabe.rlib": b"provider",
            "/work/Cargo.toml": b'[workspace]\nmembers=["example"]\n[workspace.package]\nversion="1.2.3"\n[workspace.dependencies]\n',
            "/work/application.rs": b"local source",
        }
        # A donor holds one file of each library of Psibase; a module is a .wasm.
        for crate in generic.PLATFORM_CRATES - generic.FIRST_GUESTS:
            module = crate.endswith(("_derive", "psio_macros", "psio_pql_macros"))
            name = "%s-0123456789abcdef.wasm" % crate if module else "lib%s-0123456789abcdef.rlib" % crate
            self.files["/deps/" + name] = ("library of Psibase: " + crate).encode()
        generic.RECUT = False

    def tearDown(self):
        generic.RECUT = False

    def load(self, key):
        if key == generic.GRAPH:
            return generic.pretty(dict(
                files=[dict(path=path, sha256=generic.digest(data), size=len(data))
                       for path, data in self.files.items()],
                bindings={"tokens_client_api":[], "psibase":[], "psio":[]},
                libraryProfiles={"tokens_client_api": {}, "psibase_service":{}, "psibase_client_plugin":{}},
                packageManifestSha256="", crates={"app": {}}))
        return {generic.BLOBS + generic.digest(b): b for b in self.files.values()}[key]

    def test_clean_graph(self):
        graph, blobs = generic.graph_inputs(self.load)
        graph = json.loads(graph)
        self.assertEqual(list(graph["bindings"]), [])
        self.assertEqual(list(graph["libraryProfiles"]), [])
        self.assertNotIn("crates", graph)
        self.assertNotIn("packageManifestSha256", graph)
        self.assertEqual(graph["workspace"]["package"], {"version":"1.2.3"})
        self.assertEqual([f["path"] for f in graph["files"]],
                         [self.outside, "/work/Cargo.toml"])
        self.assertNotIn(self.old, blobs.values())
        self.assertNotIn(b"guest service layer", blobs.values())
        self.assertNotIn(b"example", b"".join(blobs.values()))
        for name in (b"libpsibase", b"libpsio", b"psio_macros", b"psibase_macros_derive"):
            self.assertNotIn(name, generic.pretty(graph))
        self.assertFalse([b for b in blobs.values() if b.startswith(b"library of Psibase")])

    def test_guest_bytes_never_affect_compiler_identity(self):
        original = generic.graph_inputs(self.load)
        self.files[self.guest] = b"another platform"
        self.files["/deps/libpsibase_service-1234.rlib"] = b"another service layer"
        self.files["/deps/libpsio-0123456789abcdef.rlib"] = b"another psio"
        self.files["/deps/psio_macros-0123456789abcdef.wasm"] = b"another module"
        self.assertEqual(original, generic.graph_inputs(self.load))

    def test_donor_requires_every_library_of_psibase(self):
        for path in (self.guest, "/deps/libpsio-0123456789abcdef.rlib",
                     "/deps/psibase_macros_derive-0123456789abcdef.wasm"):
            kept = self.files.pop(path)
            with self.assertRaisesRegex(ValueError, "Unexpected platform library set"):
                generic.graph_inputs(self.load)
            self.files[path] = kept

    def test_the_plugin_library_leaves_with_the_rest(self):
        graph, blobs = generic.graph_inputs(self.load)
        self.assertNotIn(b"library of Psibase: psibase_client_plugin", blobs.values())
        self.assertNotIn(b"libpsibase_client_plugin", graph)

    def test_a_generic_installation_has_given_up_the_first_two(self):
        generic.RECUT = True
        with self.assertRaisesRegex(ValueError, "Unexpected platform library set"):
            generic.graph_inputs(self.load)
        self.files.pop(self.guest)
        self.files.pop("/deps/libpsibase_service-1234.rlib")
        graph, blobs = generic.graph_inputs(self.load)
        self.assertEqual([f["path"] for f in json.loads(graph)["files"]],
                         [self.outside, "/work/Cargo.toml"])


if __name__ == "__main__":
    unittest.main()
