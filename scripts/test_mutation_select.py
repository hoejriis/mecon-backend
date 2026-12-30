"""Tests of the narrowed selection of scripts/mutation_select.py (Issue #201), standard library only.
Run from the repository root:   python3 -m unittest scripts/test_mutation_select.py"""
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mutation_select as ms  # noqa: E402

SCRIPT = "core/scripts/mutation.py"
T_A, T_B, T_C = "core/tests/test_a.py", "core/tests/test_b.py", "core/tests/test_c.py"
HELPERS = "core/tests/helpers.py"

SOURCE = '''"""doc"""
import os
ROOT = os.getcwd()
HA_TESTS = ("tests/test_a.py",)
HB_TESTS = ("tests/test_b.py",)
UNUSED = 1


def helper():
    return 1


MUTANTS = [
    ("d1", "default one", "f.py", [("x = 1", "x = 2")]),
    ("d2", "default two", "f.py", [("y = 1", "y = 2")]),
    ("a1", "owns a", "f.py", [("p = 1", "p = 2")], HA_TESTS),
    ("b1", "owns b", "f.py", [("q = 1", "q = 2")], HB_TESTS),
    *[(mid, desc, f, edits, HB_TESTS) for mid, desc, f, edits in [
        ("b2", "owns b too", "g.py", [("r = 1", "r = 2")]),
    ]],
]
'''


def tests_of(m):
    return [f"core/{t}" for t in m[4]] if len(m) > 4 else None


NARROW = ms.Narrowing(SCRIPT, "core/tests/", tests_of)
MUTANTS = ms.parse_mutants(SOURCE)


def ids(selected):
    return sorted(m[0] for m in selected)


def run(changed, new=SOURCE, base=SOURCE, narrow=NARROW, added=(), always=("scripts/mutation_select.py", "contracts/", "core/pyproject.toml"),
        sources=None):
    mutants = ms.parse_mutants(new)
    spans = lambda m: [("core/src/" + (e[2] if len(e) > 2 else m[2]), e[0]) for e in m[3]]  # noqa: E731
    sel, reasons = ms.select_narrowed(mutants, changed, spans, lambda p: new if p == SCRIPT else None, always, narrow, base, added, sources)
    return ids(sel), dict(reasons)


class Parsing(unittest.TestCase):
    def test_entries_and_constants_resolve_statically(self):
        self.assertEqual([m[0] for m in MUTANTS], ["d1", "d2", "a1", "b1", "b2"])
        self.assertEqual(MUTANTS[2][4], ("tests/test_a.py",))
        self.assertEqual(MUTANTS[4][4], ("tests/test_b.py",))  # through the starred comprehension

    def test_the_base_is_never_executed(self):
        # a module that would raise or exit when run is only parsed
        ms.parse_mutants("import sys\nsys.exit(3)\nMUTANTS = [('z', 'd', 'f', [])]\n")


