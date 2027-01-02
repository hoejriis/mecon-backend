import os
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import ci_gate as g  # noqa: E402

WF = os.path.join(os.path.dirname(__file__), "..", ".github", "workflows")


def ok(name, n=5):
    return {f"verdict/{name}": ("success", f"tests={n}")}



# Issue #443: each set of mutation shards, and each job that runs a whole set, with the go job that decides for it.
SHARDS = {
    "core.yml": {"mutation": "mutation-go", "jobs-mutation": "jobs-mutation-go",
                 "mutation-changed": "mutation-changed-go", "jobs-mutation-changed": "jobs-mutation-changed-go"},
    "reader-backend.yml": {"mutation": "mutation-go"},
    "connector.yml": {"mutation": "mutation-go"},
    "contracts.yml": {"mutation": "mutation-go", "mutation-changed": "mutation-changed-go"},
    "ci.yml": {"reader-mutation-shard": "reader-mutation-go"},
}


class Decide(unittest.TestCase):
    def test_docs_only_green_without_component_jobs(self):
        paths = g.load_paths(WF)
        files = ["docs/DEVELOPMENT.md", "README.md"]
        plan = g.components_for(files, paths)
        self.assertEqual(plan, set())
        self.assertEqual(g.decide(plan, {})[0], "pass")

    def test_core_changed_and_ran(self):
        st = {**ok("core", 120), "core / test (pull_request)": ("success", "Successful"),
              "core / mutation-all (pull_request)": ("success", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "pass")

    def test_core_changed_test_skipped(self):
        st = {"core / test (pull_request)": ("success", "Has been skipped")}  # skipped reports success
        v, why = g.decide({"core"}, st)
        self.assertEqual(v, "fail")
        self.assertIn("no verdict", why[0])

    def test_core_changed_no_verdict_ever(self):
        self.assertEqual(g.decide({"core"}, {})[0], "wait")
        v, why = g.decide({"core"}, {})  # never reported: pending forever, which blocks the merge
        self.assertEqual(v, "wait")
        self.assertIn("has not reported", why[0])

    def test_zero_tests_red(self):
        self.assertEqual(g.decide({"core"}, ok("core", 0))[0], "fail")
        self.assertEqual(g.decide({"core"}, {"verdict/core": ("success", "")})[0], "fail")

    def test_failed_verdict_and_failed_native(self):
        self.assertEqual(g.decide({"core"}, {"verdict/core": ("failure", "tests=0")})[0], "fail")
        st = {**ok("core"), "core / test (push)": ("failure", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "fail")

    def test_running_waits_then_passes(self):
        st = {"core / test (pull_request)": ("pending", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "wait")
        st = {**ok("core"), "core / mutation-all (pull_request)": ("pending", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "wait")
        self.assertEqual(g.decide({"core"}, ok("core"))[0], "wait")  # aggregate not reported yet

    def test_extra_job_red_is_red(self):
        st = {**ok("core"), "core / mutation-all (pull_request)": ("failure", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "fail")

    def test_advisory_red_stays_green(self):
        st = {"verdict/connector": ("success", "tests=5 await=none"), "connector / measure (pull_request)": ("failure", ""),
              "connector / install-test (pull_request)": ("error", ""),
              "images / publish (push)": ("failure", ""), "release / release (push)": ("failure", "")}
        self.assertEqual(g.decide({"connector"}, st)[0], "pass")

    def test_other_component_red_does_not_gate_unchanged(self):
        st = {**ok("core"), "core / mutation-all (pull_request)": ("success", ""),
              "capture / test (pull_request)": ("failure", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "pass")

    def test_one_bad_among_many_fails(self):
        self.assertEqual(g.decide({"core", "capture"}, ok("core"))[0], "wait")
        v, why = g.decide({"core", "capture"}, {**ok("core"), "capture / test (push)": ("success", "skipped")})
        self.assertEqual(v, "fail")

    def test_prefix_does_not_confuse_jobs(self):
        # "reader-backend / test" must not satisfy the Reader's context lookup, nor "core / image" match "core / i"
        self.assertIsNone(g.find_native({"reader-backend / test (push)": ("success", "")}, "CI", "reader"))
        self.assertIsNone(g.find_native({"core / image-x (push)": ("failure", "")}, "core", "image"))

    def test_failed_verdict_with_tests_is_red(self):
        self.assertEqual(g.decide({"core"}, {"verdict/core": ("failure", "tests=50")})[0], "fail")

    def test_red_beats_waiting(self):
        st = {"verdict/core": ("failure", "tests=5")}
        self.assertEqual(g.decide({"core", "capture"}, st)[0], "fail")

    def test_unknown_component_red(self):
        self.assertEqual(g.decide({"nope"}, {})[0], "fail")

    def test_rerun_of_a_green_verdict_job_waits_until_it_ends(self):
        # Issue #226: the old verdict says success, the re-run job's own status is pending again, posted after the
        # verdict: not a pass.
        st = g.Statuses({**ok("core", 9), "core / test (pull_request)": ("pending", ""),
                         "core / mutation-all (pull_request)": ("success", "")},
                        ids={"verdict/core": 5, "core / test (pull_request)": 9, "core / mutation-all (pull_request)": 6})
        v, why = g.decide({"core"}, st)
        self.assertEqual(v, "wait")
        self.assertIn("running", why[0])
        st["core / test (pull_request)"] = ("success", "")
        self.assertEqual(g.decide({"core"}, st)[0], "pass")

    def test_a_pending_native_row_older_than_the_verdict_does_not_block(self):
        # The job posted its verdict and is still natively pending while its last steps end: that pending row is
        # older than the verdict, so the verdict stands (else another component's evaluation in that window would
        # leave the gate pending for good).
        st = g.Statuses({**ok("capture", 4), "capture / test (pull_request)": ("pending", "")},
                        ids={"capture / test (pull_request)": 3, "verdict/capture": 7})
        self.assertEqual(g.decide({"capture"}, st)[0], "pass")
        # a native pending row with no verdict at all always waits
        self.assertEqual(g.decide({"capture"}, {"capture / test (pull_request)": ("pending", "")})[0], "wait")

    def test_pending_verdict_waits(self):
        st = {"verdict/core": ("pending", ""), "core / test (pull_request)": ("success", "")}
        self.assertEqual(g.decide({"core"}, st)[0], "wait")


class Plan(unittest.TestCase):
    def test_every_workflow_paths_readable_and_pr_equals_push(self):
        paths = g.load_paths(WF)
        self.assertEqual(set(paths), set(g.COMPONENTS))
        import re
        for name, (_w, fname, _j, _a) in g.COMPONENTS.items():
            text = open(os.path.join(WF, fname), encoding="utf-8").read()
            lists = re.findall(r"^    paths:\s*\[(.*?)\]\s*$", text, re.M)
            self.assertEqual(len(lists), 2, fname)
            self.assertEqual(lists[0], lists[1], fname)

    def test_main_runs_group_by_commit(self):
        # A per-ref group on main makes each merge's run wait for every
        # older main run of that workflow; main runs group by commit, and
        # by event, so a schedule or dispatch run of the same commit
        # neither waits for nor replaces its push run.
        import re
        per_commit = ("${{ github.event_name }}-"
                      "${{ github.event_name == 'pull_request' && github.ref || github.sha }}")
        pr_only = "${{ github.event_name == 'pull_request' }}"
        # A workflow with a schedule groups its scheduled runs in one 'nightly' group that cancels the older run, so held
        # nightlies cannot pile up; its push runs still group by commit and are never cancelled.
        nightly = ("${{ github.event_name }}-"
                   "${{ github.event_name == 'pull_request' && github.ref || github.event_name == 'schedule' && 'nightly' || github.sha }}")
        pr_or_nightly = "${{ github.event_name == 'pull_request' || github.event_name == 'schedule' }}"
        # A workflow that label events start: such a run queues behind the head's run in progress (Issue #400).
        checked = 0
        for fname in sorted(os.listdir(WF)):
            if not fname.endswith((".yml", ".yaml")) or fname == "auto-tag.yml":
                continue
            text = open(os.path.join(WF, fname), encoding="utf-8").read()
            block = re.search(r"^concurrency:\n((?:  .*\n)+)", text, re.M)
            if not block:
                continue
            checked += 1
            group = re.search(r"^  group:\s*(.+?)\s*$", block.group(1), re.M)
            cancel = re.search(r"^  cancel-in-progress:\s*(.+?)\s*$", block.group(1), re.M)
            self.assertIsNotNone(group, fname)
            scheduled = re.search(r"^  schedule:", text, re.M) is not None
            self.assertTrue(group.group(1).endswith("-" + (nightly if scheduled else per_commit)), (fname, group.group(1)))
            self.assertIsNotNone(cancel, fname)
            if "labeled" in text:  # Inherit.test_which_label_events_cancel_the_run_in_progress reads these
                continue
            self.assertEqual(cancel.group(1), pr_or_nightly if scheduled else pr_only, fname)
        self.assertGreaterEqual(checked, len(g.COMPONENTS))

    def test_core_and_shared_paths(self):
        paths = g.load_paths(WF)
        self.assertEqual(g.components_for(["core/src/x.py"], paths) & {"core"}, {"core"})
        self.assertIn("reader-backend", g.components_for(["core/src/mecon_core/a.py"], paths))
        self.assertEqual(g.components_for(["core/README.md"], paths) & {"capture"}, set())
        self.assertEqual(g.components_for(["docs/X.md", ".github/workflows/gate.yml", "scripts/ci_gate.py"], paths), set())

    def test_documentation_starts_no_component_except_contracts(self):
        paths = g.load_paths(WF)
        docs = ["core/README.md", "reader/src/ble/README.md", "capture/docs/NOTES.md", "docs/X.md", "README.md"]
        self.assertEqual(g.components_for(docs, paths), set())
        # the contracts checks read each contract's README, so a change to one still runs them
        self.assertEqual(g.components_for(["contracts/federation/v1/README.md"], paths), {"contracts"})
        # a code change beside documentation still selects its component
        self.assertEqual(g.components_for(["core/README.md", "core/src/x.py"], paths) & {"core"}, {"core"})

    def test_negated_patterns_are_ordered_and_the_last_match_decides(self):
        c = g.compile_paths(["core/**", "!**/*.md", "!docs/**"])
        self.assertTrue(g.path_matches("core/src/a.py", c))
        self.assertFalse(g.path_matches("core/README.md", c))
        self.assertFalse(g.path_matches("README.md", c))
        self.assertFalse(g.path_matches("other/a.py", c))
        # a later positive pattern re-includes what an earlier `!` excluded
        c = g.compile_paths(["core/**", "!**/*.md", "core/NOTES.md"])
        self.assertTrue(g.path_matches("core/NOTES.md", c))
        self.assertFalse(g.path_matches("core/README.md", c))
        # a list with no `!` behaves as before
        self.assertTrue(g.path_matches("core/README.md", g.compile_paths(["core/**"])))

    def test_every_component_workflow_but_contracts_ends_its_filter_with_the_documentation_exclusions(self):
        paths = g.load_paths(WF)
        for name, pats in paths.items():
            if name == "contracts":
                # its checks read READMEs, so documentation still starts it; only the archive (Issue #399) does not
                self.assertEqual([p for p in pats if p.startswith("!")], ["!contracts/archive/**"])
            else:
                self.assertEqual(pats[-2:], ["!**/*.md", "!docs/**"], name)

    def test_planted_empty_plan_is_red(self):
        paths = g.load_paths(WF)
        with self.assertRaises(g.PlanError):
            g.verify_plan(["core/src/a.py"], [], paths)
        g.verify_plan(["core/src/a.py"], sorted(g.components_for(["core/src/a.py"], paths)), paths)
        with self.assertRaises(g.PlanError):
            g.verify_plan([], ["bogus"], paths)

    def test_empty_or_unreadable_filter_is_red(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(g.PlanError):
                g.load_paths(d)
            for _n, (_w, fname, _j, _a) in g.COMPONENTS.items():
                open(os.path.join(d, fname), "w").write("on:\n  pull_request:\n    branches: [main]\n")
            with self.assertRaises(g.PlanError):
                g.load_paths(d)

    def test_plan_longer_than_the_status_description_is_refused(self):
        self.assertEqual(g.encode_plan([]), "none")
        self.assertEqual(g.encode_plan(["core", "capture"]), "core,capture")
        # every component at once fits today
        self.assertLessEqual(len(g.encode_plan(sorted(g.COMPONENTS))), g.DESCRIPTION_CAP)
        with self.assertRaises(g.PlanError):
            g.encode_plan(["a" * (g.DESCRIPTION_CAP + 1)])
        with self.assertRaises(g.PlanError):
            g.encode_plan(["x" * 70, "y" * 70])  # 141 with the comma

    def test_glob(self):
        rx = g.glob_re("core/**")
        self.assertTrue(rx.match("core/a/b.py"))
        self.assertFalse(rx.match("core2/a.py"))
        self.assertTrue(g.glob_re("deploy/Caddyfile").match("deploy/Caddyfile"))
        self.assertFalse(g.glob_re("deploy/Caddyfile").match("deploy/Caddyfile.bak"))
        self.assertFalse(g.glob_re("a/*.py").match("a/b/c.py"))
        self.assertTrue(g.glob_re("a/*.py").match("a/b.py"))
        self.assertFalse(g.glob_re("a.b").match("axb"))


class Counting(unittest.TestCase):
    def _w(self, d, name, text):
        p = os.path.join(d, name)
        open(p, "w", encoding="utf-8").write(text)
        return p

    def test_junit_counts_ran_not_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            p = self._w(d, "a.xml", '<testsuites><testsuite tests="10" skipped="3" failures="0"/></testsuites>')
            self.assertEqual(g.count_tests([p]), 7)
            q = self._w(d, "b.xml", '<testsuite tests="4" skipped="4"/>')
            self.assertEqual(g.count_tests([q]), 0)

    def test_logs(self):
        with tempfile.TemporaryDirectory() as d:
            v = self._w(d, "v.log", " Test Files  3 passed (3)\n      Tests  42 passed (42)\n")
            n = self._w(d, "n.log", "# tests 9\n# pass 9\n# fail 0\n")
            s = self._w(d, "s.log", "ℹ tests 9\nℹ pass 8\nℹ fail 1\n")
            self.assertEqual(g.count_tests(logs=[v]), 42)
            self.assertEqual(g.count_tests(logs=[n]), 9)
            self.assertEqual(g.count_tests(logs=[s]), 8)
            self.assertEqual(g.count_tests(logs=[self._w(d, "e.log", "no summary\n")]), 0)

    def test_unittest_logs_count_only_runs_that_end_ok(self):
        with tempfile.TemporaryDirectory() as d:
            ok = self._w(d, "u.log", "....\n----------------------------------------------------------------------\nRan 83 tests in 1.204s\n\nOK\n")
            skip = self._w(d, "k.log", "Ran 10 tests in 0.5s\n\nOK (skipped=3)\n")
            one = self._w(d, "o.log", "Ran 1 test in 0.001s\n\nOK\n")
            bad = self._w(d, "f.log", "Ran 12 tests in 0.3s\n\nFAILED (failures=1)\n")
            two = self._w(d, "t.log", "Ran 4 tests in 0.1s\n\nOK\nRan 5 tests in 0.2s\n\nOK (skipped=1, expected failures=1)\n")
            self.assertEqual(g.count_tests(logs=[ok]), 83)
            self.assertEqual(g.count_tests(logs=[skip]), 7)
            self.assertEqual(g.count_tests(logs=[one]), 1)
            self.assertEqual(g.count_tests(logs=[bad]), 0)
            self.assertEqual(g.count_tests(logs=[two]), 8)


class Statuses(unittest.TestCase):
    def test_newest_per_context_and_paging(self):
        rows = [{"id": i, "context": "c", "status": "pending" if i < 60 else "success", "description": "d"}
                for i in range(1, 61)]
        calls = []

        def api(method, path):
            calls.append(path)
            page = int(path.split("page=")[1].split("&")[0])
            return rows[(page - 1) * 50: page * 50]
        self.assertEqual(g.latest_statuses(api, "o/r", "s"), {"c": ("success", "d")})
        self.assertEqual(len(calls), 2)

    def test_the_plan_is_read_past_500_rows(self):
        # Issue #380: 758 rows on one pull request head; the plan, posted first, sits on the last page (newest first).
        f = forge_with_plan("core")
        for i in range(757):
            f.put(f"shard/{i % 40}", "success", "")
        f.put("verdict/core", "success", "tests=9")
        st = g.latest_statuses(f, "o/r", "s")
        self.assertEqual(st["gate/plan"], ("success", "core"))
        self.assertEqual(g.evaluate_and_post(f, "o/r", "s", ("core", "mutation-all", "success"))[0], "pass")
        self.assertEqual(f.gate(), "success")

    def test_a_read_that_hits_the_cap_is_red_not_short(self):
        def api(method, path):
            return [{"id": 1, "context": "c", "status": "success", "description": ""}] * 50
        with self.assertRaises(g.PlanError):
            g.latest_statuses(api, "o/r", "s", pages=3)


class FakeForge:
    """In-memory commit statuses: POST appends a row with the next id, GET lists newest first (paged)."""
    def __init__(self):
        self.rows, self.posts = [], []

    def __call__(self, method, path, body=None):
        if method == "POST":
            self.rows.append({"id": len(self.rows) + 1, "context": body["context"], "status": body["state"],
                              "description": body["description"]})
            self.posts.append((body["context"], body["state"]))
            return {}
        page = int(path.split("page=")[1].split("&")[0])
        rows = list(reversed(self.rows))
        return rows[(page - 1) * 50: page * 50]

    def gate(self):
        return [r for r in self.rows if r["context"] == "gate"][-1]["status"]

    def put(self, ctx, state, desc="", url=""):
        self.rows.append({"id": len(self.rows) + 1, "context": ctx, "status": state, "description": desc,
                          "target_url": url})


def forge_with_plan(plan="core"):
    f = FakeForge()
    f.put("gate/plan", "success", plan)
    return f


class Evaluate(unittest.TestCase):
    def test_no_plan_yet_posts_nothing(self):
        f = FakeForge()
        f.put("verdict/core", "success", "tests=3")
        self.assertIsNone(g.evaluate_and_post(f, "o/r", "s"))
        self.assertEqual(f.posts, [])

    def test_docs_only_plan_is_success(self):
        f = forge_with_plan("none")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "success")

    def test_pending_until_everything_reported(self):
        f = forge_with_plan("core")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "pending")
        f.put("verdict/core", "success", "tests=9")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "pending")  # aggregate not finished
        g.evaluate_and_post(f, "o/r", "s", ("core", "mutation-all", "success"))
        self.assertEqual(f.gate(), "success")

    def test_two_finishers_either_order_same_final_state(self):
        # two components: within one, the aggregate needs the test job, so it always ends after the verdict
        finals = []
        for order in ("test-first", "agg-first"):
            f = forge_with_plan("capture,core")
            f.put("verdict/core", "success", "tests=9")
            g.evaluate_and_post(f, "o/r", "s")
            steps = [lambda: (f.put("verdict/capture", "success", "tests=9"), g.evaluate_and_post(f, "o/r", "s")),
                     lambda: (g.evaluate_and_post(f, "o/r", "s", ("core", "mutation-all", "success")),
                              f.put("core / mutation-all (pull_request)", "success"))]  # native row lands after the step
            for step in (steps if order == "test-first" else reversed(steps)):
                step()
            finals.append(f.gate())
        self.assertEqual(finals, ["success", "success"])

    def test_stale_pending_post_is_corrected(self):
        # An evaluation read before the verdict landed and posts pending after the other finisher's success.
        f = forge_with_plan("core")
        f.put("verdict/core", "success", "tests=9")
        f.put("core / mutation-all (pull_request)", "success")
        f.put("gate", "pending", "stale")  # newest gate row is stale
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "success")

    def test_red_cases_post_failure(self):
        for rows in ([("verdict/core", "failure", "tests=0")], [("verdict/core", "success", "tests=0")],
                     [("verdict/core", "success", "tests=4"), ("core / mutation-all (push)", "failure", "")]):
            f = forge_with_plan("core")
            for r in rows:
                f.put(*r)
            g.evaluate_and_post(f, "o/r", "s")
            self.assertEqual(f.gate(), "failure", rows)

    def test_test_job_never_runs_stays_pending(self):
        f = forge_with_plan("core")
        g.evaluate_and_post(f, "o/r", "s", ("core", "mutation-all", "success"))
        self.assertEqual(f.gate(), "pending")

    def test_override_replaces_the_pending_native_row(self):
        st = {"core / mutation-all (push)": ("pending", "")}
        out = g.override_native(st, "core", "mutation-all", "failure")
        self.assertEqual(g.find_native(out, "core", "mutation-all"), "failure")
        # the override is the newest fact, newer than any row read
        st = g.Statuses({"core / test (push)": ("pending", ""), "verdict/core": ("success", "tests=3")},
                        ids={"core / test (push)": 40, "verdict/core": 12})
        out = g.override_native(st, "core", "test", "pending")
        self.assertTrue(g.newer(out, "core / test (self)", "verdict/core"))
        self.assertNotIn("core / test (push)", out.ids)

    def test_another_components_evaluation_in_the_post_step_window_does_not_stick_the_gate(self):
        # Plan capture,processing, neither with an aggregate job. capture's verdict step posted success while its job
        # is still natively pending (its last steps run); processing's verdict step then evaluates. Nothing evaluates
        # after that, so the gate must be final now.
        f = forge_with_plan("capture,processing")
        f.put("capture / test (pull_request)", "pending")
        f.put("processing / test (pull_request)", "pending")
        f.put("verdict/capture", "success", "tests=4")
        g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "success"))
        f.put("verdict/processing", "success", "tests=6")
        g.evaluate_and_post(f, "o/r", "s", ("processing", "test", "success"))
        self.assertEqual(f.gate(), "success")

    def test_rerun_flow_on_the_forge(self):
        # green, then the job is re-run: its first step turns the gate pending; the forge's own pending row keeps it
        # pending; the re-run's verdict step ends it with that run's result.
        f = forge_with_plan("capture")
        f.put("capture / test (pull_request)", "pending")
        f.put("verdict/capture", "success", "tests=4")
        g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "success"))
        f.put("capture / test (pull_request)", "success")
        self.assertEqual(f.gate(), "success")
        g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "pending"))  # start step of the re-run
        self.assertEqual(f.gate(), "pending")
        f.put("capture / test (pull_request)", "pending")  # the forge's row for the re-run
        g.evaluate_and_post(f, "o/r", "s")  # anyone evaluating in between
        self.assertEqual(f.gate(), "pending")
        f.put("verdict/capture", "failure", "tests=0")
        g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "failure"))
        self.assertEqual(f.gate(), "failure")

    def test_idempotent_no_repost(self):
        f = forge_with_plan("none")
        g.evaluate_and_post(f, "o/r", "s")
        n = len(f.posts)
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(len(f.posts), n)

    def test_read_again_corrects_a_race(self):
        # Another finisher's verdict lands after this evaluation read but before it posts.
        f = forge_with_plan("capture,core")
        f.put("verdict/core", "success", "tests=9")
        f.put("core / mutation-all (pull_request)", "success")
        reads = []
        inner = f.__call__

        def racy(method, path, body=None):
            out = inner(method, path, body)
            if method == "GET" and not reads:
                reads.append(1)
                f.put("verdict/capture", "success", "tests=9")
            return out
        g.evaluate_and_post(racy, "o/r", "s")
        self.assertEqual(f.gate(), "success")

    def test_job_state_mapping(self):
        self.assertEqual(g._job_state("success"), "success")
        self.assertEqual(g._job_state("failure"), "failure")
        self.assertEqual(g._job_state("cancelled"), "pending")  # no verdict (Issue #404)
        self.assertEqual(g._job_state("nonsense"), "error")
        self.assertEqual(g._job_state("pending"), "pending")

    def test_a_cancelled_job_waits_and_is_never_red_or_green(self):
        # Issue #404: the forge posts a cancelled job as `failure`, "Has been cancelled".
        gone = ("failure", "Has been cancelled")
        test, agg = "core / test (pull_request)", "core / mutation-all (pull_request)"
        v, why = g.decide({"core"}, {test: gone, agg: gone})
        self.assertEqual((v, why), ("wait", ["core: test was cancelled: run it again"]))
        # an earlier run's green verdict does not count for a later run that was cancelled
        st = g.Statuses({"verdict/core": ("success", "tests=5"), test: gone, agg: ("success", "")}, ids={"verdict/core": 5, test: 9, agg: 6})
        self.assertEqual(g.decide({"core"}, st)[0], "wait")
        # the tests passed, then the mutation set was cancelled
        self.assertEqual(g.decide({"core"}, {"verdict/core": ("success", "tests=5"), test: ("success", ""), agg: gone})[0], "wait")
        # a real failure beside a cancelled job, or with any other description, stays red
        self.assertEqual(g.decide({"core"}, {test: ("failure", "Failing after 3m"), agg: gone})[0], "fail")
        self.assertEqual(g.decide({"core", "capture"}, {test: gone, "capture / test (pull_request)": ("failure", "Failing after 3m")})[0], "fail")

    def test_a_cancelled_verdict_job_posts_a_pending_verdict_and_the_next_run_settles_it(self):
        import contextlib
        import io
        from unittest import mock
        f = forge_with_plan("capture")
        with tempfile.TemporaryDirectory() as d:
            log = os.path.join(d, "log")
            with open(log, "w", encoding="utf-8") as fh:
                fh.write("Ran 7 tests in 0.1s\n\nOK\n")
            for word, verdict, gate in (("success", "success", "success"), ("cancelled", "pending", "pending"),
                                        ("success", "success", "success"), ("failure", "failure", "failure")):
                with mock.patch.object(g, "make_api", lambda *_: f), mock.patch.dict(os.environ, {"GH_TOKEN": "x"}), \
                        contextlib.redirect_stdout(io.StringIO()):
                    g.main(["verdict", "--component", "capture", "--state", word, "--api", "u", "--repo", "o/r", "--sha", "s", "--log", log])
                self.assertEqual(g.latest_statuses(f, "o/r", "s")["verdict/capture"][0], verdict, word)
                self.assertEqual(f.gate(), gate, word)

    def test_start_of_job_evaluation_turns_a_green_gate_pending(self):
        # Issue #226: a green verdict job is re-run; its first step evaluates with itself pending, so the old verdict
        # stops counting at once, before the forge's own pending row is read by anyone.
        f = forge_with_plan("capture")
        f.put("verdict/capture", "success", "tests=9")
        f.put("capture / test (pull_request)", "success")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "success")
        g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "pending"))
        self.assertEqual(f.gate(), "pending")
        # the re-run ends: its verdict step counts itself finished and the gate follows that run's result
        f.put("verdict/capture", "failure", "tests=0")
        g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "failure"))
        self.assertEqual(f.gate(), "failure")

    def test_every_verdict_job_starts_with_the_pending_evaluation(self):
        import re
        for comp, (_w, fname, job, _a) in g.COMPONENTS.items():
            text = open(os.path.join(WF, fname), encoding="utf-8").read()
            body = text.split(f"\n  {job}:\n", 1)[1]
            body = re.split(r"\n  [A-Za-z0-9_-]+:\n", body, 1)[0]  # up to the next job header
            self.assertRegex(body, rf"evaluate --component {re.escape(comp)} --job {re.escape(job)} --state pending", fname)
            # it precedes the job's own verdict post
            self.assertLess(body.index("--state pending"), body.index(f"verdict --component {comp}"), fname)

    def _plan(self, files):
        f = FakeForge()
        old = (g.changed_files, g.make_api)
        g.changed_files, g.make_api = (lambda b, h: files), (lambda base, tok: f)
        os.environ["GH_TOKEN"] = "x"
        try:
            rc = g.main(["plan", "--base", "b", "--head", "h", "--workflows", WF, "--api", "u", "--repo", "o/r", "--sha", "s"])
        finally:
            g.changed_files, g.make_api = old
        return rc, f

    def test_plan_command_docs_only(self):
        rc, f = self._plan(["docs/A.md"])
        self.assertEqual(rc, 0)
        self.assertEqual(f.gate(), "success")
        plan = [r for r in f.rows if r["context"] == "gate/plan"][-1]
        self.assertEqual((plan["status"], plan["description"]), ("success", "none"))

    def test_plan_command_core_pending(self):
        rc, f = self._plan(["core/src/a.py"])
        self.assertEqual(rc, 0)
        self.assertEqual(f.gate(), "pending")
        plan = [r for r in f.rows if r["context"] == "gate/plan"][-1]
        self.assertIn("core", plan["description"].split(","))

    def test_plan_command_over_the_cap_posts_a_red_gate_and_no_plan(self):
        old_cap = g.DESCRIPTION_CAP
        g.DESCRIPTION_CAP = 30  # four components plus reader-backend (core/src is in its filter) encode to 46
        try:
            rc, f = self._plan(["core/src/a.py", "capture/src/x.py", "coverage/src/y.py", "processing/src/z.py"])
        finally:
            g.DESCRIPTION_CAP = old_cap
        self.assertEqual(rc, 1)
        self.assertEqual(f.gate(), "failure")
        self.assertIn("plan error", [r for r in f.rows if r["context"] == "gate"][-1]["description"])
        self.assertEqual([r for r in f.rows if r["context"] == "gate/plan"], [])

    def test_verdict_command_counts_its_own_running_job_as_finished(self):
        # The verdict step runs inside the job, whose native status is still pending; a component with no aggregate
        # job would otherwise never get a final gate.
        f = forge_with_plan("capture")
        f.put("capture / test (pull_request)", "pending")
        old = g.make_api
        g.make_api = lambda base, tok: f
        os.environ["GH_TOKEN"] = "x"
        try:
            with tempfile.TemporaryDirectory() as d:
                xml = os.path.join(d, "r.xml")
                open(xml, "w").write('<testsuite tests="7" skipped="0"/>')
                rc = g.main(["verdict", "--component", "capture", "--state", "success", "--api", "u", "--repo", "o/r",
                             "--sha", "s", "--junit", xml])
                self.assertEqual(rc, 0)
                self.assertEqual(f.gate(), "success")
                # a failed job's verdict step posts a red gate the same way
                f2 = forge_with_plan("capture")
                f2.put("capture / test (pull_request)", "pending")
                g.make_api = lambda base, tok: f2
                g.main(["verdict", "--component", "capture", "--state", "failure", "--api", "u", "--repo", "o/r",
                        "--sha", "s", "--junit", xml])
                self.assertEqual(f2.gate(), "failure")
        finally:
            g.make_api = old

    def test_parse_plan(self):
        self.assertEqual(g.parse_plan("none"), [])
        self.assertEqual(g.parse_plan("core,capture"), ["core", "capture"])


