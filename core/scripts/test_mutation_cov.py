"""Tests of the test selection of scripts/mutation_cov.py (standard library only, except ControlRunMap).
Run from core/:   python3 -m unittest scripts/test_mutation_cov.py
ControlRunMap needs coverage and pytest (core's venv); it skips without them unless MUTATION_COV_INTEGRATION=1, which
`make check-core` sets so that CI never passes on a skip."""
import importlib.util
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


class ImportTime(unittest.TestCase):
    """An edit on a line that ran only at import time takes the tests that run the same file (Issue #332)."""

    def cmap(self):
        c = mc.CovMap({"a.py": {10: {"t::one", "t::two"}, 20: {"t::three"}}, "data.py": {}})
        c.imported = {"a.py": {1, 2, 3}, "data.py": {1, 2}}
        return c

    def test_an_import_time_line_takes_every_test_that_runs_its_file(self):
        self.assertEqual(mc.select_tests(self.cmap(), [("a.py", 2, 2)]), (["t::one", "t::three", "t::two"], None))

    def test_a_line_that_no_test_and_no_import_ran_still_falls_back(self):
        tests, note = mc.select_tests(self.cmap(), [("a.py", 5, 5)])
        self.assertEqual((tests, note), (None, "fallback: no coverage for a.py:5"))

    def test_a_file_no_test_runs_a_line_of_keeps_the_fallback(self):
        # a module of data only: its import-time lines name no test, so there is nothing to narrow to
        self.assertIsNone(mc.select_tests(self.cmap(), [("data.py", 1, 1)])[0])

    def test_a_per_test_line_wins_over_the_file_set(self):
        self.assertEqual(mc.select_tests(self.cmap(), [("a.py", 20, 20)]), (["t::three"], None))

    def test_one_import_time_edit_among_mapped_ones_joins_the_union(self):
        self.assertEqual(mc.select_tests(self.cmap(), [("a.py", 20, 20), ("a.py", 1, 1)])[0], ["t::one", "t::three", "t::two"])

    def test_a_plain_dict_map_has_no_import_lines(self):
        self.assertIsNone(mc.select_tests({"a.py": {10: {"t"}}}, [("a.py", 1, 1)])[0])


class StatementLines(unittest.TestCase):
    TEXT = textwrap.dedent("""\
        X = 1
        SQL = \"\"\"
        CREATE TABLE t (
            a INTEGER
        );
        \"\"\"


        @deco(
            1)
        def f(a,
              b=2):
            y = (a +
                 b)
            return y
        """)

    def test_a_line_inside_a_multi_line_statement_looks_up_its_first_line(self):
        self.assertEqual(mc.statement_lines(self.TEXT, 3, 4), [2, 3, 4])
        self.assertIn(2, mc.statement_lines(self.TEXT, 4, 4))

    def test_a_decorator_and_a_header_line_look_up_the_def_and_the_decorator(self):
        got = mc.statement_lines(self.TEXT, 12, 12)  # the second line of the signature
        self.assertIn(11, got)
        self.assertIn(9, got)

    def test_a_body_line_does_not_look_up_the_def(self):
        got = mc.statement_lines(self.TEXT, 14, 14)  # the continuation of `y = (a + b)`
        self.assertIn(13, got)
        self.assertNotIn(11, got)

    def test_text_that_does_not_parse_gives_the_lines_alone(self):
        self.assertEqual(mc.statement_lines("def (:\n", 1, 1), [1])

    def test_the_continuation_of_a_statement_is_selected_through_its_first_line(self):
        cmap = {"a.py": {2: {"t::sql"}}}
        loc = ("a.py", 4, 4, mc.statement_lines(self.TEXT, 4, 4))
        self.assertEqual(mc.select_tests(cmap, [loc]), (["t::sql"], None))
        self.assertIsNone(mc.select_tests(cmap, [("a.py", 4, 4)])[0])  # without the lookup it falls back