class TestFiles(unittest.TestCase):
    def test_a_test_file_selects_only_the_mutants_that_name_it(self):
        sel, why = run({T_A: [(5, 5)]})
        self.assertEqual(sel, ["a1"])
        self.assertEqual(why["changed test file"], ["a1"])

    def test_a_whole_suite_mutant_is_not_selected_by_a_changed_test_file_but_a_targeted_one_is(self):
        # d1 and d2 name no tests: on the whole suite they run every test file, and a changed test file does not select
        # them (Issue #333); when the default run is targeted at that file, it does.
        self.assertEqual(run({T_A: "all"})[0], ["a1"])
        self.assertTrue(NARROW.runs(MUTANTS[2], {T_A}) and not NARROW.runs(MUTANTS[0], {T_A}))
        targeted = ms.Narrowing(SCRIPT, "core/tests/", tests_of, default=[T_A])
        self.assertEqual(run({T_A: "all"}, narrow=targeted)[0], ["a1", "d1", "d2"])
        self.assertTrue(targeted.runs(MUTANTS[0], {T_A}) and not targeted.runs(MUTANTS[0], {T_C}))

    def test_the_default_run_is_limited_by_a_targeted_run(self):
        narrow = ms.Narrowing(SCRIPT, "core/tests/", tests_of, default=[T_B])
        self.assertEqual(run({T_A: "all"}, narrow=narrow)[0], ["a1"])
        self.assertEqual(run({T_B: "all"}, narrow=narrow)[0], ["b1", "b2", "d1", "d2"])

    def test_a_test_file_no_mutant_names_selects_nothing(self):
        sel, why = run({T_C: "all"})
        self.assertEqual((sel, why["changed test file"], why["always path"]), ([], [], []))

    def test_a_nested_test_file_counts_as_a_test_file_not_a_helper(self):
        sel, why = run({"core/tests/sub/test_x.py": "all"})
        self.assertEqual((sel, why["always path"]), ([], []))

    def test_a_helper_without_the_test_sources_selects_every_mutant(self):
        # with no source text to find its importers in, a helper cannot be narrowed
        sel, why = run({"core/tests/helpers.py": [(1, 1)]})
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])
        self.assertIn("always path (core/tests/helpers.py is a test helper, fixture or configuration)", why)

    def test_a_helper_selects_only_the_mutants_that_run_a_test_file_importing_it(self):
        sources = {T_A: "from helpers import make\n", T_B: "x = 1\n", T_C: "import os\n", HELPERS: "def make(): pass\n"}
        sel, why = run({HELPERS: [(1, 1)]}, sources=sources)
        self.assertEqual(sel, ["a1"])  # not b1/b2 (test_b does not import it), not the whole-suite d1/d2
        self.assertEqual(why["changed test file"], ["a1"])
        self.assertEqual(why["always path"], [])

    def test_a_helper_no_test_imports_selects_nothing(self):
        sources = {T_A: "x = 1\n", T_B: "y = 2\n", HELPERS: "def make(): pass\n"}
        self.assertEqual(run({HELPERS: "all"}, sources=sources)[0], [])

    def test_a_helper_is_followed_through_another_helper(self):
        # test_b imports mid_helpers, which imports helpers: a change to helpers reaches test_b's mutants
        sources = {T_A: "x = 1\n", T_B: "import mid_helpers\n", "core/tests/mid_helpers.py": "from helpers import make\n",
                   HELPERS: "def make(): pass\n"}
        sel, _ = run({HELPERS: [(1, 1)]}, sources=sources)
        self.assertEqual(sel, ["b1", "b2"])

    def test_a_helper_that_conftest_imports_selects_every_mutant(self):
        sources = {T_A: "x = 1\n", "core/tests/conftest.py": "from helpers import make\n", HELPERS: "def make(): pass\n"}
        sel, why = run({HELPERS: [(1, 1)]}, sources=sources)
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])
        self.assertTrue(any("conftest.py names helpers" in k for k in why))

    def test_a_helper_beside_a_changed_test_file_adds_to_it(self):
        sources = {T_A: "x = 1\n", T_B: "from helpers import make\n", HELPERS: "def make(): pass\n"}
        self.assertEqual(run({HELPERS: [(1, 1)], T_A: [(1, 1)]}, sources=sources)[0], ["a1", "b1", "b2"])

    def test_a_fixture_or_data_file_still_selects_every_mutant_with_sources(self):
        sources = {T_A: "from helpers import make\n", HELPERS: ""}
        for p in ("core/tests/fixtures/data.json", "core/tests/conftest.py", "core/tests/__init__.py"):
            self.assertEqual(len(run({p: [(1, 1)]}, sources=sources)[0]), 5, p)

    def test_a_helper_stem_that_is_only_a_prefix_of_another_name_is_not_an_import(self):
        sources = {T_A: "import custody_helpers\n", T_B: "x = 1\n", HELPERS: ""}
        self.assertEqual(run({HELPERS: [(1, 1)]}, sources=sources)[0], [])

    def test_conftest_selects_every_mutant(self):
        self.assertEqual(len(run({"core/tests/conftest.py": [(1, 1)]})[0]), 5)
        self.assertEqual(len(run({"core/tests/fixtures/data.json": "all"})[0]), 5)

    def test_a_helper_beside_a_test_file_still_selects_every_mutant(self):
        self.assertEqual(len(run({T_A: [(1, 1)], "core/tests/conftest.py": [(1, 1)]})[0]), 5)

    def test_pyproject_selector_and_contracts_select_every_mutant(self):
        for p in ("core/pyproject.toml", "scripts/mutation_select.py", "contracts/x/y.json"):
            self.assertEqual(len(run({p: [(1, 1)]})[0]), 5, p)

    def test_a_changed_line_wins_the_reason(self):
        sel, why = run({T_A: "all", "core/src/g.py": "all"})
        self.assertEqual(why["changed line"], ["b2"])
        self.assertEqual(why["changed test file"], ["a1"])


class ContractReads(unittest.TestCase):
    """A contract file a test reads counts as that test file changing (Issue #237): it selects the mutants that run the
    test, not every mutant; a contract no test reads selects nothing."""
    READS = {"contracts/alpha/v1/": [T_A], "contracts/exact.json": [T_B]}
    NARROW = ms.Narrowing(SCRIPT, "core/tests/", tests_of, reads=READS)
    ALWAYS = ("scripts/mutation_select.py", "core/pyproject.toml")

    def go(self, changed):
        return run(changed, narrow=self.NARROW, always=self.ALWAYS)

    def test_a_fixture_under_a_read_prefix_selects_the_readers_mutants_only(self):
        sel, why = self.go({"contracts/alpha/v1/fixtures/wire.json": [(3, 3)]})
        self.assertEqual(sel, ["a1"])
        self.assertEqual(why["changed test file"], ["a1"])
        self.assertEqual(why["always path"], [])

    def test_an_exactly_named_file_selects_its_readers(self):
        self.assertEqual(self.go({"contracts/exact.json": "all"})[0], ["b1", "b2"])
        self.assertEqual(self.go({"contracts/exact.json.bak": "all"})[0], [])

    def test_a_contract_no_test_reads_selects_nothing(self):
        sel, why = self.go({"contracts/other/v1/profile.json": "all"})
        self.assertEqual(sel, [])
        self.assertEqual(why["always path"], [])

    def test_markdown_under_a_read_prefix_selects_nothing(self):
        self.assertEqual(self.go({"contracts/alpha/v1/README.md": "all"})[0], [])

    def test_a_read_contract_and_a_changed_line_add_up(self):
        sel, why = self.go({"contracts/alpha/v1/cases/x.json": "all", "core/src/f.py": [(1, 1)]})
        self.assertIn("a1", sel)
        self.assertTrue(why["changed line"])

    def test_readers_of(self):
        self.assertEqual(self.NARROW.readers_of("contracts/alpha/v1/x"), (T_A,))
        self.assertEqual(self.NARROW.readers_of("contracts/alpha/v1/x.md"), ())
        self.assertEqual(self.NARROW.readers_of("contracts/exact.json"), (T_B,))
        self.assertEqual(self.NARROW.readers_of("contracts/zeta/v1/x"), ())
        self.assertEqual(ms.Narrowing(SCRIPT, "core/tests/", tests_of).readers_of("contracts/alpha/v1/x"), ())


