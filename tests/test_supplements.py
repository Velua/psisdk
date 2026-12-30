"""A prepared graph contains one client runtime and no application recipes."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import json
import tempfile
import unittest

spec = spec_from_file_location("units", Path(__file__).resolve().parents[1] / "tools/extend-units.py")
units = module_from_spec(spec)
spec.loader.exec_module(units)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.old = "libpsibase_client_plugin-0000000000000000.rlib"
        self.new = "libpsibase_client_plugin-1111111111111111.rlib"
        self.entries = {"/deps/" + file: {} for file in (self.old, self.new)}
        self.original = {units.RUNTIME: [self.old]}
        self.bindings = {units.RUNTIME: [{"filename": self.new}]}

    def replace(self):
        units.replace_runtime(self.entries, self.original, self.bindings, {units.RUNTIME})

    def test_replaces_only_runtime(self):
        self.replace()
        self.assertEqual(list(self.entries), ["/deps/" + self.new])

    def test_unlisted_second_runtime_rejected(self):
        self.entries["/deps/libpsibase_client_plugin-2222222222222222.rlib"] = {}
        with self.assertRaisesRegex(ValueError, "Conflicting client runtime"):
            self.replace()

    def test_ambiguous_runtime_rejected(self):
        self.bindings[units.RUNTIME].append({"filename": self.old})
        with self.assertRaisesRegex(ValueError, "Expected one client runtime"):
            self.replace()

    def test_no_embedded_projects(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "base.json"
            for graph in [{"crates":{}}, {"files":[{"path":"/work/kit/fixture.z"}]}]:
                file.write_text(json.dumps(graph))
                with self.assertRaisesRegex(ValueError,"without project recipes"):
                    units.assemble(file, Path(tmp), [])


if __name__ == "__main__":
    unittest.main()
