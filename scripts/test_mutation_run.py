"""Tests of scripts/mutation_run.py, on a small component in a git repository of its own."""
import contextlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mutation_run as r  # noqa: E402
from mutation_run import mutation_cov  # noqa: E402

SOURCE = '''"""A gate."""


def allowed(age, banned):
    if age < 18 or banned:
        return False
    return True


def count(items):
    n = 0
    for _ in items:
        n += 1
    return n


def lenient(x):
    log.info("æ")
    return x is not None
'''
TESTS = '''import sys
sys.path.insert(0, "src/gate")
import gate


def test_allowed():
    assert gate.allowed(18, False) is True
    assert gate.allowed(17, False) is False
    assert gate.allowed(30, True) is False
'''
DATA = {"src": "src/gate", "tests": ["tests"], "always": ["gate/tests/"], "groups": [
    {"group": "ban", "reason": "auth: a ban is honoured", "mutants": [
        {"id": "g1", "breaks": "a ban is ignored", "file": "gate.py", "edits": [[" or banned", ""]]},
        {"id": "g2", "breaks": "nobody is allowed", "file": "gate.py", "edits": [["return True", "return None"]]}]}]}


def quiet(fn, *args, **kw):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        got = fn(*args, **kw)
    return got, out.getvalue()


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = pathlib.Path(tmp.name).resolve()
        at = mock.patch.object(r.mutation_select, "REPO", self.repo)
        at.start()
        self.addCleanup(at.stop)
        self.write("gate/src/gate/gate.py", SOURCE)
        self.write("gate/tests/test_gate.py", TESTS)
        self.data(DATA)
        self.git("init", "-q")
        self.base = self.commit()

    def write(self, path, text):
        p = self.repo / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, "utf-8")

    def data(self, data):
        self.write("gate/mutation.json", json.dumps(data))

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", *args],
                              cwd=self.repo, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "x")
        return self.git("rev-parse", "HEAD")

    def component(self):
        return r.Component("gate", self.repo)

    def changed(self):
        self.commit()
        return [m["id"] for m in quiet(self.component().changed, self.base)[0]]


class Generated(Case):
    def test_the_operators_and_their_ids(self):
        self.assertEqual({m["id"]: m["breaks"] for m in self.component().generated}, {
            "gate.allowed:compare:1": "line 5: '<' becomes '<='", "gate.allowed:logic:1": "line 5: 'or' becomes 'and'",
            "gate.allowed:return:1": "line 6: 'False' becomes 'True'", "gate.allowed:return:2": "line 7: 'True' becomes 'False'",
            "gate.count:add:1": "line 13: '+=' becomes '-='", "gate.lenient:compare:1": "line 19: 'is not' becomes 'is'"})

    def texts(self, body):
        self.write("gate/src/gate/gate.py", body)
        return {m["id"]: m["text"] for m in self.component().generated}

    def test_each_text_differs_in_that_place_only(self):
        got = self.texts('def f(a, b):\n    é = "é"; stop(a)\n    return not (a == b and "==" in é)\n')
        self.assertEqual(got, {
            "gate.f:call:1": 'def f(a, b):\n    é = "é"; pass\n    return not (a == b and "==" in é)\n',
            "gate.f:not:1": 'def f(a, b):\n    é = "é"; stop(a)\n    return  (a == b and "==" in é)\n',
            "gate.f:compare:1": 'def f(a, b):\n    é = "é"; stop(a)\n    return not (a != b and "==" in é)\n',
            "gate.f:logic:1": 'def f(a, b):\n    é = "é"; stop(a)\n    return not (a == b or "==" in é)\n',
            "gate.f:compare:2": 'def f(a, b):\n    é = "é"; stop(a)\n    return not (a == b and "==" not in é)\n'})

    def test_what_is_left_alone(self):
        self.assertEqual(self.texts('if __name__ == "__main__":\n    go()\n'), {})
        self.assertEqual(self.texts('def f(x):\n    self.log.warn(x)\n    print(x)\n    return f"{x > 1}"\n'), {})
        self.assertEqual(self.texts("def f(a, b):\n    return (a  # or\n            or b)\n"), {})

    def test_an_id_survives_an_edit_in_another_function(self):
        before = {m["id"] for m in self.component().generated}
        self.assertLess(before, set(self.texts("def first(a):\n    return a > 1\n\n\n" + SOURCE)))