class AddedTestFiles(unittest.TestCase):
    def test_an_added_test_file_alone_selects_nothing(self):
        self.assertEqual(run({T_A: "all"}, added={T_A})[0], [])

    def test_an_added_test_file_with_a_new_entry_selects_that_entry_only(self):
        new = SOURCE.replace('    *[(mid', '    ("n1", "new", "f.py", [("z = 1", "z = 2")], ("tests/test_a.py",)),\n    *[(mid')
        sel, why = run({T_A: "all", SCRIPT: [(1, 1)]}, new=new, added={T_A})
        self.assertEqual(sel, ["n1"])
        self.assertEqual(why["changed test file"], [])

    def test_a_modified_test_file_still_selects(self):
        self.assertEqual(run({T_A: [(1, 1)]}, added=set())[0], ["a1"])

    def test_a_renamed_test_file_selects_like_a_delete(self):
        # the diff has no renames: the old name is deleted, the new one added
        self.assertEqual(run({T_A: "all", T_C: "all"}, added={T_C})[0], ["a1"])

    def test_an_added_conftest_still_selects_every_mutant(self):
        self.assertEqual(len(run({"core/tests/conftest.py": "all"}, added={"core/tests/conftest.py"})[0]), 5)

    def test_an_added_helper_is_narrowed_like_a_modified_one(self):
        sources = {T_A: "from helpers import make\n", HELPERS: ""}
        self.assertEqual(run({HELPERS: "all"}, added={HELPERS}, sources=sources)[0], ["a1"])

    def test_the_diff_reader_finds_added_files_only(self):
        diff = ("diff --git a/x/test_new.py b/x/test_new.py\nnew file mode 100644\n--- /dev/null\n+++ b/x/test_new.py\n@@ -0,0 +1 @@\n+--- a\n"
                "diff --git a/x/test_old.py b/x/test_old.py\ndeleted file mode 100644\n--- a/x/test_old.py\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n"
                "diff --git a/x/test_mod.py b/x/test_mod.py\n--- a/x/test_mod.py\n+++ b/x/test_mod.py\n@@ -1 +1 @@\n-a\n+b\n")
        self.assertEqual(ms.added_paths(diff), {"x/test_new.py"})


class Script(unittest.TestCase):
    def changed(self, new):
        return run({SCRIPT: [(1, 1)]}, new=new)

    def test_a_changed_entry_selects_that_entry_alone(self):
        sel, why = self.changed(SOURCE.replace('"owns b", "f.py"', '"owns b", "g.py"'))
        self.assertEqual(sel, ["b1"])
        self.assertEqual(why["changed entry"], ["b1"])

    def test_a_changed_edit_selects_that_entry_alone(self):
        self.assertEqual(self.changed(SOURCE.replace('("x = 1", "x = 2")', '("x = 1", "x = 3")'))[0], ["d1"])

    def test_a_new_entry_is_selected(self):
        new = SOURCE.replace('    *[(mid', '    ("n1", "new", "f.py", [("z = 1", "z = 2")]),\n    *[(mid')
        self.assertEqual(self.changed(new)[0], ["n1"])

    def test_a_removed_entry_selects_nothing(self):
        self.assertEqual(self.changed(SOURCE.replace('    ("d2", "default two", "f.py", [("y = 1", "y = 2")]),\n', ''))[0], [])

    def test_a_changed_test_tuple_in_an_entry_selects_that_entry(self):
        self.assertEqual(self.changed(SOURCE.replace('[("p = 1", "p = 2")], HA_TESTS', '[("p = 1", "p = 2")], HB_TESTS'))[0], ["a1"])

    def test_a_changed_test_tuple_constant_selects_the_entries_that_use_it(self):
        sel, why = self.changed(SOURCE.replace('HB_TESTS = ("tests/test_b.py",)', 'HB_TESTS = ("tests/test_b.py", "tests/test_c.py")'))
        self.assertEqual(sel, ["b1", "b2"])
        self.assertEqual(why["changed entry"], ["b1", "b2"])

    def test_a_reordered_entry_is_not_a_change(self):
        a = '    ("d1", "default one", "f.py", [("x = 1", "x = 2")]),\n'
        b = '    ("d2", "default two", "f.py", [("y = 1", "y = 2")]),\n'
        self.assertEqual(self.changed(SOURCE.replace(a + b, b + a))[0], [])

    def test_a_change_outside_mutants_selects_every_mutant(self):
        for new in (SOURCE.replace("return 1", "return 2"),
                    SOURCE.replace("UNUSED = 1", "UNUSED = 2"),
                    SOURCE.replace("    return 1", '    """a function docstring is code"""\n    return 1'),
                    SOURCE.replace("import os", "import os\nimport sys")):
            sel, why = self.changed(new)
            self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])
            self.assertIn("always path (the script changed outside MUTANTS)", why)

    def test_a_changed_module_docstring_selects_no_mutant(self):
        sel, why = self.changed(SOURCE.replace('"""doc"""', '"""other text"""'))
        self.assertEqual(sel, [])
        self.assertNotIn("always path (the script changed outside MUTANTS)", why)

    def test_an_added_statement_before_the_docstring_still_counts(self):
        sel, _ = self.changed(SOURCE.replace('"""doc"""', 'X = 1\n"""doc"""'))
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])

    def test_a_leading_expression_that_is_not_a_string_is_code(self):
        sel, _ = run({SCRIPT: [(1, 1)]}, new=SOURCE.replace('"""doc"""', "1"), base=SOURCE.replace('"""doc"""', "0"))
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])

    def test_a_docstring_the_script_reads_is_code(self):
        reads = SOURCE.replace("UNUSED = 1", "UNUSED = __doc__")
        sel, _ = run({SCRIPT: [(1, 1)]}, new=reads.replace('"""doc"""', '"""other text"""'), base=reads)
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])

    def test_a_leading_string_assignment_is_code(self):
        sel, _ = run({SCRIPT: [(1, 1)]}, new=SOURCE.replace('"""doc"""', 'NAME = "y"'),
                     base=SOURCE.replace('"""doc"""', 'NAME = "x"'))
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])

    def test_the_statement_after_the_docstring_is_code(self):
        sel, _ = self.changed(SOURCE.replace("import os\n", "import os.path\n"))
        self.assertEqual(sel, ["a1", "b1", "b2", "d1", "d2"])

    def test_a_constant_the_code_also_reads_is_part_of_the_code(self):
        base = SOURCE + "\n\ndef run():\n    return HA_TESTS\n"
        new = base.replace('HA_TESTS = ("tests/test_a.py",)', 'HA_TESTS = ("tests/test_c.py",)')
        sel, _ = run({SCRIPT: [(1, 1)]}, new=new, base=base)
        self.assertEqual(len(sel), 5)

    def test_an_unparsable_base_selects_every_mutant_and_says_so(self):
        for base in ("MUTANTS = [\n", None, "MUTANTS = [('a', 'b', 'c', [], compute())]\n", "x = 1\n"):
            sel, why = run({SCRIPT: [(1, 1)]}, base=base)
            self.assertEqual(len(sel), 5, base)
            self.assertTrue(any("cannot" in k for k in why), why)

    def test_an_unparsable_script_selects_every_mutant(self):
        sel, _ = ms.select_narrowed(MUTANTS, {SCRIPT: [(1, 1)]}, lambda m: [], lambda p: "MUTANTS = [\n", (), NARROW, SOURCE)
        self.assertEqual(len(sel), 5)

    def test_a_deleted_script_selects_every_mutant(self):
        sel, _ = ms.select_narrowed(MUTANTS, {SCRIPT: "all"}, lambda m: [], lambda p: None, (), NARROW, SOURCE)
        self.assertEqual(len(sel), 5)

    def test_a_script_change_and_a_test_file_add_up(self):
        sel, why = run({SCRIPT: [(1, 1)], T_A: "all"}, new=SOURCE.replace('("q = 1", "q = 2")', '("q = 1", "q = 3")'))
        self.assertEqual(sel, ["a1", "b1"])