class Locate(unittest.TestCase):
    def test_lines_of_an_edit(self):
        text = "a\nb\nc d\ne\n"
        self.assertEqual(mc.locate(text, "b"), (2, 2))
        self.assertEqual(mc.locate(text, "b\nc d\ne"), (2, 4))
        self.assertEqual(mc.locate(text, "c d\n"), (3, 4))  # a trailing newline reaches the next line: harmless, wider

    def test_with_the_new_text_the_unchanged_lines_around_the_edit_are_left_out(self):
        text = "x\ndef f():\n    if bad():\n        return 1\n    return 2\n"
        old = "def f():\n    if bad():\n        return 1\n"
        self.assertEqual(mc.locate(text, old), (2, 5))
        self.assertEqual(mc.locate(text, old, old.replace("bad()", "False")), (3, 3))
        self.assertEqual(mc.locate(text, old, "def f():\n"), (3, 4))  # removed lines are changed lines
        self.assertEqual(mc.locate(text, "bad()", "False"), (3, 3))  # a text that starts inside a line

    def test_two_changed_lines_keep_the_lines_between_them(self):
        self.assertEqual(mc.locate("a\nb\nc\nd\n", "a\nb\nc\nd", "a\nB\nc\nD"), (2, 4))

    def test_an_edit_that_only_adds_lines_keeps_its_whole_span(self):
        self.assertEqual(mc.locate("a\nb\nc\n", "a\nb", "a\nnew\nb"), (1, 2))
        self.assertEqual(mc.locate("a\na\nb\n", "a\na\nb", "a\na\na\nb"), (1, 3))  # a repeated line is not counted twice

    def test_a_def_line_that_only_anchors_an_edit_does_not_select_the_tests_that_build_the_app(self):
        text = "def app():\n    def feed():\n        if not ok():\n            return 401\n    return feed\n"
        old = "    def feed():\n        if not ok():\n"
        first, last = mc.locate(text, old, "    def feed():\n        if False:\n")
        cmap = {"a.py": {2: {"t::builds_the_app", "t::reads_the_feed"}, 3: {"t::reads_the_feed"}}}
        loc = ("a.py", first, last, mc.statement_lines(text, first, last))
        self.assertEqual(mc.select_tests(cmap, [loc]), (["t::reads_the_feed"], None))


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

