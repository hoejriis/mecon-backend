#!/usr/bin/env python3
"""Has main moved since this workflow's last finished scheduled run? (the night lane, Issue #384)

usage: schedule_moved.py <workflow file, e.g. core.yml>      lines for $GITHUB_OUTPUT

A scheduled run on the commit that the workflow's newest finished scheduled run already tested (status success or
failure) only repeats that verdict, so it prints `moved=false` and `run=false`, `full=false` and `mutation=false`: every
job that needs the workflow's `scope` job then skips, and the run ends within minutes. A cancelled or skipped run tested
nothing and does not count, and neither does a failed one in which a job the mutants wait for was red (the tests, or
core's shared control run `mutation-map`): no mutant was judged for it (Issue #627). A failed run in which only mutant
shards were red does count. Any other case prints only `moved=true`, and the scope outputs stay empty, which every job
reads as "run everything", as before: an event other than a schedule, no finished scheduled run in the pages read, a
different commit, a failed run whose jobs cannot be read, and every error. It needs the job's read-only token in GH_TOKEN, which the calling step
sets, and GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_SHA and GITHUB_EVENT_NAME.
"""
from __future__ import annotations

import contextlib
import json
import os
import re
import sys
import urllib.request

import ci_nightly_report

PAGE = 50
MAX_PAGES = 6
REPO = "-"  # get() adds the real repository to a path; the job reader wants a name
FINISHED = ("success", "failure")
TASK_PAGES = 600  # of 50 tasks: several days of this repository's jobs, read in well under a minute
# A job that runs mutants, by the name its matrix gives it: "mutation (3)", "mutation-2", "reader-mutation-shard (1/8)".
SHARD = re.compile(r"mutation(-shard)?( \(.+\)|-\d+)$")
UNMOVED = ("moved=false", "run=false", "full=false", "mutation=false")


def api_get(path: str) -> dict:
    req = urllib.request.Request(f"{os.environ['GITHUB_SERVER_URL']}/api/v1/repos/{os.environ['GITHUB_REPOSITORY']}{path}",
                                 headers={"Authorization": f"token {os.environ['GH_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def judged(workflow: str, run: dict, get) -> bool:
    """Whether a failed run judged mutants: no job but the shards and the report was red. An unreadable list is an error."""
    with contextlib.redirect_stdout(sys.stderr):  # stdout is the step's output file
        jobs = ci_nightly_report.jobs_of_run(lambda _method, path: get(path.removeprefix(f"/repos/{REPO}")), REPO, workflow,
                                             run["index_in_repo"], since=run["created"], pages=TASK_PAGES)
    if not jobs:
        raise RuntimeError(f"no jobs found of run {run['index_in_repo']}")
    return not any(status in ci_nightly_report.RED_STATUSES and not SHARD.search(name) and name != ci_nightly_report.SELF
                   for name, status in jobs)


def last_scheduled_sha(workflow: str, sha: str, get=None) -> str | None:
    """The commit of the workflow's newest finished scheduled run, newest first over at most MAX_PAGES pages. Only a
    failed run on `sha` itself has its jobs read: on any other commit the answer is the same either way."""
    get = get or api_get
    for page in range(1, MAX_PAGES + 1):
        runs = get(f"/actions/runs?workflow_id={workflow}&limit={PAGE}&page={page}").get("workflow_runs") or []
        for r in runs:
            # The forge stores a scheduled run with event "push"; trigger_event says it was the schedule.
            if r.get("workflow_id") == workflow and r.get("trigger_event") == "schedule" and r.get("status") in FINISHED \
                    and (r["status"] == "success" or r.get("commit_sha") != sha or judged(workflow, r, get)):
                return r.get("commit_sha")
        if len(runs) < PAGE:
            break
    return None


def moved(workflow: str, event: str, sha: str, get=None) -> bool:
    if event != "schedule":
        return True
    last = last_scheduled_sha(workflow, sha, get)
    return not (last and last == sha)


def output_lines(is_moved: bool) -> list[str]:
    return ["moved=true"] if is_moved else list(UNMOVED)


def main(argv=None, environ=None, get=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    environ = os.environ if environ is None else environ
    workflow = argv[0]
    event, sha = environ.get("GITHUB_EVENT_NAME", ""), environ.get("GITHUB_SHA", "")
    try:
        m = moved(workflow, event, sha, get)
    except Exception as exc:  # noqa: BLE001 -- an error runs in full, as before
        print(f"schedule_moved: {exc!r}; running in full", file=sys.stderr)
        m = True
    if not m:
        print(f"main has not moved since the last finished scheduled {workflow} run on {sha}: every job skips",
              file=sys.stderr)
    print("\n".join(output_lines(m)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
