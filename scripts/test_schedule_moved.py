"""Tests for scripts/schedule_moved.py (Issue #384): an unmoved nightly skips every job, anything else runs in full."""
import contextlib
import datetime
import io
import re
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schedule_moved as sm  # noqa: E402

SHA = "a" * 40
OTHER = "b" * 40


def run(workflow, trigger, status, sha, wf="core.yml"):
    return {"workflow_id": wf, "trigger_event": trigger, "status": status, "commit_sha": sha, "index_in_repo": 7,
            "created": "2027-01-01T22:05:00Z"}


def task(name, status, run_number=7, wf="core.yml"):
    return {"name": name, "status": status, "run_number": run_number, "workflow_id": wf, "created_at": "2027-01-01T22:10:00Z"}


SHARDS_RED = (task("test", "success"), task("mutation-map", "success"), task("mutation (3)", "failure"))


def forge(*pages, tasks=SHARDS_RED):
    calls = []

    def get(path):
        calls.append(path)
        if path.startswith("/actions/tasks?"):
            return {"workflow_runs": list(tasks) if "page=1&" in path else []}
        page = int(path.split("page=")[1].split("&")[0])
        return {"workflow_runs": pages[page - 1] if page <= len(pages) else []}
    get.calls = calls
    return get


def outputs(argv, env, get):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
        sm.main(argv, env, get)
    return buf.getvalue().split()


SCHEDULE = {"GITHUB_EVENT_NAME": "schedule", "GITHUB_SHA": SHA}


class Token(unittest.TestCase):
    def test_every_calling_step_sets_the_variable_the_request_reads(self):
        """A missing token is an error, and an error runs in full: a wrong name would save nothing and show no red."""
        sent = []

        def urlopen(req, timeout):
            sent.append(req.get_header("Authorization"))
            return io.BytesIO(b'{"workflow_runs": []}')
        env = {"GH_TOKEN": "t", "GITHUB_SERVER_URL": "https://forge.example", "GITHUB_REPOSITORY": "o/r"}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(sm.urllib.request, "urlopen", urlopen):
            sm.api_get("/actions/runs")
        self.assertEqual(sent, ["token t"])
        wf = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".github", "workflows")
        seen = 0
        for name in sorted(os.listdir(wf)):
            with open(os.path.join(wf, name), encoding="utf-8") as f:
                steps = re.split(r"(?m)^(?=      - )", f.read())
            for step in steps:
                if re.search(r"python3 scripts/schedule_moved\.py", step):
                    seen += 1
                    self.assertIn("          GH_TOKEN: ${{ github.token }}\n", step, name)
        self.assertEqual(seen, 8)


class Moved(unittest.TestCase):
    def test_same_commit_as_the_last_finished_nightly_skips_everything(self):
        for status in ("success", "failure"):
            get = forge([run("core.yml", "schedule", status, SHA)])
            self.assertEqual(outputs(["core.yml"], SCHEDULE, get),
                             ["moved=false", "run=false", "full=false", "mutation=false"])

    def test_a_different_commit_runs_in_full(self):
        get = forge([run("core.yml", "schedule", "success", OTHER)])
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get), ["moved=true"])

    def test_cancelled_and_skipped_runs_tested_nothing(self):
        get = forge([run("core.yml", "schedule", "cancelled", SHA), run("core.yml", "schedule", "skipped", SHA),
                     run("core.yml", "schedule", "success", OTHER)])
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get), ["moved=true"])

    def test_only_this_workflows_scheduled_runs_count(self):
        get = forge([run("core.yml", "push", "success", SHA), run("capture.yml", "schedule", "success", SHA, "capture.yml"),
                     run("core.yml", "schedule", "success", OTHER)])
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get), ["moved=true"])

    def test_the_newest_finished_nightly_decides(self):
        get = forge([run("core.yml", "schedule", "success", SHA), run("core.yml", "schedule", "success", OTHER)])
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get)[0], "moved=false")
        get = forge([run("core.yml", "schedule", "success", OTHER), run("core.yml", "schedule", "success", SHA)])
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get), ["moved=true"])

    def test_a_later_page_is_read(self):
        filler = [run("core.yml", "push", "success", OTHER)] * sm.PAGE
        get = forge(filler, [run("core.yml", "schedule", "success", SHA)])
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get)[0], "moved=false")
        self.assertEqual(len(get.calls), 2)

    def test_no_finished_nightly_runs_in_full(self):
        self.assertEqual(outputs(["core.yml"], SCHEDULE, forge([])), ["moved=true"])

    def test_other_events_run_in_full_without_reading_the_api(self):
        get = forge([run("core.yml", "schedule", "success", SHA)])
        for event in ("push", "pull_request", "workflow_dispatch", ""):
            self.assertEqual(outputs(["core.yml"], {"GITHUB_EVENT_NAME": event, "GITHUB_SHA": SHA}, get), ["moved=true"])
        self.assertEqual(get.calls, [])

    def test_an_api_error_runs_in_full(self):
        def broken(path):
            raise OSError("forge down")
        self.assertEqual(outputs(["core.yml"], SCHEDULE, broken), ["moved=true"])


