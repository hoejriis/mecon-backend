"""Tests of the test selection of scripts/mutation_cov.py (standard library only, except ControlRunMap).
Run from core/:   python3 -m unittest scripts/test_mutation_cov.py
ControlRunMap needs coverage and pytest (core's venv); it skips without them unless MUTATION_COV_INTEGRATION=1, which
`make check-core` sets so that CI never passes on a skip."""
import io
import os
import pathlib
import sys
import tempfile
import textwrap
import unittest
from contextlib import redirect_stdout
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mutation_cov as mc  # noqa: E402

CMAP = {
    "a.py": {10: {"t::one", "t::two"}, 11: {"t::two"}, 20: {"t::three"}},
    "b.py": {5: {"t::four"}},
}


class Select(unittest.TestCase):
    def test_a_mapped_line_selects_only_its_tests(self):
        self.assertEqual(mc.select_tests(CMAP, [("a.py", 20, 20)]), (["t::three"], None))

    def test_a_multi_line_edit_takes_the_union_and_skips_unexecuted_lines(self):
        # line 12 holds no code (nothing recorded); the lines around it still count
        self.assertEqual(mc.select_tests(CMAP, [("a.py", 10, 12)]), (["t::one", "t::two"], None))
        self.assertEqual(mc.select_tests(CMAP, [("a.py", 11, 20)]), (["t::three", "t::two"], None))

    def test_several_edits_take_the_union(self):
        self.assertEqual(mc.select_tests(CMAP, [("a.py", 20, 20), ("b.py", 5, 5)]), (["t::four", "t::three"], None))

    def test_an_unmapped_line_falls_back_and_says_so(self):
        tests, note = mc.select_tests(CMAP, [("a.py", 30, 30)])
        self.assertIsNone(tests)
        self.assertEqual(note, "fallback: no coverage for a.py:30")
        tests, note = mc.select_tests(CMAP, [("a.py", 30, 32)])
        self.assertEqual(note, "fallback: no coverage for a.py:30-32")

    def test_one_unmapped_edit_among_mapped_ones_falls_back_whole(self):
        tests, note = mc.select_tests(CMAP, [("a.py", 20, 20), ("b.py", 99, 99)])
        self.assertIsNone(tests)
        self.assertIn("b.py:99", note)

    def test_an_unknown_file_or_an_edit_outside_the_source_falls_back(self):
        self.assertIsNone(mc.select_tests(CMAP, [("c.py", 1, 1)])[0])
        self.assertIsNone(mc.select_tests(CMAP, [(mc.rel_key("../../tests/helpers.py"), 1, 1)])[0])

    def test_no_map_falls_back(self):
        self.assertEqual(mc.select_tests(None, [("a.py", 10, 10)]), (None, "fallback: no coverage map"))


class Locate(unittest.TestCase):
    def test_lines_of_an_edit(self):
        text = "a\nb\nc d\ne\n"
        self.assertEqual(mc.locate(text, "b"), (2, 2))
        self.assertEqual(mc.locate(text, "b\nc d\ne"), (2, 4))
        self.assertEqual(mc.locate(text, "c d\n"), (3, 4))  # a trailing newline reaches the next line: harmless, wider


class Flag(unittest.TestCase):
    def test_flag_and_env(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MUTATION_ALL_TESTS", None)
            self.assertEqual(mc.all_tests_wanted(["c1", "--count"]), (["c1", "--count"], False))
            self.assertEqual(mc.all_tests_wanted(["--all-tests", "c1"]), (["c1"], True))
            os.environ["MUTATION_ALL_TESTS"] = "1"
            self.assertTrue(mc.all_tests_wanted(["c1"])[1])
            os.environ["MUTATION_ALL_TESTS"] = "0"
            self.assertFalse(mc.all_tests_wanted(["c1"])[1])


class Describe(unittest.TestCase):
    def test_names_the_count_and_the_first_few(self):
        self.assertEqual(mc.describe(["a"]), "1 test: a")
        self.assertEqual(mc.describe(["a", "b", "c", "d"]), "4 tests: a, b, c, ...")
        self.assertIn("all tests", mc.describe(None))


class Settle(unittest.TestCase):
    def test_a_narrowed_survivor_that_dies_on_rerun_is_killed_with_the_note(self):
        calls = []
        self.assertEqual(mc.settle(True, 0, lambda: calls.append(1) or 1), (True, "on re-run", 1))
        self.assertEqual(len(calls), 1)

    def test_a_narrowed_survivor_that_survives_the_rerun_is_a_survivor(self):
        self.assertEqual(mc.settle(True, 0, lambda: 0), (False, "", 0))

    def test_a_survivor_of_the_old_selection_is_not_rerun(self):
        def boom():
            raise AssertionError("re-run")
        self.assertEqual(mc.settle(False, 0, boom), (False, "", 0))

    def test_a_kill_is_never_rerun(self):
        def boom():
            raise AssertionError("re-run")
        self.assertEqual(mc.settle(True, 1, boom), (True, "", 1))
        self.assertEqual(mc.settle(False, 1, boom), (True, "", 1))

def _have(mod):
    try:
        __import__(mod)
        return True
    except ImportError:
        return False


@unittest.skipUnless((_have("coverage") and _have("pytest")) or os.environ.get("MUTATION_COV_INTEGRATION") == "1",
                     "needs coverage and pytest (core's venv)")
class ControlRunMap(unittest.TestCase):
    """The control run's map, on a tiny project: a line three tests reach lists all three."""

    def test_a_line_reached_by_several_tests_lists_every_one_even_under_the_sysmon_core(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "m.py").write_text("def f(x):\n    return x + 1\n")
            (root / "test_m.py").write_text(textwrap.dedent("""\
                import sys
                sys.path.insert(0, "src")
                from m import f
                def test_a():
                    assert f(1) == 2
                def test_b():
                    assert f(2) == 3
                def test_c():
                    assert f(3) == 4
                """))
            # sysmon asked for from outside: the plugin must still record every test
            with mock.patch.dict(os.environ, {"COVERAGE_CORE": "sysmon"}):
                code, out, cmap, why = mc.control_run(root, root / "src", ["test_m.py"], 120, tmp)
            self.assertEqual(code, 0, out)
            self.assertIsNone(why)
            self.assertEqual(cmap["m.py"][2], {"test_m.py::test_a", "test_m.py::test_b", "test_m.py::test_c"})


if __name__ == "__main__":
    unittest.main()