class NearTests(unittest.TestCase):
    """The closest test files of an edit no line of the map covers."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        (self.root / "tests").mkdir()
        for name, text in {
            "test_devices.py": "import walker\n", "test_devices_cli.py": "", "test_devicesx.py": "", "test_walker.py":
            "def test_x():\n    from walker import walk\n", "test_other.py": "import walkers\n# import walker\n",
            "devices_helpers.py": "import walker\n",
        }.items():
            (self.root / "tests" / name).write_text(text, "utf-8")

    def near(self, *files):
        return mc.near_tests(files, self.root)

    def test_a_migration_list_has_the_test_files_of_its_module(self):
        self.assertEqual(self.near("devices/migrations.py"), ["tests/test_devices.py", "tests/test_devices_cli.py"])

    def test_a_test_helper_has_the_test_files_that_import_it(self):
        self.assertEqual(self.near("../../tests/walker.py"), ["tests/test_devices.py", "tests/test_walker.py"])

    def test_the_files_of_every_edit_are_joined(self):
        self.assertEqual(self.near("devices/migrations.py", "../../tests/walker.py"),
                         ["tests/test_devices.py", "tests/test_devices_cli.py", "tests/test_walker.py"])

    def test_other_files_have_none(self):
        self.assertEqual(self.near("devices/store.py", "app.py", "migrations.py", "tokens/migrations.py"), [])

    def test_a_log_line_calls_them_files(self):
        self.assertEqual(mc.describe(["tests/test_devices.py"]), "1 test file: tests/test_devices.py")
        self.assertEqual(mc.count(["tests/a.py", "tests/b.py"]), "2 test files")
        self.assertEqual(mc.count(["tests/a.py::t"]), "1 test")


def core_mutation():
    """Core's own mutation.py. By path: CI runs several components' script tests in one process, and each has a mutation.py."""
    spec = importlib.util.spec_from_file_location("core_mutation", pathlib.Path(__file__).resolve().with_name("mutation.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ClosestFilesFirst(unittest.TestCase):
    """mutation.py's loop on a mutant no line of the map covers, with the suite runs replaced."""

    def loop(self, codes, own=(), env=None):
        """(exit code, output, the selections run) with ``codes`` as the suite runs' return codes, in order."""
        mutation = core_mutation()
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "tests").mkdir()
            (root / "tests" / "test_devices.py").write_text("", "utf-8")
            src = root / "src"
            (src / "devices").mkdir(parents=True)
            (src / "devices" / "migrations.py").write_text("SQL = 1\n", "utf-8")
            left, ran, out = list(codes), [], io.StringIO()

            def run_tests(own=None, tests=None):
                ran.append(list(tests) if tests else mutation.base_targets(own) or "everything")
                return left.pop(0), ""
            # The edit changes the length: filecmp remembers an answer by size and time, and all of this fits in one clock tick.
            mutant = ("m1", "a mutant", "devices/migrations.py", [("SQL = 1", "SQL = 22")], *own)
            clean = {k: v for k, v in os.environ.items() if not k.startswith("MUTATION_")}
            with mock.patch.multiple(mutation, ROOT=root, SRC=src, MUTANTS=[mutant], run_tests=run_tests), \
                    mock.patch.object(mutation.mutation_select, "select", lambda todo, *a, **k: todo), \
                    mock.patch.object(mc, "control_run", lambda *a, **k: (0, "", mc.CovMap(), None)), \
                    mock.patch.dict(os.environ, {**clean, **(env or {})}, clear=True), redirect_stdout(out):
                code = mutation.main([])
            return code, out.getvalue(), ran

    def test_a_kill_by_the_closest_files_ends_it(self):
        code, out, ran = self.loop([1])
        self.assertEqual((code, ran), (0, [["tests/test_devices.py"]]))
        self.assertIn("first tests/test_devices.py", out)

    def test_a_mutant_they_miss_runs_everything(self):
        code, out, ran = self.loop([0, 1])
        self.assertEqual((code, ran), (0, [["tests/test_devices.py"], "everything"]))
        self.assertIn("on re-run: 1 test file did not kill it", out)

    def test_a_survivor_of_everything_is_a_survivor(self):
        code, out, ran = self.loop([0, 0])
        self.assertEqual((code, ran), (1, [["tests/test_devices.py"], "everything"]))
        self.assertIn("SURVIVED m1", out)

    def test_a_mutants_own_files_and_a_targeted_run_are_kept(self):
        self.assertEqual(self.loop([1], own=(["tests/test_x.py"],))[2], [["tests/test_x.py"]])
        self.assertEqual(self.loop([1], env={"MUTATION_TESTS": "tests/test_y.py"})[2], [["tests/test_y.py"]])
        self.assertEqual(self.loop([0, 1], env={"MUTATION_ALL_TESTS": "1"})[2], ["everything"] * 2)  # control, mutant


