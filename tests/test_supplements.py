"""The plugin runtime and the libraries compiled with it move together."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import unittest

spec = spec_from_file_location("units", Path(__file__).resolve().parents[1] / "tools/extend-units.py")
units = module_from_spec(spec)
spec.loader.exec_module(units)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.names = set(units.CLIENT_SET)
        self.old = {name: ["lib" + name + "-0000000000000000.rlib"] for name in self.names}
        self.choices = {name: [{"filename": "lib" + name + "-1111111111111111.rlib"}]
                        for name in self.names}
        self.entries = {"/deps/" + file: {} for name in self.names for file in
                        (self.old[name][0], self.choices[name][0]["filename"])}
        self.externs = {name: self.old[name][0] for name in self.names}
        self.externs["local"] = "@local"
        self.graph = {"crates": {"consumer": {"externs": self.externs}}}

    def replace(self):
        units.replace_clients(self.graph, self.entries, self.old, self.choices, self.names)

    def test_each_prelinked_consumer_is_required(self):
        for name in units.CLIENT_SET[1:]:
            with self.subTest(name=name):
                self.names.remove(name)
                with self.assertRaisesRegex(ValueError, "Rebuild all runtime consumers"):
                    self.replace()
                self.names.add(name)

    def test_no_superseded_files_or_edges(self):
        self.replace()
        self.assertEqual(len(self.entries), len(self.names))
        for name in self.names:
            self.assertEqual(self.externs[name], self.choices[name][0]["filename"])
            self.assertIn("/deps/" + self.externs[name], self.entries)
        self.assertEqual(self.externs["local"], "@local")

    def test_unlisted_second_runtime_rejected(self):
        self.entries["/deps/libpsibase_client_plugin-2222222222222222.rlib"] = {}
        with self.assertRaisesRegex(ValueError, "Conflicting client library"):
            self.replace()


if __name__ == "__main__":
    unittest.main()