class Scope(unittest.TestCase):
    """The first job of each component workflow re-checks the pull request's own diff (`ci_gate.py scope`)."""

    FILE_LISTS = lambda self, comp, paths: [  # noqa: E731
        [],
        ["README.md"],
        [f"{comp}/x.py"],
        [f"{comp}/NOTES.md"],
        ["capture/src/a.py"],
        ["core/src/a.py", "docs/A.md"],
        ["contracts/raw-capture/a.json"],
        [f".github/workflows/{g.COMPONENTS[comp][1]}"],
    ]

    def test_scope_agrees_with_plan(self):
        paths = g.load_paths(WF)
        for comp in g.COMPONENTS:
            for files in self.FILE_LISTS(comp, paths):
                self.assertEqual(g.scope_run(files, paths[comp]), comp in g.components_for(files, paths),
                                 (comp, files))
        self.assertFalse(g.scope_run([], paths["core"]))

    @staticmethod
    def _jobs(text):
        """{job: block text} of a workflow, read without a YAML library (the gate runs on bare runners)."""
        body = text.split("\njobs:\n", 1)[1]
        parts = re.split(r"(?m)^(?=  [A-Za-z0-9_-]+:\s*$)", body)
        return {m.group(1): b for b in parts for m in [re.match(r"  ([A-Za-z0-9_-]+):", b)] if m}

    def test_every_job_waits_for_scope(self):
        for comp, (_wf, fname, _job, _also) in g.COMPONENTS.items():
            if comp not in ("core", "reader-backend", "reader", "contracts"):  # one job per component: the scope is a step of the test job
                self._check_workflow(fname)
        self._check_workflow("images.yml")
        self._check_workflow("core-image.yml")

    def test_core_image_is_skipped_only_by_a_pull_requests_own_diff(self):
        """Issue #603: a push to main or a tag has no scope answer, so the image job runs and decides itself."""
        with open(os.path.join(WF, "core-image.yml"), encoding="utf-8") as f:
            jobs = self._jobs(f.read())
        self.assertEqual(set(jobs), {"scope", "build"})
        self.assertIn("\n    if: github.event_name == 'pull_request'\n", jobs["scope"])
        self.assertIn("\n    if: ${{ !cancelled() && needs.scope.outputs.run != 'false' }}\n", jobs["build"])

    def _check_workflow(self, fname):
        with open(os.path.join(WF, fname), encoding="utf-8") as f:
            jobs = self._jobs(f.read())
        self.assertIn("scope", jobs, fname)
        scope_if = re.search(r"(?m)^    if:(.*)$", jobs["scope"]).group(1)
        self.assertIn("pull_request", scope_if, fname)
        self.assertIn("steps.scope.outputs.run", jobs["scope"], fname)
        self.assertIn("ci_gate.py scope", jobs["scope"], fname)
        # the scope job never fails: a failed checkout or script leaves `run` unset and every job runs as before
        steps = len(re.findall(r"(?m)^      - ", jobs["scope"]))
        self.assertGreaterEqual(steps, 2, fname)
        self.assertEqual(jobs["scope"].count("continue-on-error: true"), steps, f"{fname}: scope steps must not fail the job")
        self.assertIn('--base "${PR_BASE:-NOBASE}"', jobs["scope"], f"{fname}: an empty base must not diff as HEAD...head")
        for name, blk in jobs.items():
            if name == "scope":
                continue
            needs = re.search(r"(?m)^    needs:(.*)$", blk)
            self.assertIsNotNone(needs, f"{fname}: {name} has no needs")
            if name in SHARDS.get(fname, {}):
                continue  # needs its go job instead, which needs scope (Issue #443, pinned in MainSkip)
            self.assertIn("scope", re.findall(r"[A-Za-z0-9_-]+", needs.group(1)), f"{fname}: {name} needs")
            cond = re.search(r"(?m)^    if:(.*)$", blk)
            if cond is None and name in SHARDS.get(fname, {}):
                continue  # a shard job: its go job carries the scope check (Issue #443, pinned in MainSkip)
            self.assertIsNotNone(cond, f"{fname}: {name} has no if")
            self.assertIn("needs.scope.outputs.run != 'false'", cond.group(1), f"{fname}: {name} if")

    def _run_scope(self, files, base="b"):
        paths_file = os.path.join(WF, "capture.yml")
        old = g.changed_files
        if isinstance(files, Exception):
            def fake(b, h):
                raise files
        else:
            def fake(b, h):
                return files
        g.changed_files = fake
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "out")
            os.environ["GITHUB_OUTPUT"] = out
            try:
                rc = g.main(["scope", "--workflow-file", paths_file, "--base", base, "--head", "h"])
                with open(out, encoding="utf-8") as f:
                    return rc, f.read()
            finally:
                g.changed_files = old
                del os.environ["GITHUB_OUTPUT"]

    def test_scope_command_outside_filter_is_false(self):
        self.assertEqual(self._run_scope(["core/src/a.py", "docs/A.md"]), (0, "run=false\n"))

    def test_scope_command_inside_filter_is_true(self):
        self.assertEqual(self._run_scope(["capture/src/a.py"]), (0, "run=true\n"))

    def test_scope_command_markdown_inside_component_is_false(self):
        self.assertEqual(self._run_scope(["capture/README.md"]), (0, "run=false\n"))

    def test_scope_command_without_a_base_runs(self):
        # an empty base would make git diff read `...h` as HEAD...h (an empty list): never a skip
        self.assertEqual(self._run_scope([], base=""), (0, "run=true\n"))
        self.assertEqual(self._run_scope([], base="NOBASE"), (0, "run=true\n"))

    def test_scope_command_diff_failure_runs(self):
        self.assertEqual(self._run_scope(RuntimeError("no such commit")), (0, "run=true\n"))

    def test_scope_command_unreadable_filter_runs(self):
        old = g.changed_files
        g.changed_files = lambda b, h: ["core/a.py"]
        try:
            with tempfile.TemporaryDirectory() as d:
                self.assertEqual(g.main(["scope", "--workflow-file", os.path.join(d, "none.yml"), "--base", "b",
                                         "--head", "h"]), 0)
        finally:
            g.changed_files = old


