"""Tests of the facade's test narrowing in scripts/mutation_narrow.py (standard library only; the shared selection in
core/scripts/mutation_cov.py has its own tests in core).
Run from reader-backend/:   python3 -m unittest scripts/test_mutation_narrow.py"""
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mutation_narrow as mn  # noqa: E402

CMAP = {
    "app.py": {10: {"tests/test_a.py::one", "tests/test_pm.py::two"}, 20: {"tests/test_app_test.py::three"}},
    "app_test/control.py": {5: {"tests/test_app_test.py::four"}},
}
PM = ["tests/test_pm.py"]
APP_TEST = ["tests/test_app_test.py"]


class Inside(unittest.TestCase):
    def test_file_node_and_directory_entries(self):
        self.assertTrue(mn.inside("tests/t.py::x", "tests/t.py"))
        self.assertTrue(mn.inside("tests/t.py::x", "tests/t.py::x"))
        self.assertTrue(mn.inside("tests/sub/t.py::x", "tests/sub/"))
        self.assertTrue(mn.inside("tests/sub/t.py::x", "tests/sub"))

    def test_a_longer_file_name_is_not_inside_a_shorter_one(self):
        self.assertFalse(mn.inside("tests/test_pm_more.py::x", "tests/test_pm.py"))
        self.assertFalse(mn.inside("tests/test_pm.py::x", "tests/test_pm.py::y"))
        self.assertFalse(mn.inside("tests/test_pm.py::x", "tests/test_pm.py::x2"))
        self.assertFalse(mn.inside("tests/test_pm.py::x2", "tests/test_pm.py::x"))
        self.assertFalse(mn.inside("tests/sub2/t.py::x", "tests/sub"))


class Narrow(unittest.TestCase):
    def test_a_group_mutant_keeps_only_the_mapped_tests_inside_its_group(self):
        self.assertEqual(mn.narrow(CMAP, [("app.py", 10, 10)], PM), (["tests/test_pm.py::two"], None))

    def test_the_whole_suite_drops_the_ignored_tests(self):
        self.assertEqual(mn.narrow(CMAP, [("app.py", 10, 20)], (), APP_TEST),
                         (["tests/test_a.py::one", "tests/test_pm.py::two"], None))

    def test_an_unmapped_line_falls_back_and_says_so(self):
        self.assertEqual(mn.narrow(CMAP, [("app.py", 99, 99)], PM), (None, "fallback: no coverage for app.py:99"))

    def test_no_map_falls_back(self):
        self.assertEqual(mn.narrow(None, [("app.py", 10, 10)], PM), (None, "fallback: no coverage map"))

    def test_mapped_tests_all_outside_the_old_selection_fall_back(self):
        tests, note = mn.narrow(CMAP, [("app.py", 20, 20)], PM)
        self.assertIsNone(tests)
        self.assertEqual(note, "fallback: no mapped test is inside the mutant's old selection")
        tests, note = mn.narrow(CMAP, [("app_test/control.py", 5, 5)], (), APP_TEST)
        self.assertIsNone(tests)
        self.assertIn("old selection", note)

    def test_one_unmapped_edit_among_mapped_ones_falls_back_whole(self):
        self.assertIsNone(mn.narrow(CMAP, [("app.py", 10, 10), ("app.py", 99, 99)], PM)[0])


class Locations(unittest.TestCase):
    def test_lines_of_each_edit(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / "m.py").write_text("a\nb\nc\nd\n")
            self.assertEqual(mn.locations_of(d, "m.py", [("b", "x"), ("c\nd", "y")]),
                             ([("m.py", 2, 2), ("m.py", 3, 4)], None))

    def test_a_pattern_not_found_once_falls_back(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / "m.py").write_text("a\na\nb\n")
            for old in ("a", "zzz"):
                locs, note = mn.locations_of(d, "m.py", [(old, "x")])
                self.assertIsNone(locs)
                self.assertEqual(note, "fallback: the text to replace is not found once in m.py")


class Settle(unittest.TestCase):
    """The survivor re-run, as the facade's run uses it: a mutant that survives its narrowed tests runs the old selection."""

    def test_a_narrowed_survivor_is_rerun_on_the_old_selection_and_may_die_there(self):
        runs = []
        self.assertEqual(mn.mutation_cov.settle(True, 0, lambda: runs.append("old") or 1), (True, "on re-run", 1))
        self.assertEqual(runs, ["old"])

    def test_a_narrowed_survivor_that_survives_the_rerun_is_a_survivor(self):
        self.assertEqual(mn.mutation_cov.settle(True, 0, lambda: 0), (False, "", 0))

    def test_a_mutant_on_its_old_selection_is_not_rerun_and_a_kill_never_is(self):
        def boom():
            raise AssertionError("re-run")
        self.assertEqual(mn.mutation_cov.settle(False, 0, boom), (False, "", 0))
        self.assertEqual(mn.mutation_cov.settle(True, 1, boom), (True, "", 1))

    def test_the_survivor_report_names_the_tests_run(self):
        self.assertEqual(mn.mutation_cov.describe(["t::a", "t::b"]), "2 tests: t::a, t::b")
        self.assertEqual(mn.mutation_cov.describe(None), "all tests of the selection")


if __name__ == "__main__":
    unittest.main()