class Judged(unittest.TestCase):
    """A failed nightly in which a job the mutants wait for was red judged no mutant for it, so it runs again (Issue #627)."""

    def ask(self, *tasks, wf="core.yml"):
        return outputs([wf], SCHEDULE, forge([run(wf, "schedule", "failure", SHA, wf)], tasks=tasks))[0]

    def test_a_red_control_run_is_repeated_on_the_same_commit(self):
        for red in ("failure", "cancelled"):  # the forge shows a job stopped at its time limit as cancelled
            self.assertEqual(self.ask(task("test", "success"), task("mutation-map", red), task("jobs-mutation (1)", "success")),
                             "moved=true", red)

    def test_red_tests_are_repeated_too(self):
        self.assertEqual(self.ask(task("test", "failure")), "moved=true")

    def test_a_run_with_only_red_shards_or_a_red_report_counts(self):
        for wf, name in (("core.yml", "mutation (10)"), ("core.yml", "jobs-mutation (2)"), ("contracts.yml", "mutation (Device management 2/10)"),
                         ("ci.yml", "reader-mutation-shard (3/8)"), ("reader-backend.yml", "mutation-2"), ("core.yml", "mutation-report")):
            self.assertEqual(self.ask(task("test", "success", wf=wf), task(name, "failure", wf=wf), wf=wf), "moved=false", name)

    def test_every_sharded_mutant_job_has_a_name_the_script_knows(self):
        names = []
        for name in sorted(os.listdir(Workflows.WF)):
            with open(os.path.join(Workflows.WF, name), encoding="utf-8") as f:
                text = f.read()
            for job, body in re.findall(r"(?ms)^  ([\w-]*mutation[\w-]*):\n(.*?)(?=^  \S|\Z)", text):
                if "\n      matrix:" in body:
                    shown = re.search(r"(?m)^    name: (.+?)(?:  #.*)?$", body)
                    names.append(re.sub(r"\$\{\{.*?\}\}", "1", shown[1]) if shown else f"{job} (1)")
        self.assertGreaterEqual(len(names), 6, names)
        self.assertEqual([n for n in names if not sm.SHARD.search(n)], [])

    def test_another_runs_red_job_says_nothing(self):
        self.assertEqual(self.ask(task("mutation-map", "failure", run_number=8), task("test", "success")), "moved=false")

    def test_jobs_that_cannot_be_read_run_in_full_and_leave_the_output_clean(self):
        self.assertEqual(self.ask(), "moved=true")  # none found
        good = forge([run("core.yml", "schedule", "failure", SHA)])

        def get(path):
            if "tasks" in path:
                raise OSError("forge down")
            return good(path)
        self.assertEqual(outputs(["core.yml"], SCHEDULE, get), ["moved=true"])

    def test_jobs_are_read_only_for_a_failed_run_on_this_commit(self):
        for r in (run("core.yml", "schedule", "success", SHA), run("core.yml", "schedule", "failure", OTHER)):
            get = forge([r])
            outputs(["core.yml"], SCHEDULE, get)
            self.assertEqual([c for c in get.calls if "tasks" in c], [])


class Workflows(unittest.TestCase):
    """Every component workflow with a schedule asks about its own file, from a scope job that runs on the schedule
    (in the one-job components a step of the test job, which runs on every event: Issue #401)."""
    ONE_JOB = {"core.yml": "test", "reader-backend.yml": "test", "ci.yml": "reader", "contracts.yml": "validate"}
    WF = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".github", "workflows")

    def test_each_scheduled_component_workflow_checks_its_own_runs(self):
        seen = []
        for name in sorted(os.listdir(self.WF)):
            with open(os.path.join(self.WF, name), encoding="utf-8") as f:
                text = f.read()
            job = self.ONE_JOB.get(name, "scope")
            if "\n  schedule:\n" not in text or f"\n  {job}:\n" not in text:
                continue
            seen.append(name)
            scope = text.split(f"\n  {job}:\n", 1)[1].split("\n\n  ", 1)[0]
            if name in self.ONE_JOB:
                self.assertNotRegex(scope, r"(?m)^    if:")
                self.assertIn('elif [ "$EVENT" = schedule ]; then\n', scope)
                self.assertIn("\n      run: ${{ steps.scope.outputs.run }}\n", scope)
            else:
                self.assertIn("|| github.event_name == 'schedule'\n", scope, name)
            self.assertEqual(re.findall(r"schedule_moved\.py (\S+)", scope), [name], name)
        self.assertEqual(len(seen), 8, seen)


class Nights(unittest.TestCase):
    """Core and the other sets take turns (Issue #384): together they need more hours than one night has."""
    EVEN = {"capture.yml", "ci.yml", "connector.yml", "contracts.yml", "coverage.yml", "processing.yml", "reader-backend.yml"}

    def crons(self):
        out = {}
        for name in sorted(os.listdir(Workflows.WF)):
            with open(os.path.join(Workflows.WF, name), encoding="utf-8") as f:
                text = f.read()
            if "\n  schedule:\n" in text and "schedule_moved.py" in text:
                out[name], = re.findall(r"(?m)^    - cron: '([^']+)'", text)
        return out

    @staticmethod
    def days(field):
        """The days of the month of `a-b/step`, the one form these workflows use."""
        a, b, step = map(int, re.fullmatch(r"(\d+)-(\d+)/(\d+)", field).groups())
        return set(range(a, b + 1, step))

    def test_every_night_starts_core_or_all_the_others_and_never_both(self):
        crons = self.crons()
        self.assertEqual(set(crons), self.EVEN | {"core.yml"})
        day = datetime.date(2027, 1, 1)
        while day.year < 2029:  # a leap year and every month length
            starts = {name for name, c in crons.items() if day.day in self.days(c.split()[2])}
            self.assertIn(starts, (self.EVEN, {"core.yml"}), day)
            day += datetime.timedelta(1)

    def test_every_set_starts_before_midnight_so_its_date_is_its_nights(self):
        for name, c in self.crons().items():
            minute, hour, _, month, weekday = c.split()
            self.assertEqual((month, weekday), ("*", "*"), name)  # a weekday beside a day of the month means "or" in cron
            self.assertIn(int(hour), (22, 23), name)
            self.assertTrue(0 <= int(minute) < 60, name)


if __name__ == "__main__":
    unittest.main()