if __name__ == "__main__":
    unittest.main()


class OneJobCore(unittest.TestCase):
    """Issue #401: core's test job also scopes, counts the mutants and says which mutation jobs follow it."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(WF, "core.yml"), encoding="utf-8") as f:
            cls.jobs = Scope._jobs(f.read())

    def _shell(self, step):
        """The `run: |` text of a step of the test job."""
        block = self.jobs["test"].split(f"      - name: {step}", 1)[1]
        body = re.search(r"(?m)^        run: \|\n((?:          .*\n|\n)+)", block).group(1)
        return "".join(line[10:] if line.strip() else "\n" for line in body.splitlines(True))

    def _plan(self, counts=(5, 5), labels="[]", base="HEAD", **env):
        """Runs the planning step in a scratch repository with a stub `python` (the counts) and `curl` (the labels)."""
        with tempfile.TemporaryDirectory() as d:
            git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", d]
            subprocess.run([*git, "init", "-q"], check=True)
            subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "x"], check=True)
            os.makedirs(os.path.join(d, "core"))
            os.makedirs(os.path.join(d, "bin"))
            stub = ('#!/bin/sh\n[ -n "$FAIL" ] && exit 3\n[ -z "$MUTATION_BASE" ] && echo "every mutant"\n'
                    f'case "$1" in scripts/mutation.py) echo {counts[0]} ;; *) echo {counts[1]} ;; esac\n')
            curl = "#!/bin/sh\nexit 7\n" if labels is None else f"#!/bin/sh\necho '{labels}'\n"
            for name, text in (("python", stub), ("curl", curl)):
                path = os.path.join(d, "bin", name)
                with open(path, "w", encoding="utf-8") as f:
                    f.write(text)
                os.chmod(path, 0o755)
            out = os.path.join(d, "out")
            open(out, "w").close()
            if base == "HEAD":
                base = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
            full = {"PATH": os.path.join(d, "bin") + os.pathsep + os.environ["PATH"], "GITHUB_OUTPUT": out,
                    "RUNNER_TEMP": d, "EVENT": "pull_request", "GITHUB_REF": "refs/pull/1/head", "PR": "1", "BASE": base,
                    "FULL": "", "MUTATION": "true", "GH_TOKEN": "x", "GITHUB_API_URL": "u", "GITHUB_REPOSITORY": "o/r", **env}
            p = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", self._shell("How the mutants run")], cwd=d, env=full,
                               capture_output=True, text=True)
            with open(out, encoding="utf-8") as f:
                got = dict(line.split("=", 1) for line in f.read().splitlines())
            return p.returncode, got, base

    def test_a_pull_request_runs_each_set_in_one_job(self):
        rc, got, base = self._plan((300, 200))
        self.assertEqual((rc, got), (0, {"base": base, "core": "one", "jobs": "one"}))

    def test_nothing_selected_starts_no_job_and_a_large_selection_keeps_the_shards(self):
        self.assertEqual({k: v for k, v in self._plan((0, 201))[1].items() if k != "base"}, {"core": "none", "jobs": "shards"})
        self.assertEqual(self._plan((301, 0))[1]["core"], "shards")

    def test_full_ci_unknown_labels_and_an_unknown_base_select_every_mutant(self):
        for kw in ({"labels": '[{"name": "full-ci"}]'}, {"labels": None}, {"base": "f" * 40}, {"base": ""}):
            rc, got, _ = self._plan((810, 196), **kw)
            self.assertEqual((rc, got), (0, {"base": "", "core": "shards", "jobs": "one"}), kw)

    def test_runs_without_mutants(self):
        none = {"core": "none", "jobs": "none"}
        for env in ({"MUTATION": "false"}, {"FULL": "false"}, {"EVENT": "push", "GITHUB_REF": "refs/heads/main", "MUTATION": ""}):
            self.assertEqual(self._plan(**env)[:2], (0, none), env)

    def test_nightly_and_manual_runs_keep_the_shards(self):
        for event in ("schedule", "workflow_dispatch"):
            self.assertEqual(self._plan(EVENT=event, MUTATION="")[1], {"core": "shards", "jobs": "shards"})

    def test_a_failed_count_fails_the_job(self):
        self.assertNotEqual(self._plan(FAIL="1")[0], 0)

    def test_the_verdict_awaits_exactly_the_jobs_that_follow(self):
        shell = re.sub(r"\$\{\{.*?\}\}", "x", self._shell("Post the test verdict")).replace("python3 scripts/ci_gate.py", "printf '%s\\n'")
        for event, core, jobs, want in (
                ("pull_request", "one", "one", "mutation-changed,jobs-mutation-changed"), ("pull_request", "one", "none", "mutation-changed"),
                ("push", "none", "none", ""), ("pull_request", "shards", "one", "jobs-mutation-changed,mutation-all"),
                ("pull_request", "none", "shards", "mutation-all"), ("pull_request", "", "", ""),
                # a nightly is advisory: nothing re-evaluates main's gate after its shards, so it must not wait for them
                ("schedule", "shards", "shards", ""), ("workflow_dispatch", "shards", "shards", "")):
            out = subprocess.run(["bash", "-e", "-c", shell], env={"EVENT": event, "CORE": core, "JOBS": jobs, "PATH": os.environ["PATH"]},
                                 check=True, capture_output=True, text=True).stdout.splitlines()
            self.assertEqual(out[out.index("--await") + 1], want, (event, core, jobs))

    def test_jobs_start_only_after_a_green_test_job(self):
        for job, out, how in (("mutation-changed-go", "core", "one"), ("jobs-mutation-changed-go", "jobs", "one"),
                              ("mutation-go", "core", "shards"), ("jobs-mutation-go", "jobs", "shards")):
            cond = re.search(r"(?m)^    if:(.*)$", self.jobs[job]).group(1)
            self.assertIn("!failure() && !cancelled()", cond, job)
            self.assertIn(f"needs.test.outputs.{out} == '{how}'", cond, job)
            self.assertRegex(self.jobs[job], r"(?m)^    needs: test$", job)
        for shard in ("mutation", "jobs-mutation", "mutation-changed", "jobs-mutation-changed"):  # no `if`: each follows its go job
            self.assertNotRegex(self.jobs[shard], r"(?m)^    if:", shard)
            first = "mutation-go, mutation-map" if shard == "mutation" else f"{shard}-go"
            self.assertRegex(self.jobs[shard], rf"(?m)^    needs: \[{first}, test\]$", shard)
        for job in ("mutation-changed", "jobs-mutation-changed", "mutation-all"):  # each gating job ends with an evaluation
            self.assertIn(f"evaluate --component core --job {job} ", self.jobs[job])
        self.assertEqual(sorted(self.jobs), sorted(["test", "mutation-changed", "jobs-mutation-changed", "mutation",
                                                    "mutation-changed-go", "jobs-mutation-changed-go",
                                                    "jobs-mutation", "mutation-go", "mutation-map", "jobs-mutation-go", "mutation-all",
                                                    "mutation-report"]))

    def test_the_shards_cover_the_whole_set(self):
        for job in ("mutation", "jobs-mutation"):
            shards = [int(n) for n in re.search(r"(?m)^        shard: \[(.*)\]$", self.jobs[job]).group(1).split(",")]
            self.assertEqual(shards, list(range(1, len(shards) + 1)), job)
            self.assertIn(f"MUTATION_SHARD: ${{{{ matrix.shard }}}}/{len(shards)}\n", self.jobs[job], job)

    def test_the_shards_share_one_control_run(self):
        """Issue #127: mutation-map makes it, on the go job's word and with no `if`; a shard reads its map and makes none."""
        made, shard = self.jobs["mutation-map"], self.jobs["mutation"]
        self.assertRegex(made, r"(?m)^    needs: \[mutation-go, test\]$")
        self.assertNotRegex(made, r"(?m)^    if:")
        self.assertNotIn("continue-on-error", made)  # a red control run must stop the shards
        self.assertIn('--save-map "$RUNNER_TEMP/mutation-map/map.json.gz"\n', made)
        self.assertIn("MUTATION_MAP: ${{ runner.temp }}/mutation-map/map.json.gz", shard)
        for job, use in ((made, "upload"), (shard, "download")):
            self.assertRegex(job, rf"actions/{use}-artifact@v3.*\n        with:\n          name: mutation-map\n")

    def test_every_step_after_the_scope_step_is_skipped_outside_the_filter(self):
        steps = re.split(r"(?m)^(?=      - )", self.jobs["test"])[1:]
        self.assertIn("continue-on-error: true", steps[1])  # no answer: everything runs
        self.assertIn('--base "${PR_BASE:-NOBASE}"', steps[1])
        for s in steps[2:]:
            self.assertRegex(s, r"(?m)^        if: .*steps\.scope\.outputs\.run != 'false'", s[:80])

    def test_the_gate_waits_for_the_awaited_jobs_only(self):
        def st(await_, **native):
            rows = {"verdict/core": ("success", f"tests=5 mutation=on await={await_}"), "core / test (pull_request)": ("success", "")}
            rows.update({f"core / {j.replace('_', '-')} (pull_request)": (s, "") for j, s in native.items()})
            return g.decide({"core"}, rows)[0]
        self.assertEqual(st("none"), "pass")
        self.assertEqual(st("none", mutation_all="pending"), "pass")  # it will be skipped: not waited for
        self.assertEqual(st("mutation-changed", mutation_all="success"), "wait")  # not reported yet
        self.assertEqual(st("mutation-changed", mutation_changed="pending"), "wait")
        self.assertEqual(st("mutation-changed", mutation_changed="failure"), "fail")
        both = "mutation-changed,jobs-mutation-changed"
        self.assertEqual(st(both, mutation_changed="success"), "wait")
        self.assertEqual(st(both, mutation_changed="success", jobs_mutation_changed="failure"), "fail")
        self.assertEqual(st(both, mutation_changed="success", jobs_mutation_changed="success"), "pass")

    def test_a_manual_run_on_a_pull_requests_head_does_not_turn_its_gate_green(self):
        # Its verdict replaces the pull request's own, so it must name the job that judges the full set, and that job must run.
        cond = re.search(r"(?m)^    if:(.*)$", self.jobs["mutation-all"]).group(1)
        self.assertNotIn("workflow_dispatch", cond)
        self.assertIn("github.event_name != 'schedule'", cond)
        for before in ({"core / mutation-changed (pull_request)": ("failure", "")},  # a mutant survived
                       {"core / mutation-changed (pull_request)": ("pending", "")}, {}):  # still running; no label
            rows = {"verdict/core": ("success", "tests=5 mutation=na await=mutation-all"),
                    "core / test (workflow_dispatch)": ("success", ""), **before}
            self.assertEqual(g.decide({"core"}, rows)[0], "wait")
            for state, want in (("pending", "wait"), ("failure", "fail"), ("success", "pass")):
                # newest first, as the API lists them: the pull request's own mutation-all was skipped, which reads success
                rows2 = {"core / mutation-all (workflow_dispatch)": (state, ""), **rows, "core / mutation-all (pull_request)": ("success", "")}
                self.assertEqual(g.decide({"core"}, rows2)[0], want, (before, state))

    def test_the_longest_verdict_fits_a_status_description(self):
        text = "tests=99999 mutation=early await=mutation-changed,jobs-mutation-changed,mutation-all"
        self.assertLessEqual(len(text), g.DESCRIPTION_CAP)


