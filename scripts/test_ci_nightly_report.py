import json
import os
import re
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import ci_nightly_report as nr  # noqa: E402

WF = os.path.join(os.path.dirname(__file__), "..", ".github", "workflows")


class FakeForge:
    """Tasks list (newest first, paged) and Issues with comments."""
    LABELS = ({"id": 15, "name": "P2"}, {"id": 23, "name": "bug"}, {"id": 16, "name": "P3"})

    def __init__(self, tasks=(), issues=(), labels=LABELS, runs=()):
        self.tasks = list(tasks)
        self.runs = list(runs)  # [{"index_in_repo", "created"}], newest first; empty: the run is not listed
        self.issues = [dict(i) for i in issues]
        self.labels = None if labels is None else list(labels)
        self.comments, self.calls = [], []

    def __call__(self, method, path, body=None):
        self.calls.append((method, path))
        if path.startswith("/repos/o/r/actions/runs"):
            page = int(re.search(r"page=(\d+)", path).group(1))
            per = int(re.search(r"limit=(\d+)", path).group(1))
            return {"workflow_runs": self.runs[(page - 1) * per: page * per]}
        if path.startswith("/repos/o/r/actions/tasks"):
            page = int(re.search(r"page=(\d+)", path).group(1))
            per = int(re.search(r"limit=(\d+)", path).group(1))
            return {"workflow_runs": self.tasks[(page - 1) * per: page * per], "total_count": len(self.tasks)}
        if method == "GET" and path.startswith("/repos/o/r/issues?"):
            return [i for i in self.issues if i["state"] == "open"]
        if method == "GET" and path.startswith("/repos/o/r/labels"):
            if self.labels is None:
                raise OSError("labels unreadable")
            return self.labels
        if method == "POST" and path.endswith("/comments"):
            n = int(path.split("/issues/")[1].split("/")[0])
            self.comments.append((n, body["body"]))
            return {}
        if method == "POST" and path.endswith("/issues"):
            n = max([i["number"] for i in self.issues] + [0]) + 1
            self.issues.append({"number": n, "title": body["title"], "body": body["body"], "state": "open",
                                "labels": body.get("labels")})
            return {"number": n}
        raise AssertionError(path)


NOW = "2026-12-23T03:00:00Z"
OLD = "2026-12-22T09:00:00Z"


def task(run_number, wf, name, status, created=NOW):
    return {"run_number": run_number, "workflow_id": wf, "name": name, "status": status, "created_at": created}


def outcome_dir(d, *outcomes):
    for o in outcomes:
        sub = os.path.join(d, "mutation-outcomes")
        os.makedirs(sub, exist_ok=True)
        with open(os.path.join(sub, nr_safe(o["job"]) + ".json"), "w", encoding="utf-8") as f:
            json.dump(o, f)
    return d


def nr_safe(s):
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", s)


class Rows(unittest.TestCase):
    def test_green_run_has_no_rows(self):
        jobs = [("test", "success"), ("mutation (1)", "success"), ("mutation-report", "running")]
        self.assertEqual(nr.red_rows(jobs, {"test": {"job": "test", "kind": "ok"}}), [])

    def test_failed_shard_with_survivors_is_a_mutant_cause(self):
        jobs = [("mutation (3/10)", "failure")]
        o = {"mutation (3/10)": {"job": "mutation (3/10)", "kind": "survivors", "detail": "1 survived: m_a"}}
        rows = nr.red_rows(jobs, o)
        self.assertEqual(rows, [("mutation (3/10)", "failure", "mutant: 1 survived: m_a")])

    def test_advisory_success_with_survivors_is_still_red(self):
        # On the schedule the shards are continue-on-error and the single-job components warn instead of failing.
        jobs = [("test", "success")]
        o = {"test": {"job": "test", "kind": "survivors", "detail": "2 survived: a, b"}}
        self.assertEqual(len(nr.red_rows(jobs, o)), 1)

    def test_cancelled_without_outcome_is_load(self):
        rows = nr.red_rows([("mutation (Device management 4/10)", "cancelled")], {})
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0][2].startswith("load:"), rows)

    def test_failure_without_outcome_points_at_the_log(self):
        rows = nr.red_rows([("mutation (2)", "failure")], {})
        self.assertIn("no outcome was recorded", rows[0][2])

    def test_control_and_load_outcomes(self):
        o = {"a": {"job": "a", "kind": "control", "detail": "x"}, "b": {"job": "b", "kind": "load", "detail": "y"}}
        rows = nr.red_rows([("a", "failure"), ("b", "failure")], o)
        self.assertEqual([r[2][:8] for r in rows], ["control:", "load: y"])

    def test_self_is_never_red_and_unlisted_outcomes_are_reported(self):
        o = {"mutation-report": {"job": "mutation-report", "kind": "failed"},
             "ghost": {"job": "ghost", "kind": "inconclusive", "detail": "1 inconclusive: g"}}
        rows = nr.red_rows([("mutation-report", "running")], o)
        self.assertEqual(rows, [("ghost", "not listed", "mutant: 1 inconclusive: g")])

    def test_unreadable_job_list_falls_back_to_outcomes(self):
        o = {"test": {"job": "test", "kind": "survivors", "detail": "1 survived: s"}}
        self.assertEqual(len(nr.red_rows(None, o)), 1)
        body = nr.compose("core", "schedule", "U", 7, nr.red_rows(None, o), jobs_readable=False)
        self.assertIn("could not be read", body)