class SharedControlRun(unittest.TestCase):
    """One job makes the control run, the shards read its map (Issue #127)."""

    def tree(self, tmp):
        root = pathlib.Path(tmp)
        for f, text in (("src/m.py", "X = 1\n"), ("tests/test_m.py", "def test_a(): pass\n"), ("tests/fixtures/a.json", "{}"),
                        ("pyproject.toml", "[project]\n"), ("requirements-dev.lock", "a==1\n")):
            (root / f).parent.mkdir(parents=True, exist_ok=True)
            (root / f).write_text(text, "utf-8")
        return root

    def test_a_map_comes_back_as_it_was_saved(self):
        cmap = mc.CovMap({"m.py": {2: {"t::a", "t::b"}, 10: {"t::b"}}, "only_imported.py": {}})
        cmap.imported = {"m.py": {1}, "only_imported.py": {3, 4}}
        with tempfile.TemporaryDirectory() as tmp:
            mc.save_map(f"{tmp}/new/map.gz", cmap, "k")
            got = mc.load_map(f"{tmp}/new/map.gz", "k")
            self.assertEqual((dict(got), got.imported), (dict(cmap), cmap.imported))
            with self.assertRaises(ValueError):
                mc.load_map(f"{tmp}/new/map.gz", "other")

    def test_the_key_follows_the_source_the_tests_the_locks_and_the_tests_asked_for(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self.tree(tmp)
            key = mc.tree_key(root, root / "src")
            (root / "src" / "m.pyc").write_bytes(b"x")
            (root / "pytest.xml").write_text("<x/>")
            self.assertEqual(mc.tree_key(root, root / "src"), key)  # neither changes what a control run does
            self.assertNotEqual(mc.tree_key(root, root / "src", ["tests/test_m.py"]), key)
            for f in ("src/m.py", "tests/test_m.py", "tests/fixtures/a.json", "pyproject.toml", "requirements-dev.lock"):
                was = (root / f).read_text("utf-8")
                (root / f).write_text(was + " ", "utf-8")
                self.assertNotEqual(mc.tree_key(root, root / "src"), key, f)
                (root / f).write_text(was, "utf-8")
            (root / "src" / "new.py").write_text("")
            self.assertNotEqual(mc.tree_key(root, root / "src"), key)

    def run_main(self, tmp, argv, *, control, env=None):
        """mutation.main over one mutant of src/m.py. -> (exit code, output, control runs made, tests each mutant ran)"""
        mutation = core_mutation()
        root, made, ran, out = self.tree(tmp), [], [], io.StringIO()

        def control_run(*a, **k):
            made.append(1)
            return control

        def run_tests(own=None, tests=None):
            ran.append(tests)
            return 1, ""
        mutant = ("m1", "a mutant", "m.py", [("X = 1", "X = 22")])
        clean = {k: v for k, v in os.environ.items() if not k.startswith("MUTATION_")}
        with mock.patch.multiple(mutation, ROOT=root, SRC=root / "src", MUTANTS=[mutant], run_tests=run_tests), \
                mock.patch.object(mutation.mutation_select, "select", lambda todo, *a, **k: todo), \
                mock.patch.object(mc, "control_run", control_run), \
                mock.patch.dict(os.environ, {**clean, **(env or {})}, clear=True), redirect_stdout(out):
            code = mutation.main(argv)
        return code, out.getvalue(), len(made), ran

    def test_a_shard_reads_the_map_and_makes_no_control_run(self):
        cmap = mc.CovMap({"m.py": {1: {"tests/test_m.py::test_a"}}})
        with tempfile.TemporaryDirectory() as tmp:
            file = f"{tmp}/out/map.gz"
            code, _, made, ran = self.run_main(tmp, ["--save-map", file], control=(0, "", cmap, None))
            self.assertEqual((code, made, ran), (0, 1, []))  # the control run alone, no mutant
            code, out, made, ran = self.run_main(tmp, [], control=None, env={"MUTATION_MAP": file})
            self.assertEqual((code, made, ran), (0, 0, [["tests/test_m.py::test_a"]]), out)

    def test_a_control_run_that_failed_or_gave_no_map_writes_nothing(self):
        for control in ((1, "1 failed", None, "the control run failed"), (0, "", None, "no coverage data"),
                        (124, "FAILED (timeout: x)", None, "timed out")):
            with tempfile.TemporaryDirectory() as tmp:
                code, out, _, _ = self.run_main(tmp, ["--save-map", f"{tmp}/map.gz"], control=control)
                self.assertEqual((code, pathlib.Path(f"{tmp}/map.gz").exists()), (1, False))
                self.assertIn("control run FAILED", out)

    def test_a_map_that_is_missing_broken_or_of_another_tree_tries_no_mutant(self):
        for make in (lambda f: None, lambda f: f.write_bytes(b"not gzip"), lambda f: mc.save_map(f, mc.CovMap(), "another tree")):
            with tempfile.TemporaryDirectory() as tmp:
                make(pathlib.Path(f"{tmp}/map.gz"))
                code, out, made, ran = self.run_main(tmp, [], control=(0, "", mc.CovMap(), None), env={"MUTATION_MAP": f"{tmp}/map.gz"})
                self.assertEqual((code, made, ran), (1, 0, []), out)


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

    def test_an_import_time_line_is_recorded_without_a_test(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "m.py").write_text("LIMIT = 3\n\n\ndef f(x):\n    return x + LIMIT\n")
            (root / "test_m.py").write_text("import sys\nsys.path.insert(0, 'src')\nfrom m import f\n\n\ndef test_a():\n    assert f(1) == 4\n")
            code, out, cmap, why = mc.control_run(root, root / "src", ["test_m.py"], 120, tmp)
            self.assertEqual(code, 0, out)
            self.assertNotIn(1, cmap["m.py"])  # LIMIT = 3 ran at import: no test owns it
            self.assertIn(1, cmap.imported["m.py"])
            self.assertEqual(mc.select_tests(cmap, [("m.py", 1, 1)]), (["test_m.py::test_a"], None))


if __name__ == "__main__":
    unittest.main()