class OneJobReaderBackend(unittest.TestCase):
    """Issue #401: reader-backend's test job also scopes, decides whether mutants run and names the two jobs that follow."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(WF, "reader-backend.yml"), encoding="utf-8") as f:
            cls.jobs = Scope._jobs(f.read())

    def _shell(self, step):
        """The `run: |` text of a step of the test job."""
        block = self.jobs["test"].split(f"      - name: {step}", 1)[1]
        body = re.search(r"(?m)^        run: \|\n((?:          .*\n|\n)+)", block).group(1)
        return "".join(line[10:] if line.strip() else "\n" for line in body.splitlines(True))

    def _plan(self, count=5, labels="[]", base="HEAD", **env):
        """Runs the planning step in a scratch repository with stub `python`, `python3` and `curl`. -> (exit code, outputs,
        the base commit, the MUTATION_BASE the count ran with)"""
        with tempfile.TemporaryDirectory() as d:
            git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", d]
            subprocess.run([*git, "init", "-q"], check=True)
            subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "x"], check=True)
            os.makedirs(os.path.join(d, "reader-backend"))
            os.makedirs(os.path.join(d, "bin"))
            stubs = {
                "python": '#!/bin/sh\ncase "$2" in\n--check-patterns) [ "$FAIL" = patterns ] && exit 3; echo ok ;;\n'
                          '--count) [ "$FAIL" = count ] && exit 3; echo "$MUTATION_BASE" > "$RUNNER_TEMP/base"; echo "mutation selection"; '
                          f'echo {count} ;;\n*) exit 9 ;;\nesac\n',
                "python3": f'#!/bin/sh\n[ "$1" = -m ] && exit 0\nexec {sys.executable} "$@"\n',
                "curl": "#!/bin/sh\nexit 7\n" if labels is None else f"#!/bin/sh\necho '{labels}'\n"}
            for name, text in stubs.items():
                path = os.path.join(d, "bin", name)
                with open(path, "w", encoding="utf-8") as f:
                    f.write(text)
                os.chmod(path, 0o755)
            out = os.path.join(d, "out")
            open(out, "w").close()
            if base == "HEAD":
                base = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
            full = {"PATH": os.path.join(d, "bin") + os.pathsep + os.environ["PATH"], "GITHUB_OUTPUT": out,
                    "RUNNER_TEMP": d, "EVENT": "pull_request", "GITHUB_REF": "refs/pull/1/head", "PR": "1", "BASE": base,
                    "FULL": "", "MUTATION": "true", "GH_TOKEN": "x", "GITHUB_API_URL": "u", "GITHUB_REPOSITORY": "o/r", **env}
            p = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", self._shell("Whether any mutant runs")], cwd=d, env=full,
                               capture_output=True, text=True)
            with open(out, encoding="utf-8") as f:
                got = dict(line.split("=", 1) for line in f.read().splitlines())
            used = None
            if os.path.exists(os.path.join(d, "base")):
                with open(os.path.join(d, "base"), encoding="utf-8") as f:
                    used = f.read().strip()
            return p.returncode, got, base, used

    def test_a_selection_starts_the_mutation_jobs_and_none_starts_nothing(self):
        for count, want in ((1, "on"), (505, "on"), (0, "none")):
            rc, got, base, used = self._plan(count)
            self.assertEqual((rc, got, used), (0, {"base": base, "mutation": want}, base), count)

    def test_full_ci_unknown_labels_and_an_unknown_base_select_every_mutant(self):
        for kw in ({"labels": '[{"name": "full-ci"}]'}, {"labels": None}, {"base": "f" * 40}, {"base": ""}):
            rc, got, _, used = self._plan(505, **kw)
            self.assertEqual((rc, got, used), (0, {"base": "", "mutation": "on"}, ""), kw)

    def test_runs_without_mutants(self):
        for env in ({"MUTATION": "false"}, {"FULL": "false"}, {"EVENT": "push", "GITHUB_REF": "refs/heads/main", "MUTATION": ""}):
            self.assertEqual(self._plan(**env)[:2], (0, {"mutation": "none"}), env)

    def test_nightly_and_manual_runs_run_them(self):
        for event in ("schedule", "workflow_dispatch"):
            self.assertEqual(self._plan(EVENT=event, MUTATION="")[:2], (0, {"mutation": "on"}))

    def test_a_failed_count_or_pattern_check_fails_the_job(self):
        for what in ("count", "patterns"):
            self.assertNotEqual(self._plan(FAIL=what)[0], 0, what)
        self.assertNotEqual(self._plan(FAIL="patterns", MUTATION="false")[0], 0)  # checked without the label too

    def test_the_verdict_awaits_exactly_the_jobs_that_follow(self):
        shell = re.sub(r"\$\{\{.*?\}\}", "x", self._shell("Post the test verdict")).replace("python3 scripts/ci_gate.py", "printf '%s\\n'")
        parts = re.search(r"(?m)^        part: \[(.*)\]$", self.jobs["mutation"]).group(1).split(", ")
        both = ",".join(f"mutation-{n}" for n in parts)
        for event, mutants, want in (("pull_request", "on", both), ("pull_request", "none", ""), ("pull_request", "", ""),
                                     ("push", "none", ""), ("schedule", "on", ""), ("workflow_dispatch", "on", "")):
            out = subprocess.run(["bash", "-e", "-c", shell], env={"EVENT": event, "MUTANTS": mutants, "PATH": os.environ["PATH"]},
                                 check=True, capture_output=True, text=True).stdout.splitlines()
            self.assertEqual(out[out.index("--await") + 1], want, (event, mutants))
        self.assertEqual(g.COMPONENTS["reader-backend"][3], both.split(","))  # a verdict that names none waits for them all

    def test_the_parts_cover_the_whole_selection(self):
        job = self.jobs["mutation"]
        parts = [int(n) for n in re.search(r"(?m)^        part: \[(.*)\]$", job).group(1).split(",")]
        self.assertEqual(parts, list(range(1, len(parts) + 1)))
        self.assertIn(f"MUTATION_SHARD: ${{{{ matrix.part }}}}/{len(parts)}\n", job)
        self.assertRegex(job, r"(?m)^    name: mutation-\$\{\{ matrix\.part \}\}$")

    def test_the_mutation_jobs_start_only_after_a_green_test_job_and_end_with_an_evaluation(self):
        job = self.jobs["mutation"]
        cond = re.search(r"(?m)^    if:(.*)$", self.jobs["mutation-go"]).group(1)
        self.assertIn("!failure() && !cancelled() && needs.test.outputs.mutation == 'on'", cond)
        self.assertRegex(self.jobs["mutation-go"], r"(?m)^    needs: test$")
        self.assertNotRegex(job, r"(?m)^    if:")  # it follows its go job (Issue #443)
        self.assertRegex(job, r"(?m)^    needs: \[mutation-go, test\]$")
        self.assertIn("fail-fast: false", job)
        last = re.split(r"(?m)^(?=      - )", job)[-1]
        self.assertIn('evaluate --component reader-backend --job "mutation-${{ matrix.part }}" ', last)
        self.assertIn("if: always() && github.event_name != 'schedule'\n", last)
        self.assertEqual(sorted(self.jobs), ["mutation", "mutation-go", "mutation-report", "test"])

    def test_every_step_after_the_scope_step_is_skipped_outside_the_filter(self):
        steps = re.split(r"(?m)^(?=      - )", self.jobs["test"])[1:]
        self.assertIn("continue-on-error: true", steps[1])  # no answer: everything runs
        self.assertIn('--base "${PR_BASE:-NOBASE}"', steps[1])
        self.assertIn("--workflow-file .github/workflows/reader-backend.yml ", steps[1])
        for s in steps[2:]:
            self.assertRegex(s, r"(?m)^        if: .*steps\.scope\.outputs\.run != 'false'", s[:80])

    def test_the_gate_waits_for_the_awaited_jobs_only(self):
        def st(await_, one=None, two=None):
            rows = {"verdict/reader-backend": ("success", f"tests=5 mutation=on await={await_}"),
                    "reader-backend / test (pull_request)": ("success", "")}
            rows.update({f"reader-backend / mutation-{n} (pull_request)": (s, "") for n, s in ((1, one), (2, two)) if s})
            return g.decide({"reader-backend"}, rows)[0]
        both = "mutation-1,mutation-2"
        self.assertEqual(st("none"), "pass")
        self.assertEqual(st(both), "wait")
        self.assertEqual(st(both, "success"), "wait")
        self.assertEqual(st(both, "success", "pending"), "wait")
        self.assertEqual(st(both, "failure", "success"), "fail")
        self.assertEqual(st(both, "success", "failure"), "fail")
        self.assertEqual(st(both, "success", "success"), "pass")

    def test_a_manual_run_on_a_pull_requests_head_does_not_turn_its_gate_green(self):
        # Its verdict replaces the pull request's own; newest rows first, as the API lists them
        for before in ("failure", "pending", "success"):  # a mutant survived; still running; skipped for want of the label
            old = {f"reader-backend / mutation-{n} (pull_request)": (before, "") for n in (1, 2)}
            rows = {"verdict/reader-backend": ("success", "tests=5 mutation=na await=mutation-1,mutation-2"),
                    "reader-backend / test (workflow_dispatch)": ("success", "")}
            for state, want in (("pending", "wait"), ("failure", "fail"), ("success", "pass")):
                new = {f"reader-backend / mutation-{n} (workflow_dispatch)": (state, "") for n in (1, 2)}
                self.assertEqual(g.decide({"reader-backend"}, {**rows, **new, **old})[0], want, (before, state))


class ConnectorShards(unittest.TestCase):
    """Issue #554: the connector's test verdict names its mutation shards, and each shard ends with an evaluation."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(WF, "connector.yml"), encoding="utf-8") as f:
            cls.jobs = Scope._jobs(f.read())
        cls.names = [f"mutation-{n}" for n in re.search(r"(?m)^        shard: \[(.*)\]$", cls.jobs["mutation"]).group(1).split(", ")]

    def _gate(self, verdict="tests=686 mutation=on await=mutation-1,mutation-2,mutation-3,mutation-4 inherited", **shards):
        """The verdict on rows as the forge lists them, newest first. shards: one="success", ..., in the order of the names."""
        rows = {f"connector / {name} (pull_request)": (s, "") for name, s in zip(self.names, shards.values()) if s}
        return g.decide({"connector"}, {**rows, "connector / test (pull_request)": ("success", ""), "verdict/connector": ("success", verdict)})[0]

    def test_the_gate_waits_for_every_shard_and_one_red_shard_is_red(self):
        green = {"one": "success", "two": "success", "three": "success", "four": "success"}
        self.assertEqual(self._gate(), "wait")  # pull request 471: no shard had reported, and the gate was green
        self.assertEqual(self._gate(**dict.fromkeys(green, "pending")), "wait")
        self.assertEqual(self._gate(**green), "pass")
        for name in green:
            self.assertEqual(self._gate(**{**green, name: "pending"}), "wait", name)
            self.assertEqual(self._gate(**{**green, name: "failure"}), "fail", name)
            self.assertEqual(self._gate(**{**dict.fromkeys(green, "pending"), name: "failure"}), "fail", name)

    def test_a_verdict_that_names_none_waits_for_none_and_an_old_one_for_all(self):
        self.assertEqual(self._gate("tests=686 mutation=na await=none"), "pass")
        self.assertEqual(self._gate("tests=686 mutation=on"), "wait")
        self.assertEqual(g.COMPONENTS["connector"][3], self.names)

    def test_the_verdict_names_the_shards_exactly_when_the_go_job_starts_them(self):
        block = self.jobs["test"].split("      - name: Post the test verdict", 1)[1]
        body = re.search(r"(?m)^        run: \|\n((?:          .*\n|\n)+)", block).group(1)
        shell = "".join(line[10:] for line in body.splitlines(True))
        shell = re.sub(r"\$\{\{.*?\}\}", "x", shell).replace("python3 scripts/ci_gate.py", "printf '%s\\n'")
        all_ = ",".join(self.names)
        go = re.search(r"(?m)^    if:(.*)$", self.jobs["mutation-go"]).group(1)
        for part in ("needs.scope.outputs.full != 'false'", "needs.scope.outputs.mutation != 'false'",
                     "!(github.event_name == 'push' && github.ref == 'refs/heads/main')"):
            self.assertIn(part, go)
        pr, main, train = "refs/pull/1/head", "refs/heads/main", "refs/heads/train/1"
        for event, ref, full, mutation, want in (
                ("pull_request", pr, "", "true", all_), ("pull_request", pr, "", "", all_),  # no answer: the shards run
                ("pull_request", pr, "", "false", ""), ("pull_request", pr, "false", "false", ""),
                ("push", main, "true", "", ""), ("push", main, "false", "", ""), ("push", train, "true", "", all_),
                ("workflow_dispatch", pr, "", "", all_), ("schedule", main, "", "", "")):
            env = {"EVENT": event, "GITHUB_REF": ref, "FULL": full, "MUTATION": mutation, "PATH": os.environ["PATH"]}
            out = subprocess.run(["bash", "-e", "-c", shell], env=env, check=True, capture_output=True, text=True).stdout.splitlines()
            self.assertEqual(out[out.index("--await") + 1], want, (event, ref, full, mutation))

    def test_each_shard_has_its_own_name_and_ends_with_an_evaluation(self):
        job = self.jobs["mutation"]
        self.assertRegex(job, r"(?m)^    name: mutation-\$\{\{ matrix\.shard \}\}(  #.*)?$")
        self.assertIn(f"MUTATION_SHARD: ${{{{ matrix.shard }}}}/{len(self.names)}\n", job)
        self.assertIn('--job "mutation-${{ matrix.shard }}" --out', job)  # the nightly report finds the outcome by this name
        self.assertRegex(job, r"(?m)^      statuses: write$")
        last = re.split(r"(?m)^(?=      - )", job)[-1]
        self.assertIn('evaluate --component connector --job "mutation-${{ matrix.shard }}" --state "${{ job.status }}"', last)
        self.assertIn("if: always() && github.event_name != 'schedule'\n", last)