class Jobs(unittest.TestCase):
    def test_filters_by_run_number_and_workflow_file_and_pages(self):
        tasks = [task(10, "core.yml", "mutation-report", "running"), task(10, "ci.yml", "reader", "success")]
        tasks += [task(10, "core.yml", f"mutation ({i})", "success") for i in range(1, 60)]
        tasks += [task(9, "core.yml", "test", "failure")]
        f = FakeForge(tasks)
        jobs = nr.jobs_of_run(f, "o/r", "core.yml", 10, since=OLD)
        self.assertEqual(len(jobs), 60)
        self.assertNotIn(("test", "failure"), jobs)
        self.assertNotIn(("reader", "success"), jobs)
        self.assertEqual(len([c for c in f.calls if "tasks" in c[1]]), 2)  # the second page is short

    def test_an_older_runs_tasks_between_this_runs_tasks_do_not_stop_the_scan(self):
        # The list is ordered by pickup, so a long older run can fill whole pages between this run's early and late jobs.
        tasks = [task(10, "core.yml", "mutation (1)", "success")]
        tasks += [task(9, "contracts.yml", f"m{i}", "success") for i in range(120)]
        tasks += [task(10, "core.yml", "test", "cancelled")]
        f = FakeForge(tasks)
        jobs = nr.jobs_of_run(f, "o/r", "core.yml", 10, since=OLD)
        self.assertEqual(jobs, [("mutation (1)", "success"), ("test", "cancelled")])

    def test_stops_at_a_page_picked_up_before_the_window(self):
        tasks = [task(10, "core.yml", "test", "success")] + [task(3, "core.yml", f"m{i}", "success", OLD) for i in range(120)]
        f = FakeForge(tasks)
        # a fixed window edge between OLD and NOW: the default (12 hours before the wall clock) would make the test's
        # outcome depend on the day it runs
        self.assertEqual(nr.jobs_of_run(f, "o/r", "core.yml", 10, since="2026-12-22T20:00:00Z"), [("test", "success")])
        self.assertEqual(len(f.calls), 2)

    def test_the_window_is_the_runs_own_creation_time_when_the_runs_list_has_it(self):
        # the run's first shard was picked up 20 hours before the report: the wall-clock window would drop it
        early = "2026-12-22T06:00:00Z"
        tasks = [task(10, "core.yml", "mutation (2)", "success")] + [task(9, "core.yml", f"m{i}", "success", OLD) for i in range(60)]
        tasks += [task(10, "core.yml", "mutation (1)", "cancelled", early)] + [task(8, "core.yml", f"n{i}", "success", "2026-12-21T00:00:00Z") for i in range(60)]
        runs = [{"index_in_repo": 11, "created": NOW}, {"index_in_repo": 10, "created": "2026-12-22T05:30:00Z"}]
        f = FakeForge(tasks, runs=runs)
        self.assertEqual(nr.jobs_of_run(f, "o/r", "core.yml", 10), [("mutation (1)", "cancelled"), ("mutation (2)", "success")])
        self.assertEqual(len([c for c in f.calls if "/actions/tasks" in c[1]]), 3)  # pages 1-3; page 3 is all older
        self.assertEqual(nr.run_created(FakeForge(runs=[{"index_in_repo": 12, "created": NOW}]), "o/r", 10), None)  # run gone
        self.assertEqual(nr.run_created(FakeForge(runs=[{"index_in_repo": 9, "created": NOW}]), "o/r", 10), None)  # past it

    def test_a_requeued_job_counts_once_by_its_newest_task(self):
        # newest first: the re-run (success) precedes the first attempt (failure)
        tasks = [task(10, "core.yml", "mutation (4)", "success"), task(10, "core.yml", "mutation (4)", "failure")]
        self.assertEqual(nr.jobs_of_run(FakeForge(tasks), "o/r", "core.yml", 10, since=OLD), [("mutation (4)", "success")])
        self.assertEqual(nr.red_rows([("mutation (4)", "success")], {}), [])

    def test_unreadable_list_is_none(self):
        def boom(method, path, body=None):
            raise OSError("502")
        self.assertIsNone(nr.jobs_of_run(boom, "o/r", "core.yml", 1))


