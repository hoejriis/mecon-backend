"""Tests of scripts/guarded_mutation.py: the list reader, the id expansion and the staleness check."""
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import guarded_mutation as g  # noqa: E402

IDS = ["a1", "a2", "a3", "a10", "c6", "c6b", "cs1", "cs2", "j", "at15"]


class Parse(unittest.TestCase):
    def test_nested_lists_and_flow_lists(self):
        got = g.parse('version: 1\nscripts:\n  x:\n    path: p.py\n    guarded:\n      - group: one\n        ids: [a1-a3, j]\n'
                      '        reason: "auth: a, b"\n      - group: two\n        ids: [c6]\n        reason: "r"\n')
        self.assertEqual(got["scripts"]["x"]["guarded"][0], {"group": "one", "ids": ["a1-a3", "j"], "reason": "auth: a, b"})
        self.assertEqual(len(got["scripts"]["x"]["guarded"]), 2)


class Expand(unittest.TestCase):
    def test_exact_range_prefix(self):
        self.assertEqual(g.expand(["a1-a3"], IDS), (["a1", "a2", "a3"], []))
        self.assertEqual(g.expand(["a1-a10"], IDS)[0], ["a1", "a2", "a3", "a10"])
        self.assertEqual(g.expand(["cs*"], IDS), (["cs1", "cs2"], []))
        self.assertEqual(g.expand(["j", "c6b"], IDS), (["c6b", "j"], []))

    def test_a_range_does_not_take_a_suffixed_id_and_a_prefix_is_not_a_substring(self):
        # both ends must be mutants (test below), so a one-id range shows c6b stays out
        self.assertEqual(g.expand(["c6-c6"], IDS), (["c6"], []))
        self.assertEqual(g.expand(["c*"], IDS)[0], ["c6"])  # not cs1, cs2, c6b
        self.assertEqual(g.expand(["a*"], IDS)[0], ["a1", "a2", "a3", "a10"])  # not at15

    def test_a_range_needs_both_endpoints_to_be_mutants(self):
        # a4 is missing: a1-a4 would still cover a1 and a2, but must be reported
        ids = ["a1", "a2", "a5", "a6"]
        self.assertEqual(g.expand(["a1-a4"], ids), ([], ["a1-a4"]))
        self.assertEqual(g.expand(["a0-a6"], ids), ([], ["a0-a6"]))
        self.assertEqual(g.expand(["a1-a6"], ids), (["a1", "a2", "a5", "a6"], []))

    def test_a_family_must_match_at_least_one_id(self):
        self.assertEqual(g.expand(["zz*"], IDS), ([], ["zz*"]))
        self.assertEqual(g.expand(["cs*"], IDS)[1], [])

    def test_a_token_that_matches_nothing_is_reported(self):
        self.assertEqual(g.expand(["a1", "zz9", "q1-q5", "nope*"], IDS)[1], ["zz9", "q1-q5", "nope*"])


class MjsIds(unittest.TestCase):
    """The ids of a Node script's list (Issue #337: double-quoted ones were missed)."""

    def read(self, *entries):
        return g.mjs_ids("const T = [{ id: 'x1' }];\nconst MUTANTS = [\n" + "\n".join(entries) + "\n];\nconst L = { id: 'x2' };\n")

    def test_both_quotes_are_read_in_order_and_an_id_in_an_edit_is_not(self):
        self.assertEqual(self.read("  { id: 'b1', file: 'f',", "    edits: [[\"{ id: 'fleet' }\", \"\"]] },", '  { id: "a1", file: "f",',
                                   "    edits: [['', '']] },"), ["b1", "a1"])

    def test_an_entry_it_cannot_read_an_id_used_twice_and_a_missing_list_are_errors(self):
        for bad in ("  { id: `a2`, file: 'f' },", "  { file: 'f', id: 'a2' },", "  {", "  { id: 'a1', file: 'f' },"):
            with self.assertRaises(ValueError, msg=bad):
                self.read("  { id: 'a1', file: 'f' },", bad)
        with self.assertRaises(ValueError):
            g.mjs_ids("const OTHER = [\n];\n")