class Docs(unittest.TestCase):
    """A Markdown file selects nothing through a prefix entry of `always`; only an entry naming it exactly selects."""

    def test_a_markdown_change_under_an_always_prefix_selects_nothing(self):
        for p in ("contracts/access-tokens/v1/README.md", "core/tests/fixtures/README.md"):
            sel, why = run({p: [(1, 1)]})
            self.assertEqual(sel, [], p)
            self.assertEqual(why["always path"], [], p)

    def test_a_new_markdown_file_under_an_always_prefix_selects_nothing(self):
        self.assertEqual(run({"contracts/x/README.md": "all"}, added={"contracts/x/README.md"})[0], [])

    def test_markdown_with_a_code_change_selects_what_the_code_change_selects(self):
        code = {"core/src/f.py": "all"}
        alone = run(code)[0]
        self.assertNotEqual(alone, [])
        self.assertLess(len(alone), 5)
        self.assertEqual(run({**code, "contracts/a/README.md": "all", "core/tests/fixtures/README.md": [(1, 1)]})[0], alone)

    def test_markdown_beside_a_changed_test_file_selects_what_the_test_file_selects(self):
        self.assertEqual(run({T_A: [(1, 1)], "contracts/a/README.md": "all"})[0], run({T_A: [(1, 1)]})[0])

    def test_an_exactly_named_markdown_file_still_selects_every_mutant(self):
        sel, why = run({"core/NOTES.md": [(1, 1)]}, always=("core/NOTES.md",))
        self.assertEqual(len(sel), 5)
        self.assertIn("always path (core/NOTES.md changed)", why)

    def test_a_trailing_slash_entry_does_not_name_a_markdown_file(self):
        self.assertEqual(run({"core/docs/a.md": "all"}, always=("core/docs/",))[0], [])
        self.assertEqual(len(run({"core/docs/a.py": "all"}, always=("core/docs/",))[0]), 5)

    def test_select_from_applies_the_same_rule(self):
        ms_ = [("m1", "one", "f.py", [("x", "y")])]
        spans = lambda m: [("core/src/f.py", "x")]  # noqa: E731
        got = lambda changed, always: ms.select_from(ms_, changed, spans, lambda p: "x\n", always)[0]  # noqa: E731
        self.assertEqual(got({"contracts/a/README.md": "all"}, ["contracts/"]), [])
        self.assertEqual(got({"contracts/a/README.md": "all", "core/src/f.py": "all"}, ["contracts/"]), ms_)
        self.assertEqual(got({"contracts/a/README.md": "all"}, ["contracts/a/README.md"]), ms_)
        self.assertEqual(got({"contracts/a/x.json": "all"}, ["contracts/"]), ms_)