class Filing(unittest.TestCase):
    def _report(self, forge, d, event="schedule"):
        return nr.report(forge, "o/r", "core", "core.yml", event, 10, "https://forge/run/10", d)

    def test_red_run_files_then_a_second_red_run_comments(self):
        with tempfile.TemporaryDirectory() as d:
            outcome_dir(d, {"job": "mutation (2)", "kind": "survivors", "detail": "1 survived: m_q"})
            f = FakeForge([task(10, "core.yml", "mutation (2)", "failure"), task(10, "core.yml", "mutation-report", "running")])
            self.assertEqual(self._report(f, d), ("filed", 1))
            self.assertEqual(f.issues[0]["title"], "Mutation set red: core")
            self.assertIn("| `mutation (2)` | failure | mutant: 1 survived: m_q |", f.issues[0]["body"])
            self.assertIn("run 10", f.issues[0]["body"])
            self.assertEqual(f.issues[0]["labels"], [15, 23])  # P2 and bug, by the repo's ids, not P3
            f.tasks = [task(11, "core.yml", "mutation (2)", "failure")]
            r = nr.report(f, "o/r", "core", "core.yml", "schedule", 11, "https://forge/run/11", d)
            self.assertEqual(r, ("commented", 1))
            self.assertEqual(len(f.issues), 1)
            self.assertEqual(f.comments[0][0], 1)
            self.assertEqual([c for c in f.calls if "/labels" in c[1]].__len__(), 1)  # the comment path reads none

    def test_a_repo_without_the_labels_or_with_an_unreadable_list_still_gets_the_issue(self):
        with tempfile.TemporaryDirectory() as d:
            outcome_dir(d, {"job": "test", "kind": "survivors", "detail": "1 survived: z"})
            only_bug = FakeForge([task(10, "core.yml", "test", "failure")], labels=({"id": 7, "name": "bug"},))
            self.assertEqual(self._report(only_bug, d), ("filed", 1))
            self.assertEqual(only_bug.issues[0]["labels"], [7])
            unreadable = FakeForge([task(10, "core.yml", "test", "failure")], labels=None)
            self.assertEqual(self._report(unreadable, d), ("filed", 1))
            self.assertEqual(unreadable.issues[0]["labels"], [])

    def test_green_run_posts_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            outcome_dir(d, {"job": "mutation (2)", "kind": "ok", "detail": ""})
            f = FakeForge([task(10, "core.yml", "mutation (2)", "success")])
            self.assertIsNone(self._report(f, d))
            self.assertEqual([c for c in f.calls if c[0] == "POST"], [])

    def test_a_closed_issue_or_another_title_does_not_take_the_comment(self):
        with tempfile.TemporaryDirectory() as d:
            outcome_dir(d, {"job": "test", "kind": "control", "detail": "x"})
            f = FakeForge([task(10, "core.yml", "test", "failure")],
                          [{"number": 4, "title": "Mutation set red: core", "state": "closed"},
                           {"number": 5, "title": "Mutation set red: contracts", "state": "open"}])
            self.assertEqual(self._report(f, d), ("filed", 6))

    def test_a_failed_outcome_download_is_a_red_row_and_files(self):
        with tempfile.TemporaryDirectory() as d:  # no outcome files at all, every job green: would read as green
            f = FakeForge([task(10, "core.yml", "mutation (1)", "success"), task(10, "core.yml", "mutation-report", "running")])
            self.assertIsNone(nr.report(f, "o/r", "core", "core.yml", "schedule", 10, "U", d, outcomes_state="success"))
            self.assertIsNone(nr.report(f, "o/r", "core", "core.yml", "schedule", 10, "U", d, outcomes_state=""))  # not passed
            self.assertEqual(nr.report(f, "o/r", "core", "core.yml", "schedule", 10, "U", d, outcomes_state="failure"), ("filed", 1))
            self.assertIn("| `mutation outcomes` | unreadable | load: the outcome artifact could not be downloaded", f.issues[0]["body"])

    def test_a_failed_download_after_a_run_whose_mutant_jobs_all_skipped_is_not_red(self):
        with tempfile.TemporaryDirectory() as d:  # nothing was uploaded, so the download fails: that is not a red set
            f = FakeForge([task(10, "core.yml", "mutation (1)", "skipped"), task(10, "core.yml", "plan", "skipped"),
                           task(10, "core.yml", "mutation-report", "running")])
            self.assertIsNone(nr.report(f, "o/r", "core", "core.yml", "workflow_dispatch", 10, "U", d, outcomes_state="failure"))
            self.assertEqual([c for c in f.calls if c[0] == "POST"], [])
            unreadable = FakeForge([])  # neither the job list nor the outcomes: the report says so
            unreadable.tasks = None
            self.assertEqual(nr.report(unreadable, "o/r", "core", "core.yml", "schedule", 10, "U", d, outcomes_state="failure"),
                             ("filed", 1))
            self.assertIn("unreadable", unreadable.issues[0]["body"])

    def test_manual_run_wording(self):
        body = nr.compose("contracts", "workflow_dispatch", "U", 3, [("mutation (Admin API)", "failure", "mutant: 1 survived: a")])
        self.assertIn("manual full set", body)
        self.assertIn("hold no merge", body)

    def test_main_runs_end_to_end_with_a_fake_api(self):
        with tempfile.TemporaryDirectory() as d:
            outcome_dir(d, {"job": "test", "kind": "survivors", "detail": "1 survived: z"})
            f = FakeForge([task(10, "capture.yml", "test", "success")])
            old = nr.make_api
            nr.make_api = lambda base, tok: f
            os.environ["GH_TOKEN"] = "x"
            try:
                rc = nr.main(["--workflow", "capture", "--workflow-file", "capture.yml", "--event", "schedule",
                              "--run-number", "10", "--run-url", "U", "--outcomes", d, "--api", "a", "--repo", "o/r",
                              "--outcomes-state", "success"])
            finally:
                nr.make_api = old
            self.assertEqual(rc, 0)
            self.assertEqual(len(f.issues), 1)


