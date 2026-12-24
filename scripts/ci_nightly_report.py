#!/usr/bin/env python3
"""A red scheduled or manual full mutation set files an Issue, and blocks nothing (Issue #210).

Each mutation workflow's last job runs this on `schedule` and `workflow_dispatch` events:

    ci_nightly_report.py --workflow core --workflow-file core.yml --event schedule --run-number 1690
        --run-url URL --outcomes DIR --api .../api/v1 --repo owner/repo [--self mutation-report]
        [--outcomes-state success|failure]

It reads the run's jobs from the forge (the actions tasks list, filtered to this workflow file and run number) and
the outcome files the shards recorded with `mutation_outcome.py` (downloaded into DIR). A job is red when its own
status is failure or cancelled, or when its outcome file says a mutant survived, was inconclusive or the control
run failed: on the schedule the shards are advisory (`continue-on-error`) and the single-job components turn a
failure into a warning, so the job status alone does not show a red set. A cancelled job with no outcome hit its
time limit: that is load, not a mutant (the forge shows a timed-out job as cancelled). A failed download of the
outcomes (`--outcomes-state failure`, the download step's outcome) is itself a red row when a job that records
outcomes ran: with the shards advisory, an empty outcomes directory would otherwise read as green. A run whose mutant
jobs all skipped uploaded nothing, so its download fails too, and that is not red.

With nothing red it prints so and exits 0. Otherwise it files one Issue titled "Mutation set red: <workflow>",
labelled with the repo's `P2` and `bug` labels (resolved by name; a repo without them gets the Issue unlabelled), or
comments on the open one with that title, naming the run, each red job and whether it failed on a mutant
(survivor or inconclusive) or on load (a control or baseline that timed out). It exits 0 after posting; only a
forge API failure is a non-zero exit. Merges never wait for this: `gate` does not read these runs.

Standard library only.
"""
import argparse
import datetime as dt
import json
import os
import sys
import urllib.parse
import urllib.request

RED_STATUSES = {"failure", "cancelled"}
RED_KINDS = {"survivors", "inconclusive", "control", "load", "failed"}
SELF = "mutation-report"


def title_for(workflow):
    return f"Mutation set red: {workflow}"


# ---------------------------------------------------------------- inputs

def read_outcomes(root):
    """job name -> outcome dict, from every *.json under root (download-artifact nests a folder per artifact)."""
    out = {}
    if not root or not os.path.isdir(root):
        return out
    for dirpath, _dirs, files in os.walk(root):
        for fn in sorted(files):
            if not fn.endswith(".json"):
                continue
            try:
                with open(os.path.join(dirpath, fn), encoding="utf-8") as f:
                    d = json.load(f)
            except (OSError, ValueError):
                continue
            if isinstance(d, dict) and d.get("job") and d.get("kind"):
                out[d["job"]] = d
    return out


WINDOW_HOURS = 12


def run_created(api, repo, run_number, pages=20, per=50):
    """When the run was created (its tasks were all picked up after that), from the runs list, newest first; None
    when the run is not on the first pages or the list cannot be read."""
    for page in range(1, pages + 1):
        try:
            d = api("GET", f"/repos/{repo}/actions/runs?page={page}&limit={per}")
        except Exception as e:  # noqa: BLE001 - the caller falls back to a wall-clock window
            print(f"runs list unreadable: {e}")
            return None
        rows = (d or {}).get("workflow_runs") or []
        for r in rows:
            if r.get("index_in_repo") == run_number and r.get("created"):
                return r["created"]
        if len(rows) < per or any((r.get("index_in_repo") or 0) < run_number for r in rows):
            return None
    return None


def jobs_of_run(api, repo, workflow_file, run_number, since=None, pages=80, per=50):
    """[(job name, status)] of one run, from the tasks list: every task a runner picked up, newest first, paged,
    interleaved with every other run's tasks. A job that was re-run appears once per attempt; only the newest
    counts. The scan stops at a short page, or at a page whose tasks were all picked up before `since`: the run's
    own creation time (no job of a run is picked up before it; a queue can hold a run's first shards many hours
    before its last ones finish), or, when the runs list does not give it, 12 hours before the wall clock. Returns
    None when the list cannot be read."""
    if since is None:
        since = run_created(api, repo, run_number) \
            or (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=WINDOW_HOURS)).isoformat()
    since = since.replace("Z", "+00:00")
    newest = {}
    for page in range(1, pages + 1):
        try:
            d = api("GET", f"/repos/{repo}/actions/tasks?page={page}&limit={per}")
        except Exception as e:  # noqa: BLE001 - the report must still say what the outcomes show
            print(f"tasks list unreadable: {e}")
            return None
        rows = (d or {}).get("workflow_runs") or []
        for r in rows:
            if r.get("run_number") == run_number and r.get("workflow_id") == workflow_file:
                newest.setdefault(r.get("name") or "?", r.get("status") or "?")
        if len(rows) < per:
            break
        if all((r.get("created_at") or "9").replace("Z", "+00:00") < since for r in rows):
            break
    return sorted(newest.items())


# ---------------------------------------------------------------- decision

def red_rows(jobs, outcomes, self_name=SELF):
    """[(job, status, cause)] for every red job. jobs: [(name, status)] or None when unreadable."""
    rows, seen = [], set()
    for name, status in jobs or []:
        if name == self_name:
            continue
        seen.add(name)
        o = outcomes.get(name)
        kind = (o or {}).get("kind")
        if kind in RED_KINDS:
            rows.append((name, status, cause_of(o)))
        elif status in RED_STATUSES:
            if status == "cancelled":
                rows.append((name, status, "load: the job hit its time limit before it finished (shown as cancelled)"))
            else:
                rows.append((name, status, "failed before or outside the mutation step: no outcome was recorded, see the job log"))
    for name, o in sorted(outcomes.items()):
        if name in seen or name == self_name or o.get("kind") not in RED_KINDS:
            continue
        rows.append((name, "not listed", cause_of(o)))
    return rows