class Git(unittest.TestCase):
    """select() against a real repository: the base's script is read with `git show`."""

    def git(self, *a):
        subprocess.run(["git", *a], cwd=self.dir, check=True, capture_output=True)

    def test_the_selection_reads_the_base_script_and_logs_each_reason(self):
        with tempfile.TemporaryDirectory() as d:
            self.dir = d
            root = pathlib.Path(d)
            (root / "core/scripts").mkdir(parents=True)
            (root / "core/scripts/mutation.py").write_text(SOURCE)
            self.git("init", "-q")
            self.git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "add", ".")
            self.git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base")
            base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=d, capture_output=True, text=True).stdout.strip()
            (root / "core/scripts/mutation.py").write_text(SOURCE.replace('"owns b", "f.py"', '"owns b", "g.py"'))
            self.git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "change")
            old = ms.REPO
            ms.REPO = root
            try:
                log = []
                spans = lambda m: []  # noqa: E731
                sel = ms.select(MUTANTS, spans, (), env={"MUTATION_BASE": base}, log=log.append, narrow=NARROW)
            finally:
                ms.REPO = old
            self.assertEqual(ids(sel), ["b1"])
            self.assertTrue(log[0].startswith("mutation selection: 1 of 5 mutants since "))
            self.assertIn("  changed entry: 1 (b1)", log)
            self.assertIn("  changed line: 0", log)
            self.assertIn("  changed test file: 0", log)
            self.assertIn("  always path: 0", log)

    def test_select_reads_added_files_from_the_diff(self):
        with tempfile.TemporaryDirectory() as d:
            self.dir = d
            root = pathlib.Path(d)
            (root / "core/scripts").mkdir(parents=True)
            (root / "core/tests").mkdir()
            (root / "core/scripts/mutation.py").write_text(SOURCE)
            (root / "core/tests/test_a.py").write_text("a\n")
            ident = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
            self.git("init", "-q")
            self.git(*ident, "add", ".")
            self.git(*ident, "commit", "-qm", "base")
            base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=d, capture_output=True, text=True).stdout.strip()
            (root / "core/tests/test_new.py").write_text("n\n")
            self.git(*ident, "add", ".")
            self.git(*ident, "commit", "-qm", "add")
            old, ms.REPO = ms.REPO, root
            try:
                added = ms.select(MUTANTS, lambda m: [], (), env={"MUTATION_BASE": base}, log=lambda x: None, narrow=NARROW)
                (root / "core/tests/test_a.py").write_text("changed\n")
                self.git(*ident, "commit", "-qam", "mod")
                both = ms.select(MUTANTS, lambda m: [], (), env={"MUTATION_BASE": base}, log=lambda x: None, narrow=NARROW)
            finally:
                ms.REPO = old
            self.assertEqual(ids(added), [])
            self.assertEqual(ids(both), ["a1"])

    def test_without_a_base_every_mutant_runs(self):
        self.assertEqual(len(ms.select(MUTANTS, lambda m: [], (), env={}, narrow=NARROW)), 5)


BIG = ms.parse_mutants(SOURCE.replace("MUTANTS = [", "MUTANTS = [\n" + "".join(
    f'    ("z{k}", "filler {k}", "z.py", [("z{k} = 1", "z{k} = 2")]),\n' for k in range(100))))