def run_step(shell, stubs, **env):
    """Runs a step in a scratch directory with stub commands. -> (exit code, outputs, what the stub wrote to `seen`)"""
    with tempfile.TemporaryDirectory() as d:
        os.makedirs(os.path.join(d, "bin"))
        os.makedirs(os.path.join(d, "reader"))  # the Reader's planning step changes to it
        for name, text in stubs.items():
            path = os.path.join(d, "bin", name)
            with open(path, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\n" + text)
            os.chmod(path, 0o755)
        out, seen = os.path.join(d, "out"), os.path.join(d, "seen")
        open(out, "w").close()
        full = {"PATH": os.path.join(d, "bin") + os.pathsep + os.environ["PATH"], "GITHUB_OUTPUT": out, "RUNNER_TEMP": d,
                "SEEN": seen, "EVENT": "pull_request", "GITHUB_REF": "refs/pull/1/head", "PR": "1", "GH_TOKEN": "x",
                "GITHUB_API_URL": "u", "GITHUB_SERVER_URL": "u", "GITHUB_REPOSITORY": "o/r", "REPO": "o/r", **env}
        p = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", shell], cwd=d, env=full, capture_output=True, text=True)
        with open(out, encoding="utf-8") as f:
            got = dict(line.split("=", 1) for line in f.read().splitlines())
        text = None
        if os.path.exists(seen):
            with open(seen, encoding="utf-8") as f:
                text = f.read().strip()
        return p.returncode, got, text


class OneJobReader(unittest.TestCase):
    """Issue #401: the reader job also scopes, decides whether the mutation shards start and names the job that judges them."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(WF, "ci.yml"), encoding="utf-8") as f:
            cls.jobs = Scope._jobs(f.read())

    def _shell(self, step):
        """The `run: |` text of a step of the reader job."""
        block = self.jobs["reader"].split(f"      - name: {step}", 1)[1]
        body = re.search(r"(?m)^        run: \|\n((?:          .*\n|\n)+)", block).group(1)
        return "".join(line[10:] if line.strip() else "\n" for line in body.splitlines(True))

    def _run(self, step, stubs, **env):
        return run_step(self._shell(step), stubs, **env)

    def _plan(self, count=5, labels="[]", **env):
        """The planning step; `seen` is the MUTATION_BASE the count ran with."""
        stubs = {"node": '[ "$*" = "scripts/mutation.mjs --count" ] || exit 9\n[ -n "$FAIL" ] && exit 3\n'
                         f'echo "$MUTATION_BASE" > "$SEEN"; echo "mutation selection"; echo {count}\n',
                 "curl": "exit 7\n" if labels is None else f"echo '{labels}'\n"}
        return self._run("How the mutants run", stubs, **{"BASE": "b" * 40, "FULL": "", "MUTATION": "true", **env})

    def test_a_small_selection_is_one_job_a_large_one_the_shards_and_none_starts_nothing(self):
        for count, want in ((1, "one"), (60, "one"), (61, "shards"), (713, "shards"), (0, "none")):
            self.assertEqual(self._plan(count), (0, {"base": "b" * 40, "mutation": want}, "b" * 40), count)

    def test_full_ci_unknown_labels_and_no_base_select_every_mutant(self):
        for kw in ({"labels": '[{"name": "full-ci"}]'}, {"labels": None}, {"BASE": ""}):
            self.assertEqual(self._plan(713, **kw), (0, {"base": "", "mutation": "shards"}, ""), kw)

    def test_runs_without_mutants(self):
        for env in ({"MUTATION": "false"}, {"FULL": "false"}, {"EVENT": "push", "GITHUB_REF": "refs/heads/main", "MUTATION": ""}):
            self.assertEqual(self._plan(**env), (0, {"mutation": "none"}, None), env)

    def test_nightly_and_manual_runs_start_the_shards(self):
        for event in ("schedule", "workflow_dispatch"):
            self.assertEqual(self._plan(EVENT=event, MUTATION=""), (0, {"mutation": "shards"}, None))

    def test_a_failed_count_fails_the_job(self):
        self.assertNotEqual(self._plan(FAIL="1")[0], 0)

    def test_the_scope_step_asks_the_script_of_its_event(self):
        stubs = {"git": 'echo "$*" | grep -q "^merge-base p h$" && echo fork\n', "python3": 'echo "$1 $2" >> "$SEEN"\n'}
        env = {"PR_BASE": "p", "HEAD_SHA": "h", "WORKFLOW": "CI"}
        for event, ref, want, script in (("pull_request", "refs/pull/1/head", {"base": "fork"}, "scripts/ci_gate.py scope"),
                                         ("schedule", "refs/heads/main", {}, "scripts/schedule_moved.py ci.yml"),
                                         ("push", "refs/heads/main", {}, "scripts/ci_main_scope.py --workflow"),
                                         ("workflow_dispatch", "refs/heads/main", {}, None)):
            self.assertEqual(self._run("Scope", stubs, EVENT=event, GITHUB_REF=ref, **env), (0, want, script), event)
        # a script that fails leaves an answer that runs everything
        for event, want in (("pull_request", {"base": "fork", "run": "true", "mutation": "true"}), ("schedule", {"moved": "true"}),
                            ("push", {"full": "true"})):
            got = self._run("Scope", {**stubs, "python3": "exit 1\n"}, EVENT=event, GITHUB_REF="refs/heads/main", **env)
            self.assertEqual(got, (0, want, None), event)

    def test_the_verdict_awaits_exactly_the_job_that_follows(self):
        shell = re.sub(r"\$\{\{.*?\}\}", "x", self._shell("Post the test verdict")).replace("python3 scripts/ci_gate.py", "printf '%s\\n'")
        for event, mutants, want in (("pull_request", "one", "reader-mutation-changed"), ("pull_request", "shards", "reader-mutation"), ("pull_request", "none", ""), ("pull_request", "", ""),
                                     ("push", "none", ""), ("schedule", "shards", ""), ("workflow_dispatch", "shards", "")):
            out = subprocess.run(["bash", "-e", "-c", shell], env={"EVENT": event, "MUTANTS": mutants, "PATH": os.environ["PATH"]},
                                 check=True, capture_output=True, text=True).stdout.splitlines()
            self.assertEqual(out[out.index("--await") + 1], want, (event, mutants))

    def test_the_shards_cover_the_whole_selection_and_run_after_a_green_reader_job(self):
        shard = self.jobs["reader-mutation-shard"]
        parts = re.findall(r"'(\d+)/(\d+)'", re.search(r"(?m)^        shard: \[(.*)\]$", shard).group(1))
        self.assertEqual(parts, [(str(i + 1), str(len(parts))) for i in range(len(parts))])
        self.assertIn("MUTATION_SHARD: ${{ matrix.shard }}\n", shard)
        self.assertIn("MUTATION_BASE: ${{ needs.reader.outputs.base }}\n", shard)
        self.assertRegex(shard, r"(?m)^    needs: \[reader-mutation-go, reader\]$")
        one = self.jobs["reader-mutation-changed"]
        self.assertRegex(one, r"(?m)^    needs: \[reader-mutation-changed-go, reader\]$")
        self.assertNotRegex(one, r"(?m)^    if:")  # its go job decides, on a short runner (Issue #443)
        self.assertIn("MUTATION_BASE: ${{ needs.reader.outputs.base }}\n", one)
        self.assertNotIn("MUTATION_SHARD", one)
        last = re.split(r"(?m)^(?=      - )", one)[-1]
        self.assertIn("        if: always()\n", last)
        self.assertIn("evaluate --component reader --job reader-mutation-changed ", last)
        for job, how in (("reader-mutation-go", "shards"), ("reader-mutation-changed-go", "one")):
            go = self.jobs[job]
            self.assertRegex(go, r"(?m)^    needs: reader$")
            self.assertIn("    if: ${{ !failure() && !cancelled() && needs.reader.outputs.mutation == '%s' }}\n" % how, go)

    def test_the_aggregate_passes_only_when_every_shard_did(self):
        job = self.jobs["reader-mutation"]
        self.assertIn("    if: ${{ always() && github.event_name != 'schedule' && needs.reader.outputs.mutation == 'shards' }}\n", job)
        self.assertRegex(job, r"(?m)^    needs: \[reader, reader-mutation-shard\]$")
        shell = re.search(r"(?m)^      - run: \|\n((?:          .*\n)+)", job).group(1)
        for reader, shards, want in (("success", "success", True), ("success", "failure", False), ("success", "cancelled", False),
                                     ("success", "skipped", False), ("failure", "success", False)):
            text = shell.replace("${{ needs.reader.result }}", reader).replace("${{ needs.reader-mutation-shard.result }}", shards)
            self.assertNotIn("${{", text)
            self.assertIs(subprocess.run(["bash", "-e", "-c", text]).returncode == 0, want, (reader, shards))
        self.assertIn("evaluate --component reader --job reader-mutation ", re.split(r"(?m)^(?=      - )", job)[-1])

    def test_the_jobs_of_the_workflow(self):
        self.assertEqual(sorted(self.jobs), ["mutation-report", "reader", "reader-image", "reader-mutation", "reader-mutation-changed",
                                             "reader-mutation-changed-go", "reader-mutation-go", "reader-mutation-shard"])
        for job, blk in self.jobs.items():
            self.assertLessEqual(int(re.search(r"(?m)^    timeout-minutes: (\d+)", blk).group(1)), 45, job)
        image = re.search(r"(?m)^    if:(.*)$", self.jobs["reader-image"]).group(1)
        for part in ("!failure() && !cancelled()", "needs.reader.outputs.full != 'false'", "needs.reader.outputs.run != 'false'"):
            self.assertIn(part, image)

    def test_every_step_after_the_scope_step_is_skipped_outside_the_filter(self):
        steps = re.split(r"(?m)^(?=      - )", self.jobs["reader"])[1:]
        self.assertIn("continue-on-error: true", steps[1])  # no answer: everything runs
        self.assertIn('--base "${PR_BASE:-NOBASE}"', steps[1])
        self.assertIn("--workflow-file .github/workflows/ci.yml ", steps[1])
        for s in steps[2:]:
            self.assertRegex(s, r"(?m)^        if: .*steps\.scope\.outputs\.run != 'false'", s[:80])

    def test_the_gate_waits_for_the_awaited_job_only(self):
        def st(await_, native=None, job="reader-mutation"):
            rows = {"verdict/reader": ("success", f"tests=5 mutation=on await={await_}"), "CI / reader (pull_request)": ("success", "")}
            if native:
                rows[f"CI / {job} (pull_request)"] = (native, "")
            return g.decide({"reader"}, rows)[0]
        self.assertEqual(st("none"), "pass")
        self.assertEqual(st("none", "pending"), "pass")  # it will be skipped: not waited for
        for native, want in ((None, "wait"), ("pending", "wait"), ("failure", "fail"), ("success", "pass")):
            for job in ("reader-mutation", "reader-mutation-changed"):
                self.assertEqual(st(job, native, job), want, (job, native))
        self.assertEqual(st("reader-mutation-changed", "success"), "wait")  # the skipped aggregate reads success


class OneJobContracts(unittest.TestCase):
    """Issue #401: the validate job also scopes, plans which mutation scripts run and names the job that judges them."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(WF, "contracts.yml"), encoding="utf-8") as f:
            cls.jobs = Scope._jobs(f.read())

    def _shell(self, step):
        block = self.jobs["validate"].split(f"      - name: {step}", 1)[1]
        body = re.search(r"(?m)^        run: \|\n((?:          .*\n|\n)+)", block).group(1)
        return "".join(line[10:] if line.strip() else "\n" for line in body.splitlines(True))

    def _plan(self, whole="", labels="[]", **env):
        """The planning step with stub commands. -> (exit code, outputs without `rotate`, whether `rotate` was written, what
        always-hit.mjs was asked)"""
        stubs = {
            "python3": f'case "$1" in\n-c) exec {sys.executable} "$@" ;;\n'
                       'scripts/ci_push_base.py) echo "train-$2" ;;\n'
                       'scripts/mutation_select.py) [ "$2" = --merge-base ] && [ "$FAIL" != merge-base ] && echo "fork-$3" ;;\n*) exit 9 ;;\nesac\n',
            "git": 'case "$1" in\ncat-file) [ "$FAIL" != fetch ] ;;\nfetch) exit 1 ;;\n'
                   'diff) [ "$FAIL" != diff ] && echo "contracts/changed.mjs" ;;\n*) exit 9 ;;\nesac\n',
            "node": '[ "$*" = "contracts/scripts/lib/always-hit.mjs --scripts" ] || exit 9\n[ "$FAIL" = lists ] && exit 3\n'
                    f'echo "$BASE $CHANGED" > "$SEEN"; echo "{whole}"\n',
            "curl": "exit 7\n" if labels is None else f"echo '{labels}'\n"}
        rc, got, seen = run_step(self._shell("How the mutants run"), stubs,
                                 **{"BASE": "b", "FULL": "", "MUTATION": "true", "FAIL": "", **env})
        rotate = got.pop("rotate", None)
        if rotate is not None:
            self.assertRegex(rotate, r"^[1-7]/7$")
        return rc, got, rotate is not None, seen

    ALL = {"shards": "on", "changed": "none", "base": "", "scripts": "all"}
    NONE = {"shards": "none", "changed": "none", "base": "", "scripts": ""}

    def test_changed_lines_are_one_job_and_a_changed_always_file_adds_the_shards(self):
        self.assertEqual(self._plan(), (0, {"shards": "none", "changed": "on", "base": "fork-b", "scripts": ""}, True,
                                        "fork-b contracts/changed.mjs"))
        self.assertEqual(self._plan("mutation-a.mjs mutation-b.mjs")[1],
                         {"shards": "on", "changed": "on", "base": "fork-b", "scripts": "mutation-a.mjs mutation-b.mjs"})
        self.assertEqual(self._plan("all")[1], self.ALL)

    def test_a_push_diffs_against_the_commit_the_helper_names(self):
        got = self._plan(EVENT="push", GITHUB_REF="refs/heads/train/batch-1", labels=None)  # a push asks for no labels
        self.assertEqual(got[1]["base"], "fork-train-b")

    def test_every_doubt_selects_every_mutant(self):
        for kw in ({"labels": '[{"name": "full-ci"}]'}, {"labels": None}, {"BASE": ""}, {"BASE": "0" * 40}, {"FAIL": "fetch"},
                   {"FAIL": "merge-base"}, {"FAIL": "diff"}, {"FAIL": "lists"}):
            self.assertEqual(self._plan(**kw), (0, self.ALL, True, None), kw)

    def test_runs_without_mutants(self):
        for env in ({"MUTATION": "false"}, {"FULL": "false"}, {"EVENT": "push", "GITHUB_REF": "refs/heads/main", "MUTATION": ""}):
            self.assertEqual(self._plan(**env), (0, self.NONE, False, None), env)

    def test_nightly_and_manual_runs_start_the_shards(self):
        for event in ("schedule", "workflow_dispatch"):
            self.assertEqual(self._plan(EVENT=event, MUTATION="", labels=None), (0, self.ALL, True, None), event)

    def test_the_scope_step_asks_the_script_of_its_event(self):
        for event, ref, script in (("pull_request", "refs/pull/1/head", "scripts/ci_gate.py scope"),
                                   ("schedule", "refs/heads/main", "scripts/schedule_moved.py contracts.yml"),
                                   ("push", "refs/heads/main", "scripts/ci_main_scope.py --workflow"),
                                   ("workflow_dispatch", "refs/heads/main", None)):
            got = run_step(self._shell("Scope"), {"python3": 'echo "$1 $2" >> "$SEEN"\n'}, EVENT=event, GITHUB_REF=ref)
            self.assertEqual(got, (0, {}, script), event)
        # a script that fails leaves an answer that runs everything
        for event, want in (("pull_request", {"run": "true", "mutation": "true"}), ("schedule", {"moved": "true"}), ("push", {"full": "true"})):
            got = run_step(self._shell("Scope"), {"python3": "exit 1\n"}, EVENT=event, GITHUB_REF="refs/heads/main")
            self.assertEqual(got, (0, want, None), event)

    def test_the_verdict_awaits_the_aggregate_exactly_when_a_mutation_job_follows(self):
        shell = re.sub(r"\$\{\{.*?\}\}", "x", self._shell("Post the test verdict")).replace("python3 scripts/ci_gate.py", "printf '%s\\n'")
        for event, shards, changed, want in (("pull_request", "on", "on", "mutation-all"), ("pull_request", "on", "none", "mutation-all"),
                                             ("pull_request", "none", "on", "mutation-all"), ("pull_request", "none", "none", ""),
                                             ("pull_request", "", "", ""), ("push", "none", "none", ""),
                                             ("schedule", "on", "none", ""), ("workflow_dispatch", "on", "none", "")):
            out = subprocess.run(["bash", "-e", "-c", shell], env={"EVENT": event, "SHARDS": shards, "CHANGED": changed, "PATH": os.environ["PATH"]},
                                 check=True, capture_output=True, text=True).stdout.splitlines()
            self.assertEqual(out[out.index("--await") + 1], want, (event, shards, changed))

    def test_the_mutation_jobs_start_only_after_a_green_validate_job(self):
        for job, go, how in (("mutation", "mutation-go", "shards"), ("mutation-changed", "mutation-changed-go", "changed")):
            self.assertRegex(self.jobs[job], rf"(?m)^    needs: \[{go}, validate\]$")
            self.assertRegex(self.jobs[go], r"(?m)^    needs: validate$")
            self.assertIn("    if: ${{ !failure() && !cancelled() && needs.validate.outputs.%s == 'on' }}\n" % how, self.jobs[go])
            for name in re.findall(r"needs\.validate\.outputs\.(\w+)", self.jobs[job]):
                self.assertIn(f"      {name}: ${{{{ steps.mutants.outputs.{name} }}}}\n", self.jobs["validate"], name)

    def test_the_aggregate_passes_only_when_exactly_the_planned_jobs_did(self):
        job = self.jobs["mutation-all"]
        self.assertIn("    if: ${{ always() && github.event_name != 'schedule' && (needs.validate.outputs.shards == 'on' || "
                      "needs.validate.outputs.changed == 'on') }}\n", job)
        self.assertRegex(job, r"(?m)^    needs: \[validate, mutation, mutation-changed\]$")
        shell = re.search(r"(?m)^      - run: \|\n((?:          .*\n)+)", job).group(1)
        for validate, shards, mutation, changed, lines, want in (
                ("success", "on", "success", "on", "success", True), ("success", "on", "success", "none", "skipped", True),
                ("success", "none", "skipped", "on", "success", True), ("success", "on", "failure", "on", "success", False),
                ("success", "on", "success", "on", "cancelled", False), ("success", "on", "skipped", "on", "success", False),
                ("success", "on", "success", "on", "skipped", False), ("failure", "on", "success", "on", "success", False)):
            text = shell
            for name, value in (("needs.validate.result", validate), ("needs.mutation.result", mutation), ("needs.mutation-changed.result", lines),
                                ("needs.validate.outputs.shards == 'on' && 'success' || 'skipped'", "success" if shards == "on" else "skipped"),
                                ("needs.validate.outputs.changed == 'on' && 'success' || 'skipped'", "success" if changed == "on" else "skipped")):
                text = text.replace("${{ %s }}" % name, value)
            self.assertNotIn("${{", text)
            self.assertIs(subprocess.run(["bash", "-e", "-c", text]).returncode == 0, want, (validate, shards, mutation, changed, lines))
        self.assertIn("evaluate --component contracts --job mutation-all ", re.split(r"(?m)^(?=      - )", job)[-1])

    def test_the_jobs_of_the_workflow(self):
        self.assertEqual(sorted(self.jobs), ["mutation", "mutation-all", "mutation-changed", "mutation-changed-go", "mutation-go",
                                             "mutation-report", "validate"])
        for job, blk in self.jobs.items():
            self.assertLessEqual(int(re.search(r"(?m)^    timeout-minutes: (\d+)", blk).group(1)), 45, job)

    def test_every_step_after_the_scope_step_is_skipped_outside_the_filter(self):
        steps = re.split(r"(?m)^(?=      - )", self.jobs["validate"])[1:]
        self.assertIn("continue-on-error: true", steps[1])  # no answer: everything runs
        self.assertIn('--base "${PR_BASE:-NOBASE}"', steps[1])
        self.assertIn("--workflow-file .github/workflows/contracts.yml ", steps[1])
        for s in steps[2:]:
            self.assertRegex(s, r"(?m)^        if: .*steps\.scope\.outputs\.run != 'false'", s[:80])

    def test_the_gate_waits_for_the_aggregate_only_when_it_is_awaited(self):
        def st(await_, native=None):
            rows = {"verdict/contracts": ("success", f"tests=5 mutation=on await={await_}"), "contracts / validate (pull_request)": ("success", "")}
            if native:
                rows["contracts / mutation-all (pull_request)"] = (native, "")
            return g.decide({"contracts"}, rows)[0]
        self.assertEqual(st("none"), "pass")
        for native, want in ((None, "wait"), ("pending", "wait"), ("failure", "fail"), ("success", "pass")):
            self.assertEqual(st("mutation-all", native), want, native)


class MutationLabel(unittest.TestCase):
    """Issue #338: a pull request's mutation jobs run only with the `mutation` (or `full-ci`) label; a skipped job
    reports success, so the verdict carries `mutation=on|off|na` and the gate reads it."""

    REASON = "mutation not run (no `mutation` label)"

    @staticmethod
    def verdict(mutation, n=5):
        return {"verdict/core": ("success", f"tests={n}" + ("" if mutation is None else f" mutation={mutation}")),
                "core / test (pull_request)": ("success", ""), "core / mutation-all (pull_request)": ("success", "")}

    def test_unlabelled_pull_request_is_red_with_the_reason(self):
        v, why = g.decide({"core"}, self.verdict("off"))
        self.assertEqual(v, "fail")
        self.assertIn(self.REASON, why[0])

    def test_labelled_pull_request_with_a_green_summary_is_green(self):
        self.assertEqual(g.decide({"core"}, self.verdict("on"))[0], "pass")

    def test_labelled_pull_request_with_a_red_summary_is_red(self):
        st = self.verdict("on")
        st["core / mutation-all (pull_request)"] = ("failure", "")
        v, why = g.decide({"core"}, st)
        self.assertEqual(v, "fail")
        self.assertNotIn(self.REASON, why[0])

    def test_labelled_run_pending_after_an_unlabelled_one_waits(self):
        # the label was added: the new run's test job is pending again, newer than the old `off` verdict
        st = g.Statuses(self.verdict("off"), ids={"verdict/core": 5, "core / test (pull_request)": 9,
                                                  "core / mutation-all (pull_request)": 6})
        st["core / test (pull_request)"] = ("pending", "")
        self.assertEqual(g.decide({"core"}, st)[0], "wait")

    def test_push_schedule_and_dispatch_are_unchanged(self):
        for marker in ("na", None):  # a push to main posts `na`; an older verdict has no marker
            self.assertEqual(g.decide({"core"}, self.verdict(marker))[0], "pass", marker)

    def test_any_component_without_the_label_holds_the_gate(self):
        st = {**self.verdict("on"), **{"verdict/capture": ("success", "tests=4 mutation=off")},
              "capture / test (pull_request)": ("success", "")}
        v, why = g.decide({"core", "capture"}, st)
        self.assertEqual(v, "fail")
        self.assertIn(self.REASON, why[0])
        self.assertIn("capture", why[0])

    def test_docs_only_pull_request_needs_no_label(self):
        self.assertEqual(g.decide(set(), {})[0], "pass")

    def test_label_rule(self):
        self.assertTrue(g.mutation_wanted(["mutation"]))
        self.assertTrue(g.mutation_wanted(["P3", "full-ci"]))  # full-ci counts as the mutation label
        self.assertFalse(g.mutation_wanted([]))
        self.assertFalse(g.mutation_wanted(["bug", "mutation-later"]))
        self.assertTrue(g.mutation_wanted(None))  # labels unknown: run

    def test_read_labels_prefers_the_api_then_the_payload(self):
        self.assertEqual(g.read_labels(lambda m, p, b=None: [{"name": "mutation"}], "o/r", 3, ["x"]), ["mutation"])

        def boom(m, p, b=None):
            raise OSError("down")
        self.assertEqual(g.read_labels(boom, "o/r", 3, ["full-ci"]), ["full-ci"])
        self.assertIsNone(g.read_labels(boom, "o/r", 3, None))

    def _scope(self, labels_api, payload=None):
        old_api, old_files = g.make_api, g.changed_files
        g.changed_files = lambda b, h: ["capture/src/a.py"]
        g.make_api = lambda base, tok: labels_api
        os.environ["GH_TOKEN"] = "x"
        if payload is not None:
            os.environ["PR_LABELS"] = payload
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "out")
                os.environ["GITHUB_OUTPUT"] = out
                rc = g.main(["scope", "--workflow-file", os.path.join(WF, "capture.yml"), "--base", "b", "--head", "h",
                             "--pr", "7", "--api", "u", "--repo", "o/r"])
                with open(out, encoding="utf-8") as f:
                    return rc, f.read()
        finally:
            g.make_api, g.changed_files = old_api, old_files
            for k in ("GITHUB_OUTPUT", "PR_LABELS"):
                os.environ.pop(k, None)

    @staticmethod
    def forge(labels, reviews):
        """A read-only forge: the labels and the reviews (one page); an exception instance is raised."""
        def api(m, p, b=None):
            rows = reviews if "/pulls/7/reviews?" in p else labels
            if "/pulls/7/reviews?" in p and "page=1&" not in p and isinstance(rows, list):
                return []
            if isinstance(rows, Exception):
                raise rows
            return rows
        return api

    APPROVED = [{"id": 1, "state": "APPROVED", "commit_id": "h", "user": {"login": "peer"}}]

    def test_scope_writes_the_mutation_output(self):
        self.assertEqual(self._scope(self.forge([], self.APPROVED)),
                         (0, "run=true\nmutation=false\nmutation_marker=off\n"))
        for label in ("mutation", "full-ci"):
            self.assertEqual(self._scope(self.forge([{"name": label}], self.APPROVED)),
                             (0, "run=true\nmutation=true\nmutation_marker=on\n"), label)
            # Issue #400: a label on a head no review approved gains nothing
            self.assertEqual(self._scope(self.forge([{"name": label}], [])),
                             (0, "run=true\nmutation=false\nmutation_marker=early\n"), label)

    def test_scope_runs_when_the_reviews_cannot_be_read(self):
        for bad in (OSError("down"), {"message": "no"}):
            self.assertEqual(self._scope(self.forge([{"name": "mutation"}], bad))[1],
                             "run=true\nmutation=true\nmutation_marker=on\n")

    def test_head_approved(self):
        def rows(*specs):
            return [{"id": i, "state": s, "commit_id": c, "user": {"login": u}, "dismissed": d}
                    for i, (s, c, u, d) in enumerate(specs)]

        def ask(rs):
            return g.head_approved(self.forge([], rs), "o/r", 7, "h")
        self.assertTrue(ask(rows(("APPROVED", "h", "a", False))))
        self.assertFalse(ask(rows(("APPROVED", "old", "a", False))))  # stale: another head
        self.assertFalse(ask(rows(("APPROVED", "h", "a", True))))  # dismissed
        self.assertFalse(ask(rows(("COMMENT", "h", "a", False))))
        self.assertFalse(ask(rows(("APPROVED", "h", "a", False), ("REQUEST_CHANGES", "h", "a", False))))
        self.assertTrue(ask(rows(("REQUEST_CHANGES", "h", "a", False), ("APPROVED", "h", "a", False))))
        self.assertTrue(ask(rows(("APPROVED", "h", "a", False), ("COMMENT", "h", "a", False))))  # a later comment keeps it
        self.assertTrue(ask(list(reversed(rows(("REQUEST_CHANGES", "h", "a", False), ("APPROVED", "h", "a", False))))))
        self.assertFalse(ask([]))

    def test_head_approved_reads_every_page(self):
        full = [{"id": i, "state": "COMMENT", "commit_id": "h", "user": {"login": "a"}} for i in range(50)]

        def api(m, p, b=None):
            return full if "page=1&" in p else [{"id": 99, "state": "APPROVED", "commit_id": "h", "user": {"login": "b"}}] if "page=2&" in p else []
        self.assertTrue(g.head_approved(api, "o/r", 7, "h"))
        full = full[:3]  # a page shorter than asked is not the last one
        self.assertTrue(g.head_approved(api, "o/r", 7, "h"))
        self.assertIsNone(g.head_approved(lambda m, p, b=None: full, "o/r", 7, "h"))  # pages without end: not all read

    def test_early_label_is_red_with_its_own_reason(self):
        v, why = g.decide({"core"}, self.verdict("early"))
        self.assertEqual(v, "fail")
        self.assertIn("label before approval", why[0])
        self.assertLessEqual(len(f"reader-backend: {g.EARLY_LABEL_REASON}"), g.DESCRIPTION_CAP)

    def _unlabel(self, labels, reviews, fail_delete=False):
        calls = []

        def api(m, p, b=None):
            if m == "GET":
                return self.forge(labels, reviews)(m, p, b)
            calls.append((m, p))
            if fail_delete and m == "DELETE":
                raise OSError("403")
        old = g.make_api
        g.make_api = lambda base, tok: api
        os.environ["GH_TOKEN"] = "x"
        try:
            self.assertEqual(g.main(["unlabel", "--pr", "7", "--head", "h", "--api", "u", "--repo", "o/r"]), 0)
        finally:
            g.make_api = old
        return calls

    def test_push_takes_the_label_off_with_one_comment(self):
        labels = [{"id": 4, "name": "P1"}, {"id": 5, "name": "mutation"}, {"id": 6, "name": "full-ci"}]
        stale = [{**self.APPROVED[0], "commit_id": "old"}]
        self.assertEqual(self._unlabel(labels, stale), [("DELETE", "/repos/o/r/issues/7/labels/5"),
                                                        ("POST", "/repos/o/r/issues/7/comments")])
        self.assertEqual(self._unlabel(labels, self.APPROVED), [])  # this head is approved: the label is in order
        self.assertEqual(self._unlabel(labels, OSError("down")), [])
        self.assertEqual(self._unlabel([{"id": 4, "name": "P1"}], stale), [])
        self.assertEqual(self._unlabel(labels, stale, fail_delete=True), [("DELETE", "/repos/o/r/issues/7/labels/5")])

    def test_gate_workflow_takes_the_label_off_only_after_a_push(self):
        with open(os.path.join(WF, "gate.yml"), encoding="utf-8") as f:
            text = f.read()
        step = text.split("- name: A push takes the mutation label off", 1)[1]
        self.assertIn("startsWith(github.event.action, 'synchroni')", step)
        self.assertIn("ci_gate.py unlabel", step)
        self.assertRegex(text, r"(?m)^  issues: write")

    def test_scope_falls_back_to_the_payload_then_to_running(self):
        def boom(m, p, b=None):
            raise OSError("down")
        self.assertEqual(self._scope(boom, '["mutation"]')[1], "run=true\nmutation=true\nmutation_marker=on\n")
        self.assertEqual(self._scope(boom, "[]")[1], "run=true\nmutation=false\nmutation_marker=off\n")
        self.assertEqual(self._scope(boom)[1], "run=true\nmutation=true\nmutation_marker=on\n")

    def test_scope_without_a_pull_request_writes_no_mutation_output(self):
        # the main-push path never passes --pr: the output stays unset and every mutation job's `!= 'false'` holds
        self.assertEqual(Scope._run_scope(Scope(), ["capture/src/a.py"]), (0, "run=true\n"))

    def test_verdict_command_posts_the_marker(self):
        f = forge_with_plan("capture")
        old = g.make_api
        g.make_api = lambda base, tok: f
        os.environ["GH_TOKEN"] = "x"
        try:
            with tempfile.TemporaryDirectory() as d:
                xml = os.path.join(d, "r.xml")
                open(xml, "w").write('<testsuite tests="7" skipped="0"/>')
                f.put("capture / test (pull_request)", "pending")
                g.main(["verdict", "--component", "capture", "--state", "success", "--mutation", "off", "--api", "u",
                        "--repo", "o/r", "--sha", "s", "--junit", xml])
                self.assertEqual(f.gate(), "failure")
                self.assertIn(self.REASON, [r for r in f.rows if r["context"] == "gate"][-1]["description"])
                g.main(["verdict", "--component", "capture", "--state", "success", "--mutation", "early", "--api", "u",
                        "--repo", "o/r", "--sha", "s", "--junit", xml])
                self.assertEqual(f.gate(), "failure")
                self.assertIn("mutation=early", [r for r in f.rows if r["context"] == "verdict/capture"][-1]["description"])
                f.put("capture / test (pull_request)", "pending")
                g.main(["verdict", "--component", "capture", "--state", "success", "--mutation", "on", "--api", "u",
                        "--repo", "o/r", "--sha", "s", "--junit", xml])
                self.assertEqual(f.gate(), "success")
        finally:
            g.make_api = old

    def test_every_workflow_passes_the_marker_and_gates_its_mutation_jobs(self):
        for comp, (_wf, fname, _job, _also) in g.COMPONENTS.items():
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                text = f.read()
            if comp == "scaffolding":
                # No mutation jobs: a label change has nothing to re-run, and its verdict carries `mutation=na`.
                self.assertNotRegex(text, r"(?m)^  mutation[\w-]*:", fname)
                self.assertNotIn("labeled", text, fname)
                self.assertNotIn("--mutation", text, fname)
                continue
            self.assertIn("types: [opened, synchronize, reopened, labeled]", text, fname)
            one_job = comp in ("core", "reader-backend", "reader", "contracts")
            if not one_job:
                self.assertIn("mutation: ${{ steps.scope.outputs.mutation }}", text, fname)
                self.assertIn("mutation_marker: ${{ steps.scope.outputs.mutation_marker }}", text, fname)
            self.assertIn(f"({'steps' if one_job else 'needs'}.scope.outputs.mutation_marker || 'on')", text, fname)
            self.assertIn("--pr \"$PR\"", text, fname)
            self.assertRegex(text, rf"verdict --component {comp} --state [^\n]*\n\s+--mutation ", fname)
            # parse_paths must still read the filter with `types:` beside it
            self.assertTrue(g.parse_paths(text), fname)
        for fname, shards in SHARDS.items():
            if fname in ("core.yml", "reader-backend.yml", "ci.yml", "contracts.yml"):
                continue  # its test job plans the sets (the OneJob classes)
            jobs = list(shards.values())
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                blocks = Scope._jobs(f.read())
            for j in jobs:
                cond = re.search(r"(?m)^    if:(.*)$", blocks[j]).group(1)
                self.assertIn("needs.scope.outputs.mutation != 'false'", cond, f"{fname}: {j}")

    def test_a_removed_label_starts_no_workflow_and_an_added_one_is_never_filtered_by_name(self):
        """Issue #472. A run started by removing a label could never make the head ready, and threw its results away.
        A run for an added label must not be skipped by the label's name: its skipped jobs report success on the same
        contexts and would cover a red or waiting `mutation-all`, as the second half shows."""
        for fname in sorted(os.listdir(WF)):
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                text = f.read()
            self.assertNotRegex(text, r"\bunlabeled\b", fname)
            # the concurrency rule may name a label (Issue #455): it decides which run is cancelled, not which jobs run
            self.assertNotIn("github.event.label.", re.sub(r"(?m)^  cancel-in-progress:.*$", "", text), fname)
        rows = {"contracts / validate (pull_request)": ("success", ""), "verdict/contracts": ("success", "tests=953 mutation=on")}
        aggregate = "contracts / mutation-all (pull_request)"
        self.assertEqual(g.decide(["contracts"], dict(rows, **{aggregate: ("failure", "Failing after 3m")}))[0], "fail")
        self.assertEqual(g.decide(["contracts"], dict(rows, **{aggregate: ("success", "Has been skipped")}))[0], "pass")