class Workflows(unittest.TestCase):
    """Every scheduled workflow records its mutant runs' outcomes and ends with the report job."""
    MUTANT_CMDS = (r"python scripts/mutation\.py (?:\$MUTATION_IDS|--save-map)", r"python scripts/mutation-jobs\.py",
                   r"node scripts/mutation\.mjs$", r"node scripts/\$\{\{ matrix\.script \}\}")

    def scheduled(self):
        for fname in sorted(os.listdir(WF)):
            if not fname.endswith(".yml") or fname == "auto-tag.yml":
                continue
            text = open(os.path.join(WF, fname), encoding="utf-8").read()
            # a scheduled workflow with no mutation set (the dependency audit) has no report job
            if re.search(r"^  schedule:", text, re.M) and "mutation" in text:
                yield fname, text

    def test_every_mutant_command_in_a_scheduled_workflow_is_wrapped(self):
        checked = 0
        for fname, text in self.scheduled():
            for ln in text.splitlines():
                s = ln.strip()
                if s.startswith("#") or not any(re.search(c, s) for c in self.MUTANT_CMDS):
                    continue
                if "--count" in s or "--check-patterns" in s:
                    continue
                checked += 1
                # the wrapper is on this line or the one it continues
                self.assertIn("mutation_outcome.py", text[max(0, text.find(ln) - 400): text.find(ln) + len(ln)], (fname, s))
        self.assertGreaterEqual(checked, 8)

    def test_every_scheduled_workflow_has_the_report_job_on_schedule_and_dispatch_only(self):
        n = 0
        for fname, text in self.scheduled():
            n += 1
            self.assertIn("\n  mutation-report:\n", text, fname)
            job = text.split("\n  mutation-report:\n", 1)[1]
            scope = " && needs.%s.outputs.run != 'false'" % {"core.yml": "test", "reader-backend.yml": "test", "ci.yml": "reader", "contracts.yml": "validate"}.get(fname, "scope")  # Issue #401
            self.assertIn("if: ${{ always() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')"
                          + scope + " }}", job, fname)
            self.assertIn("scripts/ci_nightly_report.py", job, fname)
            self.assertIn("name: mutation-outcomes", job, fname)
            self.assertIn("issues: write", job, fname)
            # the outcome upload runs only on those events, on every shard job
            uploads = re.findall(r"name: mutation-outcomes\n", text)
            self.assertGreaterEqual(len(uploads), 2, fname)
        self.assertEqual(n, 8)


if __name__ == "__main__":
    unittest.main()