class Data(Case):
    def problems(self, **change):
        data = json.loads(json.dumps(DATA))
        data["groups"][0]["mutants"][0].update(change)
        self.data(data)
        return self.component().check()

    def test_a_sound_file(self):
        self.assertEqual(self.component().check(), [])

    def test_what_is_refused(self):
        self.assertRegex(self.problems(edits=[["nowhere", ""]])[0], "g1: the text to replace occurs 0 times")
        self.assertRegex(self.problems(edits=[["return", ""]])[0], "g1: the text to replace occurs 4 times")
        self.assertRegex(self.problems(edits=[["banned:", "banned:"]])[0], "g1: an edit changes nothing")
        self.assertRegex(self.problems(id="g2")[0], "g2: not lower-case letters, digits and hyphens, or used twice")
        self.assertRegex(self.problems(file="gone.py")[0], "gone.py")

    def test_a_group_says_why_its_code_is_guarded(self):
        self.data(DATA | {"groups": [DATA["groups"][0] | {"reason": "bookkeeping: counts"}]})
        self.assertRegex(self.component().check()[0], "ban: the reason does not start with")

    def test_a_missing_or_broken_file(self):
        self.write("gate/mutation.json", "{")
        self.assertRaisesRegex(r.DataError, "gate/mutation.json", self.component)

    def test_every_components_file_is_sound(self):
        found = [p.parent.name for p in r.REPO.glob("*/mutation.json")]
        self.assertIn("capture", found)
        for name in found:
            with mock.patch.object(r.VitestComponent, "generate", return_value=[]):  # needs the component's packages
                c = r.component(name)
            self.assertEqual(c.check(), [])
            ids = [m["id"] for m in c.hand + c.generated]
            self.assertEqual(len(ids), len(set(ids)))


FAKE_NPX = """#!/usr/bin/env python3
import json, pathlib, sys, time
args = sys.argv[1:]
with open("ran.txt", "a") as f:
    print(" ".join(a for a in args if not a.startswith("--outputFile")), file=f)
text = pathlib.Path("src/gate.ts").read_text()
if "hang" in text:
    time.sleep(60)
whole = args[1] == "run"
bad = "BROKEN" in text or ("DEEP" in text and whole)
if "CRASH" not in text:
    out = next(a for a in args if a.startswith("--outputFile=")).split("=", 1)[1]
    pathlib.Path(out).write_text(json.dumps({"testResults": [{"name": str(pathlib.Path("src/gate.test.ts").resolve()),
        "assertionResults": [{"status": "failed" if bad else "passed", "fullName": "the gate holds"}]}]}))
sys.exit(1 if bad or "CRASH" in text else 0)
"""