class MainSkip(unittest.TestCase):
    """Issue #443: this forge hands every job that has an `if` to a runner to evaluate, even one that is going to be
    skipped, but skips a job with no `if` on the server once a job it needs is skipped. So each set of mutation shards
    has no `if` and needs one go job that decides for it; a push to main or an unlabelled pull request then skips the
    go job once and the shards with it, without queueing them for runners."""

    def _blocks(self, fname):
        with open(os.path.join(WF, fname), encoding="utf-8") as f:
            return Scope._jobs(f.read())

    @staticmethod
    def _needs(blk):
        return re.findall(r"[A-Za-z0-9_-]+", re.search(r"(?m)^    needs:(.*)$", blk).group(1))

    def test_shards_have_no_if_and_need_their_go_job(self):
        for fname, shards in SHARDS.items():
            blocks = self._blocks(fname)
            for shard, go in shards.items():
                self.assertIsNone(re.search(r"(?m)^    if:", blocks[shard]), f"{fname}: {shard} must have no if")
                self.assertIn(go, self._needs(blocks[shard]), f"{fname}: {shard} needs {go}")

    def test_shards_need_nothing_a_manual_run_skips(self):
        # a manual run skips `scope`, so a shard needing it would be skipped in every manual run
        for fname, shards in SHARDS.items():
            blocks = self._blocks(fname)
            for shard in shards:
                for need in self._needs(blocks[shard]):
                    self.assertNotEqual(need, "scope", f"{fname}: {shard}")
                    cond = re.search(r"(?m)^    if:(.*)$", blocks[need])
                    if cond:
                        self.assertNotIn("github.event_name == 'pull_request' ||", cond.group(1), f"{fname}: {need}")

    def test_go_jobs_skip_on_main_and_without_the_label(self):
        for fname, shards in SHARDS.items():
            blocks = self._blocks(fname)
            if fname in ("core.yml", "reader-backend.yml", "ci.yml", "contracts.yml"):
                continue  # the test job's plan says no mutants there (the OneJob classes)
            for go in shards.values():
                cond = re.search(r"(?m)^    if:(.*)$", blocks[go]).group(1)
                self.assertIn("!(github.event_name == 'push' && github.ref == 'refs/heads/main')", cond, f"{fname}: {go}")
                self.assertIn("needs.scope.outputs.mutation != 'false'", cond, f"{fname}: {go}")
                self.assertIn("needs.scope.outputs.run != 'false'", cond, f"{fname}: {go}")
                self.assertIn("scope", self._needs(blocks[go]), f"{fname}: {go}")

    def test_no_shard_step_reads_scope(self):
        # scope is not among the shards' needs, so a step reading it would read nothing; the go job forwards outputs
        for fname, shards in SHARDS.items():
            blocks = self._blocks(fname)
            for shard in shards:
                self.assertNotIn("needs.scope.", blocks[shard], f"{fname}: {shard}")

    def test_every_matrix_mutation_job_is_listed(self):
        for fname in SHARDS:
            for name, blk in self._blocks(fname).items():
                if "mutation" in name and "matrix:" in blk and not name.endswith("-go"):
                    self.assertIn(name, SHARDS[fname], f"{fname}: {name} is a shard set without a go job")

    def test_no_mutant_job_queues_for_a_long_runner_only_to_be_skipped(self):
        """A job with an `if` waits for its runner before it is skipped, so one that runs mutants must have none."""
        found = set()
        for fname in sorted(os.listdir(WF)):
            for name, blk in self._blocks(fname).items():
                if "mutation" in name and not re.search(r"(?m)^    runs-on:.*\bshort\b", blk) and re.search(r"(?m)^    if:", blk):
                    found.add(name)
        self.assertEqual(found, set())


