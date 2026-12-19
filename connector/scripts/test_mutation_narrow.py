"""Tests of the test narrowing in scripts/mutation.py: which tests a mutant runs, and the verdict (standard library only).
Run from connector/:   python3 -m unittest scripts/test_mutation_narrow.py"""
import importlib.util
import pathlib
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("connector_mutation", HERE / "mutation.py")
mut = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mut)

FAILED = "FAILED tests/test_x.py::test_y - AssertionError\n1 failed"


class Judge(unittest.TestCase):
    def test_a_narrowed_failure_kills_without_a_re_run(self):
        def rerun():
            raise AssertionError("a kill on the narrowed tests needs no re-run")
        self.assertEqual(mut.judge(True, 1, FAILED, rerun), ("killed", FAILED, ""))

    def test_a_narrowed_survivor_is_run_on_the_old_selection_and_killed_there(self):
        calls = []

        def rerun():
            calls.append(1)
            return 1, FAILED
        self.assertEqual(mut.judge(True, 0, "1 passed", rerun), ("killed", FAILED, "on re-run"))
        self.assertEqual(len(calls), 1)

    def test_a_narrowed_survivor_that_the_old_selection_also_passes_survives(self):
        self.assertEqual(mut.judge(True, 0, "1 passed", lambda: (0, "9 passed"))[0], "survived")

    def test_a_survivor_on_the_old_selection_is_not_run_again(self):
        def rerun():
            raise AssertionError("the old selection is never re-run")
        self.assertEqual(mut.judge(False, 0, "9 passed", rerun)[0], "survived")

    def test_a_failure_with_no_named_test_is_no_verdict_and_not_re_run(self):
        def rerun():
            raise AssertionError("no re-run")
        self.assertEqual(mut.judge(True, 2, "collection error", rerun)[0], "noverdict")
        self.assertEqual(mut.judge(False, -1, "timeout", rerun)[0], "noverdict")

    def test_a_re_run_that_crashes_is_no_verdict(self):
        self.assertEqual(mut.judge(True, 0, "ok", lambda: (-1, "timeout"))[0], "noverdict")


class Select(unittest.TestCase):
    def setUp(self):
        self.old = "            elif n > CONSOLE_MAX_LINE:"
        text = (mut.SRC / "framing.py").read_text("utf-8")
        self.line = mut.mutation_cov.locate(text, self.old)[0]
        self.mutant = ("t1", "x", "framing.py", [(self.old, "            elif False:")])

    def test_a_mapped_line_selects_its_tests(self):
        cmap = {"framing.py": {self.line: {"tests/test_a.py::one", "tests/test_b.py::two"}}}
        tests, note = mut.mutant_tests(self.mutant, cmap, None)
        self.assertEqual((tests, note), (["tests/test_a.py::one", "tests/test_b.py::two"], None))

    def test_a_line_with_no_map_entry_falls_back_and_says_so(self):
        tests, note = mut.mutant_tests(self.mutant, {"framing.py": {}}, None)
        self.assertIsNone(tests)
        self.assertEqual(note, f"fallback: no coverage for framing.py:{self.line}")
        self.assertEqual(mut.mutant_tests(self.mutant, {}, None)[0], None)

    def test_no_map_at_all_falls_back(self):
        self.assertEqual(mut.mutant_tests(self.mutant, None, None), (None, "fallback: no coverage map"))

    def test_a_hold_mutant_keeps_to_its_own_test_files(self):
        cmap = {"framing.py": {self.line: {"tests/test_a.py::one", "tests/test_b.py::two"}}}
        self.assertEqual(mut.mutant_tests(self.mutant, cmap, ["tests/test_b.py"]), (["tests/test_b.py::two"], None))
        tests, note = mut.mutant_tests(self.mutant, cmap, ["tests/test_c.py"])
        self.assertIsNone(tests)
        self.assertIn("own test files", note)

    def test_every_edit_is_located_and_one_unmapped_edit_falls_back_whole(self):
        other = "        self._done = (xid, count)\n        self._reset()"
        text = (mut.SRC / "framing.py").read_text("utf-8")
        line2 = mut.mutation_cov.locate(text, other)[0]
        m = ("t3", "x", "framing.py", [(self.old, "a"), (other, "b")])
        cmap = {"framing.py": {self.line: {"tests/t.py::one"}, line2: {"tests/t.py::two"}}}
        self.assertEqual(mut.mutant_tests(m, cmap, None), (["tests/t.py::one", "tests/t.py::two"], None))
        tests, note = mut.mutant_tests(m, {"framing.py": {self.line: {"tests/t.py::one"}}}, None)
        self.assertIsNone(tests)
        self.assertIn("no coverage for framing.py", note)

    def test_an_edit_text_not_found_once_falls_back(self):
        m = ("t2", "x", "framing.py", [("text that is not in the file at all", "y")])
        tests, note = mut.mutant_tests(m, {"framing.py": {1: {"t"}}}, None)
        self.assertIsNone(tests)
        self.assertIn("not found once", note)


class Always(unittest.TestCase):
    def test_the_shared_helper_selects_every_mutant(self):
        self.assertIn("core/scripts/mutation_cov.py", mut.ALWAYS)


if __name__ == "__main__":
    unittest.main()