class Vitest(Case):
    """The TypeScript kind, with a stand-in for vitest and for the generator (that one's tests are the Reader's)."""

    def setUp(self):
        super().setUp()
        self.write("gate/src/gate.ts", "const \u00e6 = 1;\nif (a) go();\n")
        self.write("gate/src/gate.test.ts", "x\n")
        self.write("gate/src/app.css", "a { b: c }\n")
        start = len("const \u00e6 = 1;\nif (".encode())
        self.write("gate/scripts/mutants_ts.mjs", "process.stdout.write(JSON.stringify([{scope: 'f', op: 'logic', file: 'gate.ts', "
                   f"start: {start}, end: {start + 1}, new: 'BROKEN', first: 2, last: 2}}]));")
        self.write("gate/bin/npx", FAKE_NPX)
        (self.repo / "gate/bin/npx").chmod(0o755)
        env = mock.patch.dict(os.environ, {"PATH": f"{self.repo / 'gate/bin'}{os.pathsep}{os.environ['PATH']}"})
        env.start()
        self.addCleanup(env.stop)
        self.mutant("DEEP")

    def mutant(self, new, file="gate.ts", old="go()"):
        self.data({"kind": "vitest", "src": "src", "narrow": True, "tests": [], "always": ["gate/vite.config.ts"], "groups": [
            {"group": "ban", "reason": "auth: a ban is honoured", "mutants": [
                {"id": "g1", "breaks": "x", "file": file, "edits": [[old, new]]}]}]})

    def component(self):
        return r.component("gate", self.repo)

    def run_all(self):
        c = self.component()
        (self.repo / "gate/ran.txt").unlink(missing_ok=True)
        rc, out = quiet(c.run, c.hand + c.generated)
        return rc, out, [line.split(" --")[0] if " run" in line[:11] else line.split(" --bail")[0]
                         for line in (self.repo / "gate/ran.txt").read_text().splitlines()]

    def test_the_tests_that_import_the_file_run_then_the_whole_suite_for_a_hand_written_one(self):
        rc, out, ran = self.run_all()
        self.assertEqual(rc, 0, out)
        self.assertIn("killed   g1: x\n         by FAILED src/gate.test.ts > the gate holds", out)
        self.assertIn("killed   gate.ts#f:logic:1: line 2: 'a' becomes 'BROKEN'", out)
        related = "vitest related --run src/gate.ts"
        self.assertEqual(ran, ["vitest run", related, "vitest run", related, "vitest run"])

    def test_a_file_no_import_shows_runs_the_whole_suite(self):
        self.mutant("x", "app.css", "b: c")
        rc, out, ran = self.run_all()
        self.assertEqual(rc, 1)
        self.assertIn("SURVIVED g1", out)
        self.assertEqual(ran[:2], ["vitest run", "vitest run"])

    def test_a_crash_and_a_hang_are_no_verdict(self):
        self.mutant("CRASH")
        rc, out, _ = self.run_all()
        self.assertEqual(rc, 1)
        self.assertIn("g1: NO VERDICT: x\n         no readable vitest report", out)
        self.mutant("hang")
        with mock.patch.object(r, "TIMEOUT_FLOOR_S", 1):
            rc, out, _ = self.run_all()
        self.assertEqual(rc, 1)
        self.assertIn("the suite hung", out)

    def test_a_changed_or_deleted_test_or_setting_selects_every_hand_written_mutant(self):
        self.base = self.commit()
        self.write("gate/src/app.css", "a { b: d }\n")
        self.assertEqual(self.changed(), [])
        self.write("gate/vite.config.ts", "x\n")
        self.assertEqual(self.changed(), ["g1"])
        self.base = self.git("rev-parse", "HEAD")
        (self.repo / "gate/src/gate.test.ts").unlink()
        self.assertEqual(self.changed(), ["g1"])

    def test_a_generator_that_fails_is_told(self):
        self.write("gate/scripts/mutants_ts.mjs", "throw new Error('no typescript')")
        self.assertRaisesRegex(r.DataError, "run npm ci there first", self.component)


CHECK = """import { test } from 'node:test';
import { appendFileSync } from 'node:fs';
import { allowed } from './gate.mjs';
appendFileSync('ran.txt', 'NAME\\n');
test('a ban is honoured', () => { if (allowed(true)) throw new Error('banned'); });
test('a later test', () => { appendFileSync('ran.txt', 'later\\n'); });
"""


