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


if __name__ == "__main__":
    unittest.main()