class Sample(unittest.TestCase):
    """The sample of a pull request whose every-mutant selection comes only from a changed mutation script (Issue #337)."""
    spans = staticmethod(lambda m: [("core/src/" + (e[2] if len(e) > 2 else m[2]), e[0]) for e in m[3]])
    ALWAYS = ("scripts/mutation_select.py", "core/scripts/mutation_cov.py", "core/tests/", "core/pyproject.toml")

    def run_sample(self, changed, new=SOURCE, base=SOURCE, narrow=None, seed="abc", mutants=None):
        mutants = BIG if mutants is None else mutants
        return ms.sample(mutants, changed, self.spans, lambda p: new if p == SCRIPT else None, self.ALWAYS, narrow,
                         lambda p: base if p == SCRIPT else None, (), None, seed)

    def test_a_selector_change_samples_one_in_twenty_by_the_seed(self):
        sel, parts = self.run_sample({"scripts/mutation_select.py": [(5, 5)]})
        self.assertEqual(parts[0], 0)
        self.assertEqual(parts[1], 0)
        self.assertEqual(len(sel), parts[2])
        self.assertLess(len(sel), len(BIG) // 4)
        self.assertGreaterEqual(len(sel), 1)
        want = {m[0] for m in BIG if ms._seeded("abc", m[0]) % ms.SAMPLE_EVERY == 0} or {min(BIG, key=lambda m: ms._seeded("abc", m[0]))[0]}
        self.assertEqual({m[0] for m in sel}, want)

    def test_the_same_seed_gives_the_same_sample_and_another_seed_another(self):
        a, _ = self.run_sample({"scripts/mutation_select.py": [(5, 5)]}, seed="abc")
        b, _ = self.run_sample({"scripts/mutation_select.py": [(5, 5)]}, seed="abc")
        c, _ = self.run_sample({"scripts/mutation_select.py": [(5, 5)]}, seed="def")
        self.assertEqual(ids(a), ids(b))
        self.assertNotEqual(ids(a), ids(c))

    def test_entries_the_script_changes_are_in_the_sample(self):
        new = SOURCE.replace('"owns b", "f.py"', '"owns b", "g.py"').replace("UNUSED = 1", "UNUSED = 2")
        sel, parts = self.run_sample({SCRIPT: [(6, 6), (31, 31)]}, new=new, narrow=NARROW, mutants=ms.parse_mutants(new),
                                     seed="no-hash-hits")
        self.assertIn("b1", ids(sel))
        self.assertEqual(parts[1], 1)

    def test_the_rest_of_the_change_still_selects_its_lines(self):
        content = lambda p: "q = 1\n" if p == "core/src/f.py" else None  # noqa: E731
        sel, parts = ms.sample(BIG, {"scripts/mutation_select.py": [(5, 5)], "core/src/f.py": [(1, 1)]}, self.spans,
                               content, self.ALWAYS, None, lambda p: None, (), None, "abc")
        self.assertIn("b1", ids(sel))
        self.assertGreaterEqual(parts[0], 1)

    def test_a_helper_fixture_or_configuration_change_keeps_every_mutant(self):
        for p in ("core/tests/conftest.py", "core/tests/fixtures/x.json", "core/pyproject.toml"):
            with self.subTest(p):
                self.assertIsNone(self.run_sample({"scripts/mutation_select.py": [(5, 5)], p: [(1, 1)]}))

    def test_no_script_change_means_no_sample(self):
        self.assertIsNone(self.run_sample({"core/pyproject.toml": [(1, 1)]}))
        self.assertIsNone(self.run_sample({}))

    def test_mutant_and_tests_pairs_sample_by_the_mutant_id(self):
        pairs = [(m, None) for m in BIG]
        sel, _ = ms.sample(pairs, {"scripts/mutation_select.py": [(5, 5)]}, lambda x: [], lambda p: None, self.ALWAYS,
                           None, lambda p: None, (), None, "abc")
        plain, _ = self.run_sample({"scripts/mutation_select.py": [(5, 5)]})
        self.assertEqual(sorted(x[0][0] for x in sel), ids(plain))

    def test_script_paths(self):
        for p in ("scripts/mutation_select.py", "core/scripts/mutation.py", "core/scripts/mutation-jobs.py",
                  "reader/scripts/mutation.mjs"):
            self.assertTrue(ms.is_script(p), p)
        for p in ("core/tests/helpers.py", "core/pyproject.toml", "contracts/scripts/lib/select-changed.mjs",
                  "contracts/scripts/gen-job-dispatch-fixtures.mjs", "core/scripts/gen_fixtures.py", "scripts/ci_gate.py",
                  "scripts/mutations.py",
                  "scripts/README.md", "core/src/scripts/x.py"):
            self.assertFalse(ms.is_script(p), p)


class SampleInSelect(unittest.TestCase):
    """select() samples only on a pull request, and MUTATION_SAMPLE=off turns it off."""

    def git(self, *a):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a], cwd=self.dir, check=True,
                       capture_output=True)

    def selection(self, event, extra=None):
        with tempfile.TemporaryDirectory() as d:
            self.dir = d
            root = pathlib.Path(d)
            (root / "scripts").mkdir()
            (root / "scripts/mutation_select.py").write_text("x = 1\n")
            self.git("init", "-q")
            self.git("add", ".")
            self.git("commit", "-qm", "base")
            base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=d, capture_output=True, text=True).stdout.strip()
            (root / "scripts/mutation_select.py").write_text("x = 2\n")
            self.git("commit", "-qam", "change")
            old, ms.REPO = ms.REPO, root
            log = []
            try:
                env = {"MUTATION_BASE": base, "GITHUB_EVENT_NAME": event, "MUTATION_SEED": "abc", **(extra or {})}
                sel = ms.select(BIG, lambda m: [], ("scripts/mutation_select.py",), env=env, log=log.append)
            finally:
                ms.REPO = old
            return sel, log

    def test_a_pull_request_runs_the_sample_and_says_so(self):
        sel, log = self.selection("pull_request")
        self.assertLess(len(sel), len(BIG))
        self.assertTrue(any(f"sampled {len(sel)} of {len(BIG)}" in line for line in log), log)

    def test_a_push_or_an_opt_out_runs_every_mutant(self):
        self.assertEqual(len(self.selection("push")[0]), len(BIG))
        self.assertEqual(len(self.selection("pull_request", {"MUTATION_SAMPLE": "off"})[0]), len(BIG))