class Check(unittest.TestCase):
    def entry(self, tmp, ids_token, unsure=None):
        script = pathlib.Path(tmp) / "m.py"
        script.write_text('MUTANTS = [("a1", "d", "f", []), ("a2", "d", "f", [])]\n')
        e = {"component": "x", "path": str(script), "kind": "python",
             "guarded": [{"group": "g", "ids": ids_token, "reason": "auth"}]}
        if unsure:
            e["unsure"] = [{"group": "u", "ids": unsure, "reason": "?"}]
        return e

    def run_check(self, entry, baseline=None):
        old, oldb = g.REPO, g.baseline
        g.REPO = pathlib.Path("/")
        g.baseline = lambda: baseline or {}
        try:
            return g.check_entry("x", entry)
        finally:
            g.REPO, g.baseline = old, oldb

    def test_an_unclassified_mutant_fails_and_names_the_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            e = self.entry(tmp, ["a1"])
            self.assertTrue(any("not classified" in p and "a2" in p for p in self.run_check(e)))
            e["not_guarded"] = [{"group": "n", "ids": ["a2"], "reason": "plumbing"}]
            self.assertEqual(self.run_check(e), [])
            e["not_guarded"][0]["ids"] = ["a1-a2"]
            self.assertTrue(any("both guarded and not_guarded" in p and "a1" in p for p in self.run_check(e)))
            e["not_guarded"][0]["ids"] = ["a2"]
            e["unsure"] = [{"group": "u", "ids": ["a2"], "reason": "?"}]
            self.assertTrue(any("both unsure and not_guarded" in p for p in self.run_check(e)))

    def test_a_baseline_id_may_stay_unclassified_but_a_new_one_may_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            e = self.entry(tmp, ["a1"])
            self.assertEqual(self.run_check(e, {"x": {"a2"}}), [])
            self.assertTrue(any("a2" in p for p in self.run_check(e, {"x": {"a9"}})))

    def test_a_partly_stale_range_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertTrue(any("a1-a3" in p for p in self.run_check(self.entry(tmp, ["a1-a3"]))))

    def test_a_sound_entry_passes_and_a_stale_id_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = g.REPO
            g.REPO = pathlib.Path("/")
            try:
                self.assertEqual(g.check_entry("x", self.entry(tmp, ["a1-a2"])), [])  # no baseline needed: all classified
                self.assertTrue(any("a9" in p for p in g.check_entry("x", self.entry(tmp, ["a1", "a9"]))))
                self.assertTrue(any("both" in p for p in g.check_entry("x", self.entry(tmp, ["a1"], ["a1"]))))
                missing = self.entry(tmp, ["a1"])
                missing["path"] = tmp + "/gone.py"
                self.assertTrue(any("does not exist" in p for p in g.check_entry("x", missing)))
            finally:
                g.REPO = old


class TheList(unittest.TestCase):
    def test_every_entry_of_the_checked_in_list_is_current(self):
        problems = [p for n, e in g.load().items() for p in g.check_entry(n, e)]
        self.assertEqual(problems, [])