class Node(Case):
    """The contracts' kind, with node itself."""

    def setUp(self):
        super().setUp()
        self.write("gate/gate.mjs", "export const allowed = (banned) => !banned;\nexport const spare = 1;\n")
        for n in ("a", "b"):
            self.write(f"gate/{n}.test.mjs", CHECK.replace("NAME", n))
        self.edits("!banned", "true")

    def edits(self, old, new):
        self.data({"kind": "node", "src": ".", "tests": [], "always": [], "groups": [
            {"group": n, "reason": "auth: a ban is honoured", "tests": [f"{n}.test.mjs"], "mutants": [
                {"id": f"{n}-1", "breaks": "x", "file": "gate.mjs", "edits": [[old, new]]}]} for n in ("a", "b")]})

    def component(self):
        return r.component("gate", self.repo)

    def run_ids(self, *ids):
        (self.repo / "gate/ran.txt").unlink(missing_ok=True)
        c = self.component()
        rc, out = quiet(c.run, [m for m in c.hand if m["id"] in ids])
        self.assertIn("!banned", (self.repo / "gate/gate.mjs").read_text())
        return rc, out, (self.repo / "gate/ran.txt").read_text().split()

    def test_a_mutant_runs_its_groups_file_up_to_the_first_failure(self):
        rc, out, ran = self.run_ids("a-1")
        self.assertEqual(rc, 0)
        self.assertIn("killed   a-1: x\n         by FAILED a.test.mjs > a ban is honoured", out)
        self.assertEqual(ran[:3], ["a", "later", "a"])  # the control run, then the mutant
        self.assertNotIn("b", ran)

    def test_two_groups_have_one_control_run_each_before_and_after(self):
        rc, _, ran = self.run_ids("a-1", "b-1")
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(ran.count("b"), 3)

    def test_a_survivor_fails_the_run(self):
        self.edits("spare = 1", "spare = 2")
        rc, out, _ = self.run_ids("a-1")
        self.assertEqual(rc, 1)
        self.assertIn("SURVIVED a-1", out)

    def test_a_file_that_does_not_load_and_a_hang_are_no_verdict(self):
        self.edits("!banned", "!banned; )")
        rc, out, _ = self.run_ids("a-1")
        self.assertEqual(rc, 1)
        self.assertIn("a-1: NO VERDICT", out)
        self.edits("!banned", "{ for (;;); }")
        with mock.patch.object(r, "TIMEOUT_FLOOR_S", 2):
            rc, out, _ = self.run_ids("a-1")
        self.assertEqual(rc, 1)
        self.assertIn("a-1: NO VERDICT: x\n         timeout: the suite hung", out)

    def test_a_failing_control_run_tries_nothing(self):
        self.write("gate/b.test.mjs", CHECK.replace("allowed(true)", "true").replace("NAME", "b"))
        rc, out, _ = self.run_ids("a-1", "b-1")
        self.assertEqual(rc, 2)
        self.assertNotIn("killed", out)

    def test_a_changed_test_file_selects_its_own_group(self):
        self.base = self.commit()
        self.write("gate/other.mjs", "x\n")
        self.assertEqual(self.changed(), [])
        self.write("gate/b.test.mjs", CHECK)
        self.assertEqual(self.changed(), ["b-1"])

    def test_a_changed_file_that_a_groups_tests_read_selects_that_group(self):
        d = json.loads((self.repo / "gate/mutation.json").read_text())
        d["groups"][0]["reads"] = ["world.json"]
        self.data(d)
        self.base = self.commit()
        self.write("gate/world.json", "{}")
        self.assertEqual(self.changed(), ["a-1"])

    def test_a_group_names_its_tests(self):
        d = json.loads((self.repo / "gate/mutation.json").read_text())
        del d["groups"][0]["tests"]
        self.data(d)
        self.assertEqual(self.component().check(), ["a: a group of this kind names its tests"])