class BehindTheBase(unittest.TestCase):
    """A pull request that left its base branch before the tip is charged only with its own change (Issue #315)."""

    def git(self, cwd, *a):
        r = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a], cwd=cwd, check=True,
                           capture_output=True, text=True)
        return r.stdout.strip()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name) / "origin"
        for d in ("core/src", "core/tests"):
            (self.root / d).mkdir(parents=True)
        (self.root / "core/src/f.py").write_text("x = 1\n" + "#\n" * 9 + "y = 1\n")
        (self.root / "core/tests/conftest.py").write_text("a = 1\n")
        self.git(self.root, "init", "-q", "-b", "main")
        self.git(self.root, "config", "uploadpack.allowAnySHA1InWant", "true")
        self.git(self.root, "add", ".")
        self.git(self.root, "commit", "-qm", "start")
        self.git(self.root, "checkout", "-qb", "pr")
        (self.root / "core/src/f.py").write_text("x = 1  # pr\n" + "#\n" * 9 + "y = 1\n")
        self.git(self.root, "commit", "-qam", "the pull request changes x")
        self.git(self.root, "commit", "-q", "--allow-empty", "-m", "a second commit, so a depth of one cuts off the first")
        self.head = self.git(self.root, "rev-parse", "HEAD")
        self.git(self.root, "checkout", "-q", "main")
        self.base = self.advance("a = 2", "main changes a shared test file")

    def advance(self, text, message):
        (self.root / "core/tests/conftest.py").write_text(text + "\n")
        self.git(self.root, "commit", "-qam", message)
        return self.git(self.root, "rev-parse", "HEAD")

    def pick(self, root, base):
        log, old, ms.REPO = [], ms.REPO, root
        try:
            sel = ms.select(MUTANTS, lambda m: [("core/src/" + m[2], e[0]) for e in m[3]] if m[2] == "f.py" and m[0] in ("d1", "d2") else [],
                            ("core/tests/",), env={"MUTATION_BASE": base}, log=log.append)
        finally:
            ms.REPO = old
        return ids(sel), log

    def shallow(self, *refs, name="clone", depth=1):
        clone = self.root.parent / name
        self.git(self.root.parent, "init", "-q", str(clone))
        self.git(clone, "remote", "add", "origin", self.root.as_uri())
        for ref in refs:
            self.git(clone, "fetch", "-q", "--no-tags", f"--depth={depth}", "origin", ref)
        self.git(clone, "checkout", "-q", self.head)
        return clone

    def test_what_the_base_branch_gained_selects_nothing(self):
        self.git(self.root, "checkout", "-q", self.head)
        self.assertEqual(self.pick(self.root, self.base)[0], ["d1"])

    def test_the_pull_requests_own_change_to_a_shared_file_still_selects_everything(self):
        self.git(self.root, "checkout", "-q", self.head)
        (self.root / "core/tests/conftest.py").write_text("a = 3\n")
        self.git(self.root, "commit", "-qam", "the pull request changes a shared test file too")
        self.assertEqual(len(self.pick(self.root, self.base)[0]), len(MUTANTS))

    def test_a_shallow_checkout_gets_the_history_it_lacks(self):
        clone = self.shallow(self.head, self.base)
        self.assertEqual(self.pick(clone, self.base)[0], ["d1"])

    def test_a_cut_off_history_never_gives_an_earlier_merge_base(self):
        # The pull request merged main in. With the merge's main parent cut off, the start commit is the only one both
        # sides seem to share, and main's change would count as the pull request's.
        self.git(self.root, "checkout", "-q", self.head)
        self.git(self.root, "merge", "-q", "--no-edit", self.base)
        self.head = self.git(self.root, "rev-parse", "HEAD")
        self.git(self.root, "checkout", "-q", "main")
        tip = self.advance("a = 4", "main moves on")
        clone = self.shallow(self.head, tip)
        self.assertEqual(self.pick(clone, tip)[0], ["d1"])
        # nor when the history cannot be fetched: the tip is used, not a merge base read from what is there
        clone = self.shallow(self.head, tip, name="cut", depth=2)
        self.git(clone, "remote", "set-url", "origin", (self.root.parent / "gone").as_uri())
        sel, log = self.pick(clone, tip)
        self.assertIn(f"since {tip[:12]}", log[-1])
        self.assertIn("d1", sel)

    def test_without_the_history_the_wider_diff_is_used(self):
        clone = self.shallow(self.head, self.base)
        self.git(clone, "remote", "set-url", "origin", (self.root.parent / "gone").as_uri())
        sel, log = self.pick(clone, self.base)
        self.assertEqual(len(sel), len(MUTANTS))
        self.assertIn("cannot be fetched", log[0])

    def test_unrelated_histories_use_the_wider_diff(self):
        self.git(self.root, "checkout", "-q", "--orphan", "other")
        self.git(self.root, "commit", "-qm", "another root")
        other = self.git(self.root, "rev-parse", "HEAD")
        self.git(self.root, "checkout", "-q", self.head)
        sel, log = self.pick(self.root, other)
        self.assertEqual(len(sel), len(MUTANTS))
        self.assertIn("no merge base", log[0])

    def test_the_command_prints_the_merge_base_and_nothing_else(self):
        start = self.git(self.root, "merge-base", self.head, self.base)
        script = pathlib.Path(ms.__file__)
        self.git(self.root, "checkout", "-q", self.head)
        (self.root / "scripts").mkdir()
        (self.root / "scripts/mutation_select.py").write_bytes(script.read_bytes())

        def call(*args):
            return subprocess.run([sys.executable, "scripts/mutation_select.py", *args], cwd=self.root, capture_output=True, text=True)
        self.assertEqual(call("--merge-base", self.base).stdout, start + "\n")
        unknown = call("--merge-base", "f" * 40)
        self.assertEqual((unknown.returncode, unknown.stdout), (0, "f" * 40 + "\n"))
        self.assertIn("no merge base", unknown.stderr)
        self.assertNotEqual(call("--merge-base", "").returncode, 0)

    def test_a_push_is_diffed_against_the_commit_before_it(self):
        self.git(self.root, "checkout", "-q", "main")
        before = self.base
        self.advance("a = 5", "the push")
        self.assertEqual(len(self.pick(self.root, before)[0]), len(MUTANTS))


class Rotation(unittest.TestCase):
    """MUTATION_ROTATE=i/n on a full run: n nights cover every mutant once."""

    def test_n_nights_cover_every_mutant_exactly_once(self):
        nights = [ms.select(BIG, lambda m: [], (), env={"MUTATION_ROTATE": f"{i}/7"}, log=lambda x: None) for i in range(1, 8)]
        seen = [m[0] for night in nights for m in night]
        self.assertEqual(sorted(seen), sorted(m[0] for m in BIG))
        self.assertTrue(all(len(n) < len(BIG) for n in nights))

    def test_no_rotation_runs_the_whole_list_and_a_bad_spec_is_refused(self):
        self.assertEqual(len(ms.select(BIG, lambda m: [], (), env={}, log=lambda x: None)), len(BIG))
        self.assertEqual(ms.rotate_of(BIG, "8/7"), (None, "MUTATION_ROTATE must be i/n with 1 <= i <= n"))
        log = []
        self.assertEqual(len(ms.select(BIG, lambda m: [], (), env={"MUTATION_ROTATE": "0/3"}, log=log.append)), len(BIG))
        self.assertIn("every mutant runs", log[0])