class Load(unittest.TestCase):
    """One file per mutation script (Issue #403)."""
    ONE = 'version: 1\ncomponent: x\npath: p.py\nkind: python\nguarded:\n  - group: a\n    ids: [a1]\n    reason: "auth"\n'

    def load(self, files, old=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "lists").mkdir()
            for name, text in files.items():
                (root / "lists" / name).write_text(text)
            if old:
                (root / "old.yml").write_text("version: 1\nscripts:\n")
            keep = g.LISTS, g.OLD_LIST
            g.LISTS, g.OLD_LIST = root / "lists", root / "old.yml"
            try:
                return g.load()
            finally:
                g.LISTS, g.OLD_LIST = keep

    def test_each_file_is_one_script_named_by_the_file(self):
        got = self.load({"b.yml": self.ONE, "a-c.yml": self.ONE, "README.md": "# not a list\n"})
        self.assertEqual(list(got), ["a-c", "b"])
        self.assertEqual(got["b"], {"component": "x", "path": "p.py", "kind": "python",
                                    "guarded": [{"group": "a", "ids": ["a1"], "reason": "auth"}]})

    def test_the_old_single_file_an_empty_directory_and_a_file_without_a_version_are_errors(self):
        for files, old in (({"b.yml": self.ONE}, True), ({}, False), ({"b.yml": self.ONE.replace("version: 1\n", "")}, False)):
            with self.assertRaises(ValueError):
                self.load(files, old)

    def test_every_python_mutation_script_in_the_repository_has_a_file(self):
        listed = {e["path"] for e in g.load().values()}
        found = {str(p.relative_to(g.REPO)) for p in g.REPO.glob("*/scripts/mutation*.py")
                 if "MUTANTS" in p.read_text("utf-8") and "__main__" in p.read_text("utf-8")}
        self.assertGreaterEqual(len(found), 8)
        self.assertEqual(found - listed, set())


class Rotation(unittest.TestCase):
    """The nightly rotation through the mutants outside the guarded list (Issue #337)."""
    ORDER = [f"m{k}" for k in range(30)]
    GUARDED = {"m0", "m3", "m7", "m20"}

    def test_n_nights_run_every_mutant_outside_the_guarded_list_exactly_once_and_the_guarded_every_night(self):
        seen = []
        for night in range(100, 107):
            ids, i, part, outside = g.rotation(self.ORDER, self.GUARDED, 7, night)
            self.assertTrue(self.GUARDED <= set(ids))
            self.assertEqual(set(ids) - self.GUARDED, set(part))
            self.assertEqual(ids, [x for x in self.ORDER if x in set(ids)])  # list order kept
            self.assertEqual(outside, 26)
            seen += part
        self.assertEqual(sorted(seen), sorted(x for x in self.ORDER if x not in self.GUARDED))

    def test_the_slice_moves_one_a_night_and_wraps(self):
        slices = [g.rotation(self.ORDER, self.GUARDED, 7, n)[1] for n in range(14, 22)]
        self.assertEqual(slices, [1, 2, 3, 4, 5, 6, 7, 1])

    def test_one_night_holds_the_whole_nightly_window_and_a_late_shard(self):
        day = 20000 * 86400  # a midnight, UTC
        start = g.night_of(day - 1.5 * 3600)  # 22:30 the evening before
        for late in (day - 3600, day, day + 2 * 3600, day + 11 * 3600):  # 23:00, 00:00, 02:00, 11:00
            self.assertEqual(g.night_of(late), start)
        self.assertEqual(g.night_of(day + 12 * 3600), start + 1)  # the next night starts at noon

    def test_the_command_adds_the_slice_and_names_it_on_stderr(self):
        import contextlib
        import io
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = g.main(["ids", "capture", "--rotate", "7", "--night", "3"])
        plain = io.StringIO()
        with contextlib.redirect_stdout(plain):
            g.main(["ids", "capture"])
        self.assertEqual(rc, 0)
        got, guarded = out.getvalue().split(), plain.getvalue().split()
        self.assertTrue(set(guarded) < set(got))
        self.assertIn("nightly rotation 4/7 of capture:", err.getvalue())
        self.assertIn(f"{len(got) - len(guarded)} of the", err.getvalue())

    def test_bad_rotation_arguments_are_refused(self):
        import contextlib
        import io
        for argv in (["ids", "capture", "--rotate", "0"], ["ids", "capture", "--rotate", "x"],
                     ["ids", "capture", "--night", "3"], ["ids", "capture", "--rotate"]):
            with self.subTest(argv), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(g.main(argv), 2)


if __name__ == "__main__":
    unittest.main()