class ManualRun(unittest.TestCase):
    """Issue #419: a manual run on a pull request's branch posts on the same head. It is advisory and must not move the gate."""
    AGG = "contracts / mutation-all (pull_request)"

    def _run(self, forge, event, *argv):
        with mock.patch.object(g, "make_api", lambda base, tok: forge), \
                mock.patch.dict(os.environ, {"GH_TOKEN": "x", "GITHUB_EVENT_NAME": event}):
            self.assertEqual(g.main([argv[0], "--component", "contracts", "--api", "u", "--repo", "o/r", "--sha", "s", *argv[1:]]), 0)

    def _verdict(self, forge, event, marker, state="success"):
        with tempfile.TemporaryDirectory() as d:
            junit = os.path.join(d, "r.xml")
            with open(junit, "w", encoding="utf-8") as f:
                f.write('<testsuites><testsuite tests="1"><testcase name="a"/></testsuite></testsuites>')
            self._run(forge, event, "verdict", "--state", state, "--mutation", marker, "--junit", junit)

    def _pull_request(self, marker):
        """A pull request's run of the head has ended, its mutation jobs skipped or green."""
        f = forge_with_plan("contracts")
        f.put("contracts / validate (pull_request)", "success")
        self._verdict(f, "pull_request", marker)
        f.put(self.AGG, "success", "Has been skipped" if marker != "on" else "Successful in 9m")
        g.evaluate_and_post(f, "o/r", "s")
        return f

    def test_the_gate_of_an_untested_head_stays_red_through_a_manual_run(self):
        for marker, reason in (("off", g.NO_MUTATION_REASON), ("early", "label before approval")):
            f = self._pull_request(marker)
            for step in (("evaluate", "--job", "validate", "--state", "pending"), None,
                         ("evaluate", "--job", "mutation-all", "--state", "success")):
                if step:
                    self._run(f, "workflow_dispatch", *step)
                else:
                    self._verdict(f, "workflow_dispatch", "na")
                g.evaluate_and_post(f, "o/r", "s")  # any other job that ends now
                last = [r for r in f.rows if r["context"] == "gate"][-1]
                self.assertEqual(last["status"], "failure", (marker, step))
                self.assertIn(reason, last["description"])

    def test_a_red_manual_run_leaves_a_green_gate_alone(self):
        f = self._pull_request("on")
        self.assertEqual(f.gate(), "success")
        before = list(f.rows)
        self._verdict(f, "workflow_dispatch", "na", "failure")
        self._run(f, "workflow_dispatch", "evaluate", "--job", "mutation-all", "--state", "failure")
        self.assertEqual(f.rows, before)

    def test_a_manual_run_does_not_end_the_wait_for_the_pull_requests_own_mutants(self):
        f = self._pull_request("on")
        f.put(self.AGG, "pending")
        g.evaluate_and_post(f, "o/r", "s")
        self._verdict(f, "workflow_dispatch", "na")
        self._run(f, "workflow_dispatch", "evaluate", "--job", "mutation-all", "--state", "success")
        self.assertEqual(f.gate(), "pending")

    def test_every_other_event_still_posts(self):
        for event in ("pull_request", "push", "schedule"):
            f = forge_with_plan("contracts")
            self._verdict(f, event, "na")
            self.assertEqual([c for c, _s in f.posts], ["verdict/contracts", "gate"], event)
            self._run(f, event, "evaluate", "--job", "mutation-all", "--state", "success")
            self.assertEqual(f.gate(), "success", event)


class CommitForge(FakeForge):
    """A forge that keeps each commit's statuses apart, as the real one does."""
    def __init__(self):
        super().__init__()
        self.commits = {}

    def on(self, sha):
        return self.commits.setdefault(sha, forge_with_plan("core"))

    def __call__(self, method, path, body=None):
        m = re.match(r"/repos/o/r/(?:commits/(\w+)/statuses|statuses/(\w+)$)", path)
        return self.on(m.group(1) or m.group(2))(method, path, body)


class Inherit(unittest.TestCase):
    """Issue #455: a label event starts a component's workflow again on the same head. It takes over the head's green test
    verdict and runs only the mutation jobs; in doubt it runs the tests."""
    TEST, AGG = "core / test (pull_request)", "core / mutation-all (pull_request)"

    def _main(self, forge, *argv):
        old = g.make_api
        g.make_api = lambda base, tok: forge
        os.environ["GH_TOKEN"] = "x"
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.environ["GITHUB_OUTPUT"] = os.path.join(d, "out")
                self.assertEqual(g.main([argv[0], "--api", "u", "--repo", "o/r", *argv[1:]]), 0)
                if not os.path.exists(out):
                    return ""
                with open(out, encoding="utf-8") as f:
                    return f.read()
        finally:
            g.make_api = old
            del os.environ["GITHUB_OUTPUT"]

    def _pushed(self, sha="aaaa"):
        """A head whose push run ended with green tests and, without the label, no mutant tried."""
        forge = CommitForge()
        f = forge.on(sha)
        f.put(self.TEST, "pending")
        f.put("verdict/core", "success", "tests=2020 mutation=off")
        f.put(self.TEST, "success")
        f.put(self.AGG, "success")
        return forge, f

    def test_the_green_verdict_of_the_same_head_is_taken_over(self):
        forge, f = self._pushed()
        f.put(self.TEST, "pending", "Blocked by required conditions")  # the label run's own job, not started
        self.assertEqual(self._main(forge, "inherit", "--component", "core", "--sha", "aaaa"), "inherited_tests=2020\n")

    def test_a_verdict_of_another_head_or_component_is_not(self):
        forge, _f = self._pushed("aaaa")
        self.assertEqual(self._main(forge, "inherit", "--component", "core", "--sha", "bbbb"), "")
        self.assertEqual(self._main(forge, "inherit", "--component", "capture", "--sha", "aaaa"), "")

    def test_in_doubt_the_tests_run(self):
        def st(verdict, native=("success", "")):
            return {self.TEST: native, **({} if verdict is None else {"verdict/core": verdict})}
        self.assertEqual(g.inheritable(st(("success", "tests=7 mutation=off")), "core"), 7)
        self.assertEqual(g.inheritable(st(("success", "tests=7 mutation=on inherited")), "core"), 7)
        for verdict in (None, ("failure", "tests=7"), ("pending", "tests=7"), ("error", "tests=7"), ("success", "tests=0"),
                        ("success", ""), ("success", "tests=x")):
            self.assertIsNone(g.inheritable(st(verdict), "core"), verdict)
        for native in (("failure", "Failing after 3m"), ("failure", "Has been cancelled")):
            self.assertIsNone(g.inheritable(st(("success", "tests=7"), native), "core"), native)

        def down(method, path, body=None):
            raise OSError("down")
        self.assertEqual(self._main(down, "inherit", "--component", "core", "--sha", "aaaa"), "")

    def test_the_gate_waits_for_the_label_runs_mutants(self):
        """The push run's aggregate is green with every mutant skipped, and is still the newest row of that job while the
        label's run tries its mutants. Neither the inherited verdict nor any other evaluation may turn the gate green on it."""
        forge, f = self._pushed()
        verdict = ("verdict", "--component", "core", "--state", "success", "--mutation", "on", "--inherited-tests", "2020",
                   "--sha", "aaaa")
        self._main(forge, *verdict)
        self.assertEqual([r for r in f.rows if r["context"] == "verdict/core"][-1]["description"],
                         "tests=2020 mutation=on inherited")
        self.assertEqual(f.gate(), "pending")
        f.put(self.TEST, "success")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "pending")
        self._main(forge, "evaluate", "--component", "core", "--job", "mutation-all", "--state", "failure", "--sha", "aaaa")
        self.assertEqual(f.gate(), "failure")
        self._main(forge, "evaluate", "--component", "core", "--job", "mutation-all", "--state", "success", "--sha", "aaaa")
        self.assertEqual(f.gate(), "success")
        f.put(self.AGG, "success")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "success")

    def test_a_nightlys_new_verdict_does_not_reopen_mains_gate(self):
        """The forge posts no job status for a scheduled run, only this script's own rows: the aggregate row on main stays the
        push run's, older than the nightly's verdict. The next component's evaluation must still read the gate green."""
        f = forge_with_plan("contracts,coverage")
        for ctx, desc in (("contracts / validate (push)", ""), ("verdict/contracts", "tests=9 mutation=na"),
                          ("contracts / mutation-all (push)", "Has been skipped"), ("coverage / test (push)", ""),
                          ("verdict/coverage", "tests=9 mutation=na")):
            f.put(ctx, "success", desc)
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "success")
        f.put("verdict/contracts", "success", "tests=9 mutation=na")
        f.put("verdict/coverage", "success", "tests=9 mutation=na")
        g.evaluate_and_post(f, "o/r", "s")
        self.assertEqual(f.gate(), "success")

    def test_an_inherited_verdict_still_names_the_jobs_that_follow(self):
        """Core's label run counts its mutants and names the jobs that try them; the gate waits for exactly those."""
        forge, f = self._pushed()
        for await_, want, gate in (("mutation-changed", "await=mutation-changed", "pending"), ("", "await=none", "success")):
            self._main(forge, "verdict", "--component", "core", "--state", "success", "--mutation", "on", "--inherited-tests",
                       "2020", "--await", await_, "--sha", "aaaa")
            self.assertEqual([r for r in f.rows if r["context"] == "verdict/core"][-1]["description"],
                             f"tests=2020 mutation=on {want} inherited")
            self.assertEqual(f.gate(), gate)
            self.assertEqual(self._main(forge, "inherit", "--component", "core", "--sha", "aaaa"), "inherited_tests=2020\n")

    def test_an_inherited_count_does_not_hide_a_failed_job(self):
        """Three components run their mutants in the test job: a surviving mutant fails it, and the next run tests again."""
        forge, f = self._pushed()
        self._main(forge, "verdict", "--component", "core", "--state", "failure", "--mutation", "on", "--inherited-tests",
                   "2020", "--sha", "aaaa")
        self.assertEqual(f.gate(), "failure")
        self.assertEqual(self._main(forge, "inherit", "--component", "core", "--sha", "aaaa"), "")

    def test_without_an_inherited_count_the_reports_are_counted(self):
        forge, f = self._pushed()
        self._main(forge, "verdict", "--component", "core", "--state", "success", "--mutation", "on", "--inherited-tests", "",
                   "--sha", "aaaa")
        self.assertEqual(f.gate(), "failure")  # no report, so no tests

    def test_an_aggregate_always_ends_after_its_test_job(self):
        """`decide` reads an aggregate older than the verdict as another run's."""
        for comp, (_wf, fname, job, also) in g.COMPONENTS.items():
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                jobs = Scope._jobs(f.read())
            for a in also:
                key = a if a in jobs else re.sub(r"-\d+$", "", a)  # a matrix job's parts: `mutation-1` is a part of `mutation`
                needs = re.search(r"(?m)^    needs:(.*)$", jobs[key]).group(1)
                self.assertIn(job, re.findall(r"[A-Za-z0-9_-]+", needs), f"{fname}: {a}")

    def test_which_label_events_cancel_the_run_in_progress(self):
        """`mutation` and `full-ci` do: a label's run that waits behind a queued run waited 15 hours. No other label event
        does: a priority label, or the removal of a label, would throw away running tests for nothing."""
        # `labeled`, `unlabeled` and `synchronize` are the trigger types; the forge's payload says `label_updated`,
        # `label_cleared` and `synchronized`.
        cases = [("pull_request", a, "", True) for a in ("opened", "synchronize", "synchronized", "reopened")]
        cases += [("pull_request", a, n, n in ("mutation", "full-ci")) for a in ("labeled", "label_updated")
                  for n in ("mutation", "full-ci", "P2", "area:core")]
        cases += [("pull_request", a, n, False) for a in ("unlabeled", "label_cleared") for n in ("mutation", "full-ci", "P2")]
        cases += [("schedule", "", "", True), ("push", "", "", False), ("workflow_dispatch", "", "", False)]
        seen = 0
        for _wf, fname, _job, _also in g.COMPONENTS.values():
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                text = f.read()
            if "labeled" not in text:
                continue
            seen += 1
            expr = re.search(r"(?m)^  cancel-in-progress: \$\{\{ (.*) \}\}$", text).group(1)
            py = re.sub(r"!(?!=)", " not ", expr).replace("&&", " and ").replace("||", " or ")
            for name in ("github.event_name", "github.event.action", "github.event.label.name"):
                py = re.sub(re.escape(name) + r"\b", name.replace(".", "_"), py)
            for event, action, label, want in cases:
                got = eval(py, {"contains": lambda a, b: b in a, "github_event_name": event, "github_event_action": action,
                                "github_event_label_name": label})
                self.assertIs(got, want, (fname, event, action, label))
        self.assertEqual(seen, 8)

    def test_every_labelled_workflow_is_wired(self):
        for comp, (_wf, fname, job, _also) in g.COMPONENTS.items():
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                text = f.read()
            if "labeled" not in text:
                self.assertNotIn("inherited_tests", text, fname)
                continue
            jobs = Scope._jobs(text)
            if "scope" in jobs:
                where, run_tests = "scope", "!needs.scope.outputs.inherited_tests"
                self.assertIn("inherited_tests: ${{ steps.inherit.outputs.inherited_tests }}", jobs["scope"], fname)
            else:  # one job per component (Issue #401): the step stands in the test job itself
                where, run_tests = job, "!steps.inherit.outputs.inherited_tests"
            step = jobs[where].split("      - id: inherit\n", 1)[1].split("\n      - ", 1)[0]
            self.assertIn("continue-on-error: true", step, fname)
            # only a label event: a push and a reopened pull request always test
            self.assertRegex(step, r"(?m)^        if: .*github\.event_name == 'pull_request' && contains\(github\.event\.action, 'label'\)$", fname)
            self.assertIn(f"ci_gate.py inherit --component {comp}\n", step, fname)
            self.assertIn('--sha "${{ github.event.pull_request.head.sha }}"', step, fname)
            self.assertIn(f'--inherited-tests "${{{{ {run_tests[1:]} }}}}"', jobs[job], fname)
            steps = re.split(r"(?m)^(?=      - )", jobs[job])[1:]
            suites = [s for s in steps if re.search(r"make check-|npm run e2e|_process_check\.sh|app_test_replay\.py|compose_check\.py", s)]
            self.assertTrue(any("make check-" in s for s in suites), fname)
            for s in suites:
                self.assertIn(run_tests, re.search(r"(?m)^        if: (.*)$", s).group(1), f"{fname}: {s[:80]}")
            for s in steps:  # the mutants, the checkout and the verdict never depend on it
                if re.search(r"scripts/mutation\.py|actions/checkout|ci_gate\.py", s):
                    self.assertNotIn(run_tests, s, f"{fname}: {s[:80]}")
            # Trying mutants needs the environment `make check-` would have made; counting them or checking patterns does not.
            if any(re.search(r"scripts/mutation\.py(?! --(?:count|check-patterns)\b)", s) for s in steps):
                self.assertIn(f"          make {comp}/.venv/.ok\n", jobs[job], fname)