class Selection(Case):
    def test_a_changed_line_selects_the_mutants_on_it(self):
        self.write("gate/src/gate/gate.py", SOURCE.replace("age < 18", "age < 21"))
        self.assertEqual(self.changed(), ["g1", "gate.allowed:compare:1", "gate.allowed:logic:1"])

    def test_a_new_source_file_selects_its_generated_mutants(self):
        self.write("gate/src/gate/extra.py", "def f(a):\n    return a > 1\n")
        self.assertEqual(self.changed(), ["extra.f:compare:1"])

    def test_a_change_elsewhere_selects_none(self):
        self.write("other.py", "x = 1\n")
        self.assertEqual(self.changed(), [])

    def test_a_changed_test_selects_every_hand_written_mutant(self):
        self.write("gate/tests/test_gate.py", TESTS + "\n")
        self.assertEqual(self.changed(), ["g1", "g2"])

    def test_a_changed_entry_selects_itself(self):
        data = json.loads(json.dumps(DATA))
        data["groups"][0]["mutants"][1]["edits"] = [["return True", "return False"]]
        self.data(data)
        self.assertEqual(self.changed(), ["g2"])

    def test_a_data_file_that_is_new_selects_every_hand_written_mutant(self):
        self.git("rm", "-q", "gate/mutation.json")
        self.base = self.commit()
        self.data(DATA)
        self.assertEqual(self.changed(), ["g1", "g2"])

    def test_the_generated_ones_are_capped_and_the_draw_repeats(self):
        self.write("gate/src/gate/gate.py", SOURCE + "".join(f"\n\ndef f{i}(a):\n    return a > {i}\n" for i in range(60)))
        first = self.changed()
        self.assertEqual(len(first), r.GENERATED_MAX)
        self.assertEqual([m["id"] for m in quiet(self.component().changed, self.base)[0]], first)
        self.write("other.py", "x = 1\n")
        self.assertNotEqual(self.changed(), first)

    def test_what_the_base_branch_gained_selects_nothing(self):
        start = self.git("rev-parse", "HEAD")
        self.write("gate/tests/test_gate.py", TESTS + "\n# main moves on\n")
        tip = self.commit()
        self.git("checkout", "-q", start)
        self.write("gate/src/gate/gate.py", SOURCE.replace("+= 1", "+= 2"))
        self.commit()
        self.assertEqual([m["id"] for m in quiet(self.component().changed, tip)[0]], ["gate.count:add:1"])

    def test_a_base_that_cannot_be_read_selects_the_full_set(self):
        c = self.component()
        with mock.patch.object(r.guarded_mutation, "night_of", return_value=3):
            self.assertEqual(quiet(c.changed, "0" * 40)[0], quiet(c.nightly, 3)[0])

    def test_the_nights_are_the_data_files(self):
        self.data(DATA | {"nights": 3})
        c = self.component()
        c.generated = list(range(6))
        self.assertEqual(quiet(c.nightly, 4)[0][2:], [1, 4])

    def test_seven_nights_run_each_generated_mutant_once_and_the_others_every_night(self):
        c, seen = self.component(), []
        for night in range(100, 100 + r.NIGHTS):
            todo = quiet(c.nightly, night)[0]
            self.assertEqual(todo[:2], c.hand)
            seen += [m["id"] for m in todo[2:]]
        self.assertEqual(sorted(seen), sorted(m["id"] for m in c.generated))