if __name__ == "__main__":
    unittest.main()


class Importers(unittest.TestCase):
    """A test file that imports another test file's helpers runs that code too (Issue #201 review)."""
    SOURCES = {T_A: "from test_b import helper\n", T_B: "x = 1\n", T_C: "import os\n",
               "core/tests/conftest.py": "import pytest\n"}

    def narrowed(self, changed, sources):
        spans = lambda m: [("core/src/" + (e[2] if len(e) > 2 else m[2]), e[0]) for e in m[3]]  # noqa: E731
        sel, reasons = ms.select_narrowed(MUTANTS, changed, spans, lambda p: SOURCE if p == SCRIPT else None, (), NARROW,
                                          SOURCE, (), sources)
        return ids(sel), dict(reasons)

    def test_a_changed_test_file_selects_the_mutants_of_its_importers(self):
        sel, _ = self.narrowed({T_B: [(1, 1)]}, self.SOURCES)
        self.assertEqual(sel, ["a1", "b1", "b2"])

    def test_without_sources_no_closure_is_made(self):
        sel, _ = self.narrowed({T_B: [(1, 1)]}, None)
        self.assertEqual(sel, ["b1", "b2"])

    def test_the_closure_is_transitive(self):
        sources = {T_A: "import test_c\n", T_B: "x = 1\n", T_C: "from test_b import y\n"}
        closure, why = ms.importers({T_B}, sources)
        self.assertIsNone(why)
        self.assertEqual(closure, {T_A, T_B, T_C})

    def test_a_file_that_imports_nothing_changed_is_not_added(self):
        closure, _ = ms.importers({T_C}, self.SOURCES)
        self.assertEqual(closure, {T_C})

    def test_a_longer_name_is_not_a_match(self):
        closure, _ = ms.importers({T_B}, {T_A: "from test_bb import y\n", T_B: ""})
        self.assertEqual(closure, {T_B})

    def test_a_changed_helper_closes_over_its_importers(self):
        sources = {T_A: "import h2\n", T_B: "x = 1\n", "core/tests/h2.py": "import h1\n", "core/tests/h1.py": ""}
        closure, why = ms.importers(set(), sources, {"core/tests/h1.py"})
        self.assertIsNone(why)
        self.assertEqual(closure, {T_A, "core/tests/h2.py", "core/tests/h1.py"})

    def test_a_helper_naming_a_test_file_selects_every_mutant(self):
        sources = dict(self.SOURCES, **{"core/tests/helpers.py": "from test_c import z\n"})
        sel, reasons = self.narrowed({T_C: [(1, 1)]}, sources)
        self.assertEqual(sel, ids(MUTANTS))
        self.assertTrue(any("helpers.py names test_c" in k for k in reasons))

    def test_the_real_core_tests_close_discovery_over_exchange(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        sources = {f.relative_to(root).as_posix(): f.read_text("utf-8") for f in (root / "core/tests").rglob("*.py")}
        closure, why = ms.importers({"core/tests/test_federation_discovery.py"}, sources)
        self.assertIsNone(why)
        self.assertIn("core/tests/test_endpoint_exchange.py", closure)


class ShardOf(unittest.TestCase):
    """The split of a selection over the CI shards (MUTATION_SHARD=i/n)."""

    def parts(self, count, n):
        sel = [f"m{k}" for k in range(count)]
        out = []
        for i in range(1, n + 1):
            part, err = ms.shard_of(sel, f"{i}/{n}")
            self.assertIsNone(err)
            out.append(part)
        return sel, out

    def test_every_mutant_is_in_exactly_one_shard(self):
        for count in (0, 1, 24, 25, 26, 100, 585, 599, 600, 601, 1000):
            for n in (1, 2, 16, 24):
                sel, parts = self.parts(count, n)
                flat = [x for p in parts for x in p]
                self.assertEqual(sorted(flat), sorted(sel), (count, n))
                self.assertEqual(len(flat), len(set(flat)), (count, n))

    def test_a_large_selection_is_dealt_round_robin_not_in_blocks(self):
        # 585 mutants on 24 shards: neighbours (one module's mutants, each running many tests) go to different shards.
        sel, parts = self.parts(585, 24)
        self.assertEqual(parts[2][:3], ["m2", "m26", "m50"])
        self.assertEqual(max(len(p) for p in parts) - min(len(p) for p in parts), 1)
        for p in parts:
            self.assertLessEqual(len(p), ms.MIN_PER_SHARD)

    def test_a_small_selection_uses_only_the_shards_it_needs(self):
        sel, parts = self.parts(30, 24)   # two shards in use, 15 each, interleaved
        self.assertEqual(parts[0], sel[0::2])
        self.assertEqual(parts[1], sel[1::2])
        self.assertTrue(all(p == [] for p in parts[2:]))
        sel, parts = self.parts(3, 24)    # one control run for a few mutants
        self.assertEqual(parts[0], sel)
        self.assertTrue(all(p == [] for p in parts[1:]))

    def test_an_invalid_spec_is_refused(self):
        for spec in ("0/24", "25/24", "x", "3"):
            part, err = ms.shard_of(["m0"], spec)
            self.assertIsNone(part)
            self.assertIn("MUTATION_SHARD", err)