def cause_of(o):
    kind, detail = o.get("kind"), o.get("detail") or ""
    if kind == "survivors":
        return "mutant: " + (detail or "a mutant survived")
    if kind == "inconclusive":
        return "mutant: " + (detail or "a mutant's run ended without a named failing test")
    if kind == "load":
        return "load: " + (detail or "the control or baseline run timed out")
    if kind == "control":
        return "control: " + (detail or "the control or baseline run failed, so no mutant was judged")
    return "failed: " + (detail or f"exit {o.get('rc')}")


def compose(workflow, event, run_url, run_number, rows, jobs_readable=True):
    what = "nightly (guarded mutants)" if event == "schedule" else "manual full set"
    lines = [f"The {what} run of `{workflow}` ended red: [run {run_number}]({run_url}).", "",
             "| job | status | cause |", "|---|---|---|"]
    for name, status, cause in rows:
        lines.append(f"| `{name}` | {status} | {cause.replace('|', '/')} |")
    lines += ["", "Causes: *mutant* means a survivor or an inconclusive mutant (the code or its tests); *load* means the "
              "control or baseline run, or the whole job, ran out of time on the runner; *control* means the unmutated "
              "run failed. These runs are advisory and hold no merge."]
    if not jobs_readable:
        lines.append("The run's job list could not be read from the forge; the table comes from the recorded outcomes only.")
    return "\n".join(lines)


# ---------------------------------------------------------------- forge

def make_api(base, token):
    def api(method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(base.rstrip("/") + path, data=data, method=method, headers={
            "Authorization": f"token {token}", "Accept": "application/json", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
        return json.loads(raw) if raw else None
    return api


LABELS = ("P2", "bug")  # a red set is a defect that holds the programme's mutation evidence


def label_ids(api, repo, names=LABELS):
    """The repo's ids for these label names, in order, leaving out a name the repo does not have. A labels API
    failure gives [] (the Issue is still filed, unlabelled): labels never stop the report."""
    try:
        have = api("GET", f"/repos/{repo}/labels?limit=100") or []
    except Exception:  # noqa: BLE001 - see above
        return []
    by_name = {lab.get("name"): lab.get("id") for lab in have if isinstance(lab, dict)}
    return [by_name[n] for n in names if by_name.get(n) is not None]


def file_or_comment(api, repo, title, body):
    """Comment on the open Issue with exactly this title, else file one with the repo's LABELS. Returns
    ('commented'|'filed', number)."""
    q = urllib.parse.quote(title)
    found = api("GET", f"/repos/{repo}/issues?state=open&type=issues&q={q}&limit=50") or []
    same = [i for i in found if i.get("title") == title]
    if same:
        n = min(i["number"] for i in same)
        api("POST", f"/repos/{repo}/issues/{n}/comments", {"body": body})
        return "commented", n
    made = api("POST", f"/repos/{repo}/issues", {"title": title, "body": body, "labels": label_ids(api, repo)})
    return "filed", made["number"]


UNREADABLE_OUTCOMES = ("mutation outcomes", "unreadable",
                       "load: the outcome artifact could not be downloaded, so a survivor could hide behind an advisory "
                       "job status; the table is the job list alone")


def any_ran(jobs, self_name=SELF):
    """Whether a job other than the report ran to an end (success, failure or cancelled, not skipped). An unreadable
    job list counts as ran: with neither source readable the report says so rather than stay silent."""
    if jobs is None:
        return True
    return any(status in ("success", "failure", "cancelled") for name, status in jobs if name != self_name)


def report(api, repo, workflow, workflow_file, event, run_number, run_url, outcomes_dir, self_name=SELF,
           outcomes_state="success"):
    outcomes = read_outcomes(outcomes_dir)
    jobs = jobs_of_run(api, repo, workflow_file, run_number)
    rows = red_rows(jobs, outcomes, self_name)
    if outcomes_state not in ("success", "skipped", "") and any_ran(jobs, self_name):
        # the download step failed (its outcome is passed in) although a job ran that records outcomes: with the
        # shards advisory, an empty outcomes directory would read as green, so the failure is itself a red row and
        # the Issue is filed. A run whose mutant jobs all skipped uploads nothing, so its download fails too: no row.
        rows.append(UNREADABLE_OUTCOMES)
    print(f"{len(jobs) if jobs is not None else 'unreadable'} jobs listed, {len(outcomes)} outcomes recorded, {len(rows)} red")
    if not rows:
        print("green: nothing to file")
        return None
    body = compose(workflow, event, run_url, run_number, rows, jobs is not None)
    verb, n = file_or_comment(api, repo, title_for(workflow), body)
    print(f"{verb} Issue {n}")
    return verb, n


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    for k in ("--workflow", "--workflow-file", "--event", "--run-url", "--api", "--repo"):
        p.add_argument(k, required=True)
    p.add_argument("--run-number", required=True, type=int)
    p.add_argument("--outcomes", default="")
    p.add_argument("--self", default=SELF, dest="self_name")
    p.add_argument("--outcomes-state", default="success",
                   help="the download step's outcome (success, failure, skipped; empty when not passed): a failure is "
                        "reported as a red row when a job that records outcomes ran")
    a = p.parse_args(argv)
    api = make_api(a.api, os.environ["GH_TOKEN"])
    report(api, a.repo, a.workflow, a.workflow_file, a.event, a.run_number, a.run_url, a.outcomes, a.self_name,
           a.outcomes_state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