class Run(Case):
    def run_ids(self, *ids):
        c = self.component()
        return quiet(c.run, [m for m in c.hand + c.generated if m["id"] in ids])

    def test_killed_and_restored(self):
        rc, out = self.run_ids("g1", "g2", "gate.allowed:compare:1")
        self.assertEqual(rc, 0, out)
        self.assertEqual(out.count("killed "), 3)
        self.assertEqual((self.repo / "gate/src/gate/gate.py").read_text("utf-8"), SOURCE)

    def test_a_hand_written_survivor_fails_the_run(self):
        self.write("gate/tests/test_gate.py", TESTS.replace("    assert gate.allowed(30, True) is False\n", ""))
        rc, out = self.run_ids("g1", "g2")
        self.assertEqual(rc, 1)
        self.assertIn("SURVIVED g1", out)
        self.assertIn("1 mutant(s) survived: g1", out)

    def test_a_generated_survivor_is_listed_and_fails_nothing(self):
        import mutation_outcome
        rc, out = self.run_ids("g1", "gate.count:add:1")
        self.assertEqual(rc, 0)
        self.assertIn("advisory: 1 generated mutant(s) went unnoticed: gate.count:add:1", out)
        self.assertEqual(mutation_outcome.classify(rc, out)[0], "ok")

    def test_a_failing_control_run_tries_nothing(self):
        self.write("gate/tests/test_gate.py", "def test_x():\n    assert False\n")
        rc, out = self.run_ids("g1")
        self.assertEqual(rc, 2)
        self.assertNotIn("killed", out)

    def test_a_kill_needs_a_named_failing_test(self):
        import mutation_outcome
        self.write("gate/src/gate/gate.py", SOURCE + "\n\nLIMIT = 1\n")
        data = json.loads(json.dumps(DATA))
        data["groups"][0]["mutants"][0]["edits"] = [["LIMIT = 1", "LIMIT = 1 / 0"]]  # no test can be collected
        self.data(data)
        rc, out = self.run_ids("g1", "g2")
        self.assertEqual(rc, 1)
        self.assertIn("g1: NO VERDICT", out)
        self.assertIn("no named failing test for: g1", out)
        self.assertEqual(mutation_outcome.classify(rc, out)[0], "inconclusive")

    def test_a_hang_is_no_verdict_and_a_generated_one_fails_nothing(self):
        c = self.component()
        hang = (124, "FAILED tests/x.py::y\ntimeout: the suite hung under this mutant")
        for ids, want in ((("g1",), 1), (("gate.count:add:1",), 0)):
            with mock.patch.object(r.Component, "tests", side_effect=[(0, ""), hang, (0, "")]):
                rc, out = quiet(c.run, [m for m in c.hand + c.generated if m["id"] in ids])
            self.assertEqual((rc, "NO VERDICT" in out), (want, True))

    def test_a_control_run_that_fails_afterwards_fails_the_run(self):
        with mock.patch.object(r.Component, "tests", side_effect=[(0, ""), (1, "FAILED x"), (1, "FAILED y")]):
            rc, out = self.run_ids("g1")
        self.assertEqual(rc, 2)
        self.assertIn("control run FAILED after the mutants", out)

    def test_a_group_with_tests_of_its_own_runs_those_and_their_control(self):
        self.write("gate/tests/test_gate.py", TESTS.replace("True) is False\n", "True) is False or True\n"))
        self.write("gate/other/test_ban.py", TESTS)
        data = json.loads(json.dumps(DATA))
        data["groups"][0]["mutants"].pop()
        self.data(data)
        self.assertEqual(self.run_ids("g1")[0], 1)
        data["groups"][0]["tests"] = ["other"]
        self.data(data)
        rc, out = self.run_ids("g1")
        self.assertEqual(rc, 0, out)
        self.assertIn("by FAILED other/test_ban.py", out)
        self.write("gate/other/test_ban.py", "def test_x():\n    assert False\n")
        rc, out = self.run_ids("g1")
        self.assertEqual(rc, 2)
        self.assertIn("control run FAILED on other", out)
        self.assertNotIn("killed", out)

    def test_a_hang_is_cut_short_by_what_the_control_run_took(self):
        c = self.component()
        with mock.patch.dict(os.environ, {"MUTATION_TIMEOUT_S": "1800"}):
            self.assertEqual(c.limit(), 1800)  # the control run itself
            for took, want in ((5, 120), (100, 400), (900, 1800)):
                c.control_s = took
                self.assertEqual(c.limit(), want)
        limits, clock = [], iter((0, 100))
        with mock.patch.dict(os.environ, {"MUTATION_TIMEOUT_S": "1800"}), mock.patch.object(r.time, "monotonic", lambda: next(clock)), \
                mock.patch.object(c, "tests", lambda only=None: (limits.append(c.limit()), (0, ""))[1]):
            c.control_s = None
            quiet(c.run, c.hand[:1])
        self.assertEqual(limits, [1800, 400, 1800])

    def test_nothing_selected_starts_no_tests(self):
        with mock.patch.object(r.Component, "tests", side_effect=AssertionError):
            self.assertEqual(self.run_ids()[0], 0)