class ShortRunners(unittest.TestCase):
    """Issue #479: the `short` runners are few and keep the queue of the deciding jobs short. A job moves there only by
    name, and only one that checks out, runs a few lines of shell and this repository's gate scripts."""
    JOBS = {
        "auto-tag.yml": {"tag"},
        "capture.yml": {"scope"},
        "ci.yml": {"reader-mutation-go", "reader-mutation-changed-go", "reader-mutation"},
        "connector.yml": {"scope", "mutation-go"},
        "contracts.yml": {"mutation-go", "mutation-changed-go", "mutation-all"},
        "core-image.yml": {"scope"},
        "core.yml": {"mutation-go", "jobs-mutation-go", "mutation-changed-go", "jobs-mutation-changed-go", "mutation-all"},
        "coverage.yml": {"scope"},
        "gate.yml": {"gate"},
        "images.yml": {"scope"},
        "processing.yml": {"scope"},
        "reader-backend.yml": {"mutation-go"},
        "scaffolding.yml": {"scope"},
    }
    # One job works on a long runner and waits for a short one only in the runs that skip it (Issue #485), so its runner
    # and its `if` must ask the same question: the nightly report works in nightly and manual runs only.
    REPORT = "mutation-report"
    NIGHTLY = "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')"

    def _short(self):
        for fname in sorted(os.listdir(WF)):
            if fname.endswith((".yml", ".yaml")):
                with open(os.path.join(WF, fname), encoding="utf-8") as f:
                    for job, block in Scope._jobs(f.read()).items():
                        runs_on = re.search(r"(?m)^    runs-on: *(.*)$", block)
                        if runs_on and re.search(r"\bshort\b", runs_on.group(1)):
                            yield fname, job, block

    def test_exactly_these_jobs_run_on_the_short_runners(self):
        found = {}
        for fname, job, block in self._short():
            if "runs-on: short\n" in block:
                found.setdefault(fname, set()).add(job)
        self.assertEqual(found, self.JOBS)

    def test_a_job_that_is_only_skipped_there_never_works_there(self):
        found = set()
        for fname, job, block in self._short():
            if "runs-on: short\n" in block:
                continue
            found.add((fname, job))
            self.assertEqual(re.search(r"(?m)^    runs-on: *(.*)$", block).group(1),
                             "${{ " + self.NIGHTLY + " && 'mecon-public' || 'short' }}", f"{fname}: {job}")
            self.assertRegex(re.search(r"(?m)^    if: *(.*)$", block).group(1),
                             r"^\$\{\{ always\(\) && " + re.escape(self.NIGHTLY) + r" && needs\.(scope|test|reader|validate)\.outputs\.run != 'false' \}\}$",
                             f"{fname}: {job}")
        reports = set()
        for fname in sorted(os.listdir(WF)):
            with open(os.path.join(WF, fname), encoding="utf-8") as f:
                if self.REPORT in Scope._jobs(f.read()):
                    reports.add((fname, self.REPORT))
        self.assertEqual(found, reports)
        self.assertEqual(len(reports), 8)

    def test_they_do_no_real_work(self):
        for fname, job, block in self._short():
            if job == self.REPORT:
                continue  # skipped there, see above
            self.assertLessEqual(int(re.search(r"(?m)^    timeout-minutes: (\d+)", block).group(1)), 10, f"{fname}: {job}")
            self.assertEqual(set(re.findall(r"uses: ([\w./-]+)@", block)) - {"actions/checkout"}, set(), f"{fname}: {job}")
            self.assertNotRegex(block, r"\b(npm|pip|make|docker|apt-get|mutation\.py|mutation\.mjs)\b", f"{fname}: {job}")
            if job.endswith("-go"):
                steps = re.findall(r"(?m)^      - .*$", block)
                self.assertRegex("\n".join(steps), r'^      - run: echo "the (shards|mutants) run"$', f"{fname}: {job}")


class Retarget(unittest.TestCase):
    """Issue #404: a pull request stacked on another branch is retargeted to main. Its head, and so its statuses, stay;
    a plan made against the old base must not stand."""

    def _repo(self, d):
        run = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a],  # noqa: E731
                                        cwd=d, check=True, capture_output=True, text=True).stdout.strip()
        run("init", "-q", "-b", "main")
        run("commit", "-q", "--allow-empty", "-m", "main")
        main = run("rev-parse", "HEAD")
        run("checkout", "-q", "-b", "a")
        os.makedirs(os.path.join(d, "core", "src"))
        with open(os.path.join(d, "core", "src", "x.py"), "w") as f:
            f.write("x = 1\n")
        run("add", ".")
        run("commit", "-q", "-m", "a: core code")
        a_tip = run("rev-parse", "HEAD")
        run("checkout", "-q", "-b", "b")
        os.makedirs(os.path.join(d, "docs"))
        with open(os.path.join(d, "docs", "y.md"), "w") as f:
            f.write("y\n")
        run("add", ".")
        run("commit", "-q", "-m", "b: docs")
        return main, a_tip, run("rev-parse", "HEAD")

    def test_the_old_base_plans_nothing_and_the_current_base_plans_core(self):
        with tempfile.TemporaryDirectory() as d:
            main, a_tip, head = self._repo(d)
            cwd = os.getcwd()
            os.chdir(d)
            try:
                paths = g.load_paths(WF)
                stale = g.changed_files(a_tip, head)
                self.assertEqual(stale, ["docs/y.md"])  # a non-empty file list, but no component
                self.assertEqual(sorted(g.components_for(stale, paths)), [])
                f = PrForge(base_ref="main", tips={"main": main})
                base = g.current_pr_base(f, "o/r", "9")
                self.assertEqual(base, main)
                self.assertIn("core", g.components_for(g.changed_files(base, head), paths))
            finally:
                os.chdir(cwd)

    def test_the_plan_command_diffs_against_the_pull_requests_base_now(self):
        f = PrForge(base_ref="main", tips={"main": "c" * 40})
        seen = []
        old = (g.changed_files, g.make_api)
        g.changed_files = lambda b, h: seen.append(b) or ["core/src/a.py"]
        g.make_api = lambda base, tok: f
        os.environ["GH_TOKEN"] = "x"
        try:
            rc = g.main(["plan", "--base", "a" * 40, "--head", "h", "--workflows", WF, "--api", "u", "--repo", "o/r",
                         "--sha", "s", "--pr", "9"])
        finally:
            g.changed_files, g.make_api = old
        self.assertEqual((rc, seen), (0, ["c" * 40]))
        self.assertEqual(f.gate(), "pending")

    def test_an_unreadable_base_plans_every_component(self):
        """Not the payload's base: that is the stale one, here a docs-only diff that would plan nothing."""
        f = PrForge(base_ref="main", tips={})

        def diff(b, h):
            if b == "NOBASE":
                raise subprocess.CalledProcessError(128, "git diff")
            return ["docs/y.md"]
        old = (g.changed_files, g.make_api)
        g.changed_files, g.make_api = diff, (lambda base, tok: f)
        os.environ["GH_TOKEN"] = "x"
        try:
            rc = g.main(["plan", "--base", "a" * 40, "--head", "h", "--workflows", WF, "--api", "u", "--repo", "o/r",
                         "--sha", "s", "--pr", "9"])
        finally:
            g.changed_files, g.make_api = old
        self.assertEqual(rc, 0)
        plan = [r for r in f.rows if r["context"] == "gate/plan"][-1]["description"]
        self.assertEqual(sorted(g.parse_plan(plan)), sorted(g.COMPONENTS))

    def test_the_gate_runs_on_a_retarget_and_a_plain_edit_cannot_cancel_it(self):
        text = open(os.path.join(WF, "gate.yml"), encoding="utf-8").read()
        self.assertIn("types: [opened, synchronize, reopened, edited]", text)
        self.assertIn("if: github.event.action != 'edited' || github.event.changes.ref", text)
        self.assertIn("github.event.action == 'edited' && !github.event.changes.ref && '-edit' || ''", text)
        self.assertIn("format('--pr {0}', github.event.pull_request.number)", text)


class PrForge(FakeForge):
    """FakeForge plus the pull request and branch reads of current_pr_base."""

    def __init__(self, base_ref, tips):
        super().__init__()
        self.base_ref, self.tips = base_ref, tips

    def __call__(self, method, path, body=None):
        if method == "GET" and "/pulls/" in path:
            return {"base": {"ref": self.base_ref}}
        if method == "GET" and "/branches/" in path:
            ref = path.rsplit("/", 1)[1]
            if ref not in self.tips:
                raise OSError("404")
            return {"commit": {"id": self.tips[ref]}}
        return super().__call__(method, path, body)


def run_url(run, job):
    return f"/o/r/actions/runs/{run}/jobs/{job}"


class NewerRunQueued(unittest.TestCase):
    """Issue #454: a verdict without the mutation set waits, not red, while a newer run of its workflow on the same head
    has not ended (the label event's run). The rows follow PR 408's head on 2026-12-29."""

    REASON = "mutation not run (no `mutation` label)"
    T, S, R = "capture / test (pull_request)", "capture / scope (pull_request)", "capture / mutation-report (pull_request)"

    def first_run(self, f, run=3994):
        f.put(self.S, "pending", "Waiting to run", run_url(run, 0))
        f.put(self.T, "pending", "Blocked by required conditions", run_url(run, 1))
        f.put(self.R, "pending", "Blocked by required conditions", run_url(run, 2))
        f.put(self.S, "success", "Successful in 7s", run_url(run, 0))
        f.put(self.T, "pending", "Waiting to run", run_url(run, 1))

    def second_run_queued(self, f, run=4005):
        f.put(self.S, "pending", "Waiting to run", run_url(run, 0))
        f.put(self.T, "pending", "Blocked by required conditions", run_url(run, 1))

    def verdict_of_first(self, f, state="success", desc="tests=140 mutation=off"):
        f.put(self.T, "pending", "Has started running", run_url(3994, 1))
        f.put("verdict/capture", state, desc)

    def forge(self, second=True):
        f = forge_with_plan("capture")
        self.first_run(f)
        if second:
            self.second_run_queued(f)
        self.verdict_of_first(f)
        return f

    def test_the_three_steps_wait_for_the_newer_run(self):
        f = self.forge()
        v, why = g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "success"))
        self.assertEqual(v, "wait")
        self.assertEqual(why, ["capture: a newer run is queued (run 4005)"])
        self.assertEqual(f.gate(), "pending")

    def test_without_the_second_run_it_is_red_as_today(self):
        v, why = g.evaluate_and_post(self.forge(second=False), "o/r", "s", ("capture", "test", "success"))
        self.assertEqual((v, why), ("fail", [f"capture: {self.REASON}"]))

    def test_a_label_before_approval_waits_too_and_is_red_without_the_newer_run(self):
        f = forge_with_plan("capture")
        self.first_run(f)
        self.second_run_queued(f)
        self.verdict_of_first(f, desc="tests=140 mutation=early")
        v, why = g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "success"))
        self.assertEqual((v, why), ("wait", ["capture: a newer run is queued (run 4005)"]))
        f = forge_with_plan("capture")
        self.first_run(f)
        self.verdict_of_first(f, desc="tests=140 mutation=early")
        v, why = g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "success"))
        self.assertEqual((v, why), ("fail", [f"capture: {g.EARLY_LABEL_REASON}"]))

    def test_after_the_second_run_ended_without_a_verdict_it_is_red(self):
        f = self.forge()
        f.put(self.T, "success", "Successful in 1m3s", run_url(3994, 1))
        f.put(self.R, "success", "Has been skipped", run_url(3994, 2))
        f.put(self.S, "success", "Successful in 5s", run_url(4005, 0))
        f.put(self.T, "success", "Has been skipped", run_url(4005, 1))
        f.put(self.R, "success", "Has been skipped", run_url(4005, 2))
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s")), ("fail", [f"capture: {self.REASON}"]))

    def test_a_cancelled_second_run_has_ended(self):
        f = self.forge()
        f.put(self.T, "success", "Successful in 1m3s", run_url(3994, 1))
        f.put(self.S, "failure", g.CANCELLED, run_url(4005, 0))
        f.put(self.T, "success", "Has been skipped", run_url(4005, 1))
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))[0], "fail")

    def test_a_failed_test_in_the_first_run_stays_red(self):
        f = forge_with_plan("capture")
        self.first_run(f)
        self.second_run_queued(f)
        self.verdict_of_first(f, "failure", "tests=0 mutation=off")
        f.put(self.T, "failure", "Failure", run_url(3994, 1))
        v, why = g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))
        self.assertEqual(v, "fail")
        self.assertNotIn("newer run", why[0])

    def test_a_failed_verdict_stays_red_while_its_job_is_finishing(self):
        f = forge_with_plan("capture")
        self.first_run(f)
        self.second_run_queued(f)
        self.verdict_of_first(f, "failure", "tests=0 mutation=off")
        v, why = g.evaluate_and_post(f, "o/r", "s", ("capture", "test", "failure"))
        self.assertEqual(v, "fail")
        self.assertNotIn("newer run", why[0])

    def test_a_failed_verdict_with_a_green_job_stays_red(self):
        # the job itself reads green and older than the verdict, so only the verdict's own state decides
        f = forge_with_plan("capture")
        self.first_run(f)
        self.second_run_queued(f)
        self.verdict_of_first(f, "failure", "tests=0 mutation=off")
        v, why = g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))
        self.assertEqual(v, "fail")
        self.assertIn("verdict failure", why[0])

    def test_the_verdict_s_run_is_read_from_its_own_job_only(self):
        # the newer run's scope starts between the first run's test start and its verdict: the verdict is still 3994's
        f = forge_with_plan("capture")
        self.first_run(f)
        self.second_run_queued(f)
        f.put(self.T, "pending", "Has started running", run_url(3994, 1))
        f.put(self.S, "pending", "Has started running", run_url(4005, 0))
        f.put("verdict/capture", "success", "tests=140 mutation=off")
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))[0], "wait")

    def test_the_verdict_s_run_is_read_from_rows_before_it_only(self):
        # a row of the newer run's test job after the verdict does not make the verdict that run's
        f = self.forge()
        f.put(self.T, "success", "Has been skipped", run_url(4005, 1))
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s")),
                         ("wait", ["capture: a newer run is queued (run 4005)"]))

    def test_no_verdict_row_answers_none(self):
        st = g.Statuses({}, rows=[(1, self.T, "pending", "", run_url(4005, 1))])
        self.assertIsNone(g.newer_run_open(st, "capture", "test", "verdict/capture"))

    def test_a_queued_run_of_another_workflow_does_not_count(self):
        f = self.forge(second=False)
        f.put("images / smoke (capture, mecon-capture)", "pending", "Waiting to run", run_url(4006, 6))
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))[0], "fail")

    def test_an_older_run_still_open_does_not_count(self):
        # the verdict came from the newer run; the older run's rows still read pending
        f = forge_with_plan("capture")
        self.first_run(f, 3994)
        self.first_run(f, 4005)
        f.put(self.T, "pending", "Has started running", run_url(4005, 1))
        f.put("verdict/capture", "success", "tests=140 mutation=off")
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))[0], "fail")

    def test_the_newer_run_s_own_verdict_decides(self):
        f = self.forge()
        f.put(self.T, "pending", "Has started running", run_url(4005, 1))
        f.put("verdict/capture", "success", "tests=140 mutation=on")
        f.put(self.T, "success", "Successful in 2m3s", run_url(4005, 1))
        f.put(self.S, "success", "Successful in 5s", run_url(4005, 0))
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))[0], "pass")

    def test_rows_without_run_numbers_keep_today_s_red(self):
        # plain dicts and rows with no target_url (older forge rows, other tests) cannot tell: red as before
        st = {"verdict/capture": ("success", "tests=4 mutation=off"), self.T: ("success", "")}
        self.assertEqual(g.decide({"capture"}, st)[0], "fail")
        f = forge_with_plan("capture")
        f.put(self.T, "pending", "Has started running")
        f.put("verdict/capture", "success", "tests=4 mutation=off")
        f.put(self.S, "pending", "Waiting to run", run_url(4005, 0))  # not the test job: that would read as running
        self.assertEqual(g.decide({"capture"}, g.latest_statuses(f, "o/r", "s"))[0], "fail")

    def test_run_of(self):
        self.assertEqual(g.run_of("/o/r/actions/runs/4005/jobs/1"), 4005)
        self.assertEqual(g.run_of("https://h/o/r/actions/runs/12"), 12)
        self.assertIsNone(g.run_of("/o/r/actions/runs/12x/jobs/1"))
        self.assertIsNone(g.run_of(""))
        self.assertIsNone(g.run_of(None))