class Narrow(Case):
    A, B = "tests/test_gate.py::test_allowed", "tests/test_gate.py::test_count"

    def setUp(self):
        super().setUp()
        self.data(DATA | {"narrow": True})
        self.c = self.component()
        self.ran = []

    def judge(self, mid, cmap, *results):
        results = list(results)

        def tests(only=None):
            self.ran.append(only)
            return results.pop(0)
        m = next(m for m in self.c.hand + self.c.generated if m["id"] == mid)
        with mock.patch.object(self.c, "tests", tests):
            return self.c.judge(m, cmap)[0]

    def map(self, **lines):
        return mutation_cov.CovMap({"gate.py": {int(k[1:]): v for k, v in lines.items()}})

    def test_a_mutant_runs_the_tests_that_reach_its_lines(self):
        failed = (1, "FAILED tests/x.py::y - no")
        cmap = self.map(l5={self.A}, l13={self.B})
        self.assertEqual(self.judge("g1", cmap, failed), "killed")
        self.assertEqual(self.judge("gate.count:add:1", cmap, failed), "killed")
        self.assertEqual(self.ran, [[self.A], [self.B]])

    def test_a_survivor_of_those_runs_the_whole_suite_before_it_counts(self):
        cmap = self.map(l5={self.A})
        self.assertEqual(self.judge("g1", cmap, (0, ""), (1, "FAILED tests/x.py::y - no")), "killed")
        self.assertEqual(self.judge("g1", cmap, (0, ""), (0, "")), "survived")
        self.assertEqual(self.ran, [[self.A], None, [self.A], None])

    def test_a_place_that_is_not_on_the_map_runs_the_whole_suite_once(self):
        self.assertEqual(self.judge("g1", self.map(l13={self.B}), (0, "")), "survived")
        self.assertEqual(self.judge("g1", None, (0, "")), "survived")
        self.assertEqual(self.ran, [None, None])

    def test_a_generated_mutant_never_runs_the_whole_suite_when_there_is_a_map(self):
        cmap = self.map(l13={self.B})
        self.assertEqual(self.judge("gate.count:add:1", cmap, (0, "")), "survived")
        self.assertEqual(self.judge("gate.allowed:logic:1", cmap), "survived")
        self.assertEqual(self.ran, [[self.B]])
        self.assertEqual(self.judge("gate.count:add:1", None, (0, "")), "survived")
        self.assertEqual(self.ran, [[self.B], None])

    def test_the_whole_suite_restores_the_file_as_well(self):
        self.judge("g1", self.map(l5={self.A}), (0, ""), (0, ""))
        self.assertEqual((self.repo / "gate/src/gate/gate.py").read_text("utf-8"), SOURCE)

    def test_a_file_outside_the_source_directory(self):
        self.write("gate/scripts/tool.py", "READ_ONLY = True\n")
        self.data({"narrow": True, "src": "src/gate", "tests": [], "always": [], "groups": [{"group": "t", "reason": "rule of AGENTS.md: x", "mutants": [
            {"id": "tool-1", "breaks": "writes", "file": "../../scripts/tool.py", "edits": [["True", "False"]]}]}]})
        self.base = self.commit()
        self.assertEqual(self.component().check(), [])
        self.write("gate/scripts/tool.py", "READ_ONLY = True  # x\n")
        self.assertEqual(self.changed(), ["tool-1"])


class Command(unittest.TestCase):
    def main(self, *argv, **env):
        with mock.patch.dict(os.environ, env):
            return quiet(r.main, list(argv))

    def test_an_unknown_component_or_id_is_an_error(self):
        self.assertEqual(self.main("nothing")[0], 2)
        rc, out = self.main("capture", "k1", "zz9")
        self.assertEqual((rc, out), (2, "no such mutant: zz9\n"))

    def test_shards_split_the_list(self):
        whole = self.main("capture", "--list")[1].splitlines()
        parts = [self.main("capture", "--list", MUTATION_SHARD=f"{i}/3")[1].splitlines()[1:] for i in (1, 2, 3)]
        self.assertEqual(sorted(sum(parts, [])), sorted(whole))
        self.assertTrue(all(parts))
        self.assertEqual(self.main("capture", "--list", MUTATION_SHARD="4/3")[0], 2)

    def test_list_and_count(self):
        self.assertRegex(self.main("capture", "k1", "--list")[1], r"^k1: a capture exactly the window old is deleted\n$")
        self.assertEqual(self.main("capture", "k1", "k2", "--count", GITHUB_OUTPUT="")[1], "2\n")

    @mock.patch.object(r.mutation_select, "merge_base", lambda base, log: base)  # no fetch in a shallow checkout
    def test_a_ci_run_takes_the_change_or_with_no_base_the_full_set(self):
        got = {(ci, base): self.main("capture", "--list", *ci, MUTATION_BASE=base)[1].count("\n") for ci in ((), ("--ci",)) for base in ("", "HEAD")}
        c = r.component("capture") if hasattr(r, "component") else r.Component("capture")
        self.assertEqual(got[(), ""], len(c.hand + c.generated))
        self.assertGreater(got[("--ci",), ""], len(c.hand))
        self.assertLess(got[("--ci",), ""], len(c.hand) + len(c.generated) // 4)
        self.assertLess(got[("--ci",), "HEAD"], len(c.hand))
        self.assertEqual(got[("--ci",), "HEAD"], got[(), "HEAD"])


if __name__ == "__main__":
    unittest.main()
