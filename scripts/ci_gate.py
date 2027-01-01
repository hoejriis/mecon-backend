#!/usr/bin/env python3
"""The one required check `gate` (Issue #209): which components a change touched, and did each really get tested.

Event driven, no polling. The check that is required is the commit status `gate` that this script posts through the
API (not the native `gate / gate (pull_request)` job status).

Subcommands (standard library only):
  components   print the changed components, from `git diff` and each workflow's own `paths:` filter
  scope        a component workflow's first job: does the pull request's own diff touch this workflow's `paths:`;
               writes `run=true|false` to $GITHUB_OUTPUT, and `run=true` whenever it cannot tell. With --pr it also
               writes `mutation=true|false` (whether the pull request carries the `mutation` or `full-ci` label and a
               review approves its head) and `mutation_marker=on|off|early`, which the verdict carries
  inherit      a label event's scope job: write `inherited_tests=N` when this head's test verdict is green, so the test
               job does not run the same tests again; writes nothing when in doubt, and the tests run
  unlabel      the gate job after a push: take the `mutation` label off unless a review approves the new head
  plan         the gate job: post `gate/plan` (the changed components) and a first `gate` status, then exit
  verdict      a test job's last step: post `verdict/<component>` (state, `tests=N`), then re-evaluate the gate
  evaluate     a gating job's last step: re-evaluate the gate, counting this job as finished with --state
               (on a manual run both post nothing: see `manual_run`)

Every evaluation reads all statuses of the commit, applies the pure function `decide`, and posts `gate` as success,
failure or pending (pending also while a changed component's jobs have not reported: that blocks the merge). The last
finisher therefore sets the final state; after posting, an evaluation reads again and corrects a stale post.
"""
import argparse
import glob as _glob
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

# component -> (workflow name as the forge shows it in status contexts, workflow file, verdict job, extra gating jobs).
# The verdict job must post `verdict/<component>` with tests>0. Extra jobs (the mutation aggregates, or the mutation jobs
# of reader-backend and connector, each ending with an `evaluate` step) gate by their own status: red, pending or not yet reported
# holds the gate. Advisory jobs are not listed: images, connector VM jobs, nightly and manual sets, release.
COMPONENTS = {
    "reader": ("CI", "ci.yml", "reader", ["reader-mutation"]),
    "reader-backend": ("reader-backend", "reader-backend.yml", "test", ["mutation-1", "mutation-2"]),
    "core": ("core", "core.yml", "test", ["mutation-all"]),
    "connector": ("connector", "connector.yml", "test", ["mutation-1", "mutation-2", "mutation-3", "mutation-4"]),
    "contracts": ("contracts", "contracts.yml", "validate", ["mutation-all"]),
    "capture": ("capture", "capture.yml", "test", []),
    "coverage": ("coverage", "coverage.yml", "test", []),
    "processing": ("processing", "processing.yml", "test", []),
    # The shared CI scaffolding (Makefile, ruff, mutation selection and guarded lists, release helpers; Issue #342).
    "scaffolding": ("scaffolding", "scaffolding.yml", "test", []),
}
BAD = {"failure", "error", "warning"}
CANCELLED = "Has been cancelled"  # how the forge describes a cancelled job's status, whose state it posts as `failure`
# A pull request's mutation jobs run only while it carries one of these labels (Issue #338); `full-ci` also selects
# every mutant, which the workflows read themselves.
MUTATION_LABELS = ("mutation", "full-ci")
NO_MUTATION_REASON = "mutation not run (no `mutation` label)"
# The label counts only after a review approved the current head (Issue #400), so an early label gains nothing.
EARLY_LABEL_REASON = "label before approval (add the `mutation` label again once a review approves this head)"
NOT_RUN = {"off": NO_MUTATION_REASON, "early": EARLY_LABEL_REASON}


class PlanError(Exception):
    """The plan cannot be trusted (unreadable or empty path filter): the gate is red."""


# ---------------------------------------------------------------- plan

def parse_paths(text):
    """The `pull_request:` path list of a workflow file, read the way the forge reads it (a flow list on one line)."""
    m = re.search(r"^  pull_request:\s*\n\s+paths:\s*\[(.*?)\]\s*$", text, re.M)
    if not m:
        return []
    return [p.strip().strip("'\"") for p in m.group(1).split(",") if p.strip()]


def load_paths(workflows_dir):
    out = {}
    for name, (_wf, fname, _job, _also) in COMPONENTS.items():
        try:
            with open(os.path.join(workflows_dir, fname), encoding="utf-8") as f:
                paths = parse_paths(f.read())
        except OSError as e:
            raise PlanError(f"{name}: cannot read {fname}: {e}")
        if not paths:
            raise PlanError(f"{name}: {fname} has no readable pull_request paths filter")
        out[name] = paths
    return out


def glob_re(pattern):
    """GitHub path glob: `**` crosses directories, `*` and `?` do not."""
    i, out = 0, ""
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
        elif pattern.startswith("**", i):
            out += ".*"
            i += 2
        elif c == "*":
            out += "[^/]*"
            i += 1
        elif c == "?":
            out += "[^/]"
            i += 1
        else:
            out += re.escape(c)
            i += 1
    return re.compile(out + r"\Z")


def compile_paths(pats):
    """[(negated, regex)] in the list's order. A leading `!` excludes (the forge reads `paths:` with the runner's
    workflowpattern package: act/workflowpattern, `Skip`)."""
    return [(p.startswith("!"), glob_re(p[1:] if p.startswith("!") else p)) for p in pats]


def path_matches(path, compiled):
    """Whether a filter list selects the path: patterns are applied in order, the last one that matches decides, and a
    `!` pattern excludes. A path no pattern matches is not selected."""
    selected = False
    for negated, rx in compiled:
        if rx.match(path):
            selected = not negated
    return selected


def components_for(files, paths):
    """Components whose path filter selects at least one file (a docs-only change selects none where the filter ends
    with `!` patterns for documentation)."""
    hit = set()
    for name, pats in paths.items():
        compiled = compile_paths(pats)
        if any(path_matches(f, compiled) for f in files):
            hit.add(name)
    return hit


def verify_plan(files, plan, paths):
    """A plan that omits a component a file belongs to is wrong (planted or stale): red."""
    expected = components_for(files, paths)
    missing = sorted(expected - set(plan))
    if missing:
        raise PlanError(f"plan omits changed components: {', '.join(missing)}")
    unknown = sorted(set(plan) - set(COMPONENTS))
    if unknown:
        raise PlanError(f"plan names unknown components: {', '.join(unknown)}")


# ---------------------------------------------------------------- decision

class Statuses(dict):
    """context -> (state, description), the newest row per context; `ids` holds that row's status id per context, so
    two contexts can be ordered in time (a plain dict orders nothing: every id reads as 0). `rows` holds every row read,
    oldest first, as (id, context, state, description, target_url), so the runs of one workflow can be told apart."""
    def __init__(self, *args, ids=None, rows=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.ids = dict(ids or {})
        self.rows = list(rows or [])


def newer(statuses, ctx_a, ctx_b):
    """Whether ctx_a's newest row was posted after ctx_b's."""
    ids = getattr(statuses, "ids", {})
    return ids.get(ctx_a, 0) > ids.get(ctx_b, 0)


def cancelled_as_pending(statuses):
    """The statuses with each cancelled job read as pending: a cancelled run is no verdict (Issue #404), so the gate waits
    for the next run instead of turning red. The forge shows a job stopped at its time limit the same way; that waits too."""
    return Statuses({c: ("pending", d) if s in BAD and d == CANCELLED else (s, d) for c, (s, d) in statuses.items()},
                    ids=getattr(statuses, "ids", {}), rows=getattr(statuses, "rows", []))


RUN_OF_URL = re.compile(r"/actions/runs/(\d+)(?:/|$)")


def run_of(url):
    """The run number in a job status's `target_url` (`/<owner>/<repo>/actions/runs/<n>/jobs/<i>`); None without one."""
    m = RUN_OF_URL.search(url or "")
    return int(m.group(1)) if m else None


def newer_run_open(statuses, workflow, job, vctx):
    """The number of a run of `workflow` on this head that is newer than the run that posted `vctx` and has not ended;
    None when there is none, or when the rows cannot tell (Issue #454).

    A verdict row carries no run number, so its run is the one of the newest row of the verdict job's own status posted
    before it: the job that posts a verdict has started by then. A run has not ended while the newest row of any of its
    jobs is pending (waiting, blocked or running). Each doubt answers None, which keeps today's red."""
    rows = getattr(statuses, "rows", [])
    vid = getattr(statuses, "ids", {}).get(vctx)
    if not rows or not vid:
        return None
    own = f"{workflow} / {job}"
    before = [r for r in rows if r[0] < vid and (r[1] == own or r[1].startswith(own + " (")) and run_of(r[4])]
    if not before:
        return None
    vrun = run_of(max(before)[4])
    newest = {}
    for r in rows:
        n = run_of(r[4])
        if n is not None and n > vrun and r[1].startswith(f"{workflow} / ") and r[0] > newest.get((n, r[1]), (0,))[0]:
            newest[(n, r[1])] = r
    open_runs = sorted({n for (n, _c), r in newest.items() if r[2] == "pending"})
    return open_runs[0] if open_runs else None


def find_native_ctx(statuses, workflow, job):
    """(context, state) of a job's own status. Contexts read `<workflow> / <job> (<event>)`. (None, None) when it has
    not reported."""
    prefix = f"{workflow} / {job}"
    for ctx, (state, _d) in statuses.items():
        if ctx == prefix or ctx.startswith(prefix + " ("):
            return ctx, state
    return None, None


def find_native(statuses, workflow, job):
    return find_native_ctx(statuses, workflow, job)[1]


def tests_of(description):
    m = re.search(r"\btests=(\d+)\b", description or "")
    return int(m.group(1)) if m else None


def mutation_of(description):
    """`on`, `off`, `early` or `na` from a verdict's `mutation=` marker; None when the verdict carries none."""
    m = re.search(r"\bmutation=(on|off|early|na)\b", description or "")
    return m.group(1) if m else None


def awaited_of(description, default):
    """The gating jobs that follow a verdict's own job: the ones it names (`await=a,b`, or `await=none`), else the
    component's fixed list. A run that knows which mutation jobs it starts names exactly those (Issue #401)."""
    m = re.search(r"\bawait=([\w,-]+)", description or "")
    return list(default) if not m else [] if m.group(1) == "none" else m.group(1).split(",")


def mutation_wanted(labels):
    """Whether a pull request's mutation jobs run: it carries the `mutation` or the `full-ci` label. None (labels
    unknown) counts as wanted: when in doubt the jobs run."""
    return True if labels is None else any(l in MUTATION_LABELS for l in labels)


def read_labels(api, repo, pr, payload=None):
    """The pull request's label names from the API (current, so a re-run after a label change sees it); the event
    payload's list when the API fails; None when neither is available."""
    try:
        rows = api("GET", f"/repos/{repo}/issues/{pr}/labels")
        if isinstance(rows, list):
            return [r.get("name", "") for r in rows if isinstance(r, dict)]
    except Exception:
        pass
    return payload


REVIEW_PAGES_MAX = 50


def head_approved(api, repo, pr, head, per=50):
    """Whether a review approves exactly this head: some reviewer's newest approval or change request on it is an
    approval that was not dismissed. None when the reviews cannot be read. One reviewer's approval counts while another
    asks for changes: this only decides whether the mutation jobs may run; the merge has its own check. Pages are read
    until an empty one, since the forge may return fewer rows than asked."""
    latest = {}
    try:
        for page in range(1, REVIEW_PAGES_MAX + 1):
            rows = api("GET", f"/repos/{repo}/pulls/{pr}/reviews?page={page}&limit={per}")
            if not isinstance(rows, list):
                return None
            for r in rows:
                if r.get("commit_id") != head or r.get("dismissed") or r.get("state") not in ("APPROVED", "REQUEST_CHANGES"):
                    continue
                who = (r.get("user") or {}).get("login")
                if who not in latest or r["id"] > latest[who][0]:
                    latest[who] = (r["id"], r["state"])
            if not rows:
                return any(state == "APPROVED" for _id, state in latest.values())
        return None  # no end in sight: not all read
    except Exception:
        return None


def mutation_marker(labels, approved):
    """`on`: the mutation jobs run; `off`: no label; `early`: a label, but no approval of the current head. An unknown
    answer (None) counts as in order: when in doubt the jobs run."""
    if not mutation_wanted(labels):
        return "off"
    return "early" if labels is not None and approved is False else "on"


def inheritable(statuses, component):
    """The test count a label event's run takes over from an earlier run of this workflow on the same head, or None:
    then the tests run. A label changes no code, so a green verdict of the head stands. The statuses are those of one
    commit, so a verdict of another head is never among them. The test job's own newest status must not be red: a job
    cancelled or failed after its verdict is a reason to run again."""
    wf, _f, job, _also = COMPONENTS[component]
    state, desc = statuses.get(f"verdict/{component}", (None, ""))
    if state != "success" or find_native(statuses, wf, job) in BAD:
        return None
    n = tests_of(desc)
    return n if n and n > 0 else None


def decide(changed, statuses):
    """-> (verdict, reasons) with verdict 'pass', 'fail' or 'wait'.

    changed: component names. statuses: context -> (state, description), the newest per context.
    A skipped job reports success natively, so a component passes only on its own `verdict/<name>` status with
    state success and tests > 0; native success without a verdict is a skipped or broken run: fail."""
    statuses = cancelled_as_pending(statuses)
    fails, waits, oks = [], [], []
    for name in sorted(changed):
        if name not in COMPONENTS:
            fails.append(f"{name}: unknown component")
            continue
        wf, _f, job, also = COMPONENTS[name]
        vctx = f"verdict/{name}"
        v = statuses.get(vctx)
        nctx, native = find_native_ctx(statuses, wf, job)
        found = {j: find_native_ctx(statuses, wf, j) for j in awaited_of(v and v[1], also)}
        extras = {j: s for j, (_c, s) in found.items()}
        bad_extra = [j for j, s in extras.items() if s in BAD]
        if bad_extra:
            fails.append(f"{name}: {', '.join(bad_extra)} {extras[bad_extra[0]]}")
            continue
        if native in BAD:
            fails.append(f"{name}: {job} {native}")
            continue
        if native == "pending" and (v is None or newer(statuses, nctx, vctx)):
            # The job is running, or running again, and has posted no verdict since: an older verdict of the same job
            # no longer counts (Issue #226). A job that posted its verdict and is still natively pending while its
            # last steps end is not blocked by that older pending row.
            waits.append(f"{name}: {job} " + ("was cancelled: run it again" if statuses[nctx][1] == CANCELLED else "running"))
            continue
        if v is not None:
            state, desc = v
            if state == "pending":
                waits.append(f"{name}: verdict pending")
                continue
            if state != "success":
                fails.append(f"{name}: verdict {state} ({desc})")
                continue
            n = tests_of(desc)
            if n is None or n <= 0:
                fails.append(f"{name}: verdict reports no tests ({desc!r})")
                continue
            if mutation_of(desc) in NOT_RUN:
                # The mutation jobs were skipped (a skipped job reports success), so green here would be a claim
                # about a set that did not run. Only a run of the labelled, approved pull request on this head clears it.
                # While a newer run of the workflow on this head has not ended, its verdict will replace this one: wait
                # for it (Issue #454). That only turns this red into a wait; every red above stays red.
                queued = newer_run_open(statuses, wf, job, vctx)
                if queued is not None:
                    waits.append(f"{name}: a newer run is queued (run {queued})")
                else:
                    fails.append(f"{name}: {NOT_RUN[mutation_of(desc)]}")
                continue
            # An aggregate needs the test job, so its result is always posted after that run's verdict. An older one is
            # another run's: the push run's aggregate is green because its mutation jobs were skipped, and it stays the
            # newest row while the label's run has posted its verdict and still tries its mutants (Issue #455).
            # Only a verdict that says `on` starts such a wait: the forge posts no job status for a scheduled or manual run,
            # so on main the aggregate of a nightly's new verdict never comes, and the gate would stay pending for good.
            own = mutation_of(v[1]) == "on"
            open_ = [j for j, (c, s) in found.items() if s in (None, "pending") or own and newer(statuses, vctx, c)]
            if open_:
                waits.append(f"{name}: {', '.join(open_)} not finished")
                continue
            oks.append(f"{name}: {n} tests")
        elif native is None:
            waits.append(f"{name}: {job} has not reported")
        else:
            fails.append(f"{name}: {job} reported {native} but posted no verdict (skipped or no tests counted)")
    if fails:
        return "fail", fails
    if waits:
        return "wait", waits
    return "pass", oks or ["no component changed"]


# ---------------------------------------------------------------- plumbing

# Python unittest's summary: "Ran N tests in Xs", a blank line, then "OK" with an optional "(skipped=K, ...)". A run that
# ends FAILED counts nothing.
UNITTEST_SUMMARY = re.compile(r"^Ran (\d+) tests? in [0-9.]+s\n\nOK(?: \(([^)]*)\))?\s*$", re.M)


def count_tests(junit_files=(), logs=()):
    """Tests that ran and did not skip: junit `tests - skipped` summed, else the runner's own summary line in a log
    (vitest, node's test runner, or Python unittest's `Ran N tests` with `OK`)."""
    total = 0
    for p in junit_files:
        root = ET.parse(p).getroot()
        suites = [root] if root.tag == "testsuite" else list(root.iter("testsuite"))
        if root.tag == "testsuites" and root.get("tests") is not None:
            suites = [root]
        for s in suites:
            total += int(s.get("tests", 0)) - int(s.get("skipped", 0))
    for p in logs:
        with open(p, encoding="utf-8", errors="replace") as f:
            text = re.sub(r"\x1b\[[0-9;]*m", "", f.read())
        for rx in (r"^\s*Tests\s+(?:\d+ failed \| )?(\d+) passed", r"^(?:#|ℹ)\s*pass\s+(\d+)\s*$"):
            total += sum(int(x) for x in re.findall(rx, text, re.M))
        for m in UNITTEST_SUMMARY.finditer(text):
            skipped = re.search(r"\bskipped=(\d+)", m.group(2) or "")
            total += int(m.group(1)) - (int(skipped.group(1)) if skipped else 0)
    return total


# Every page is read: the forge lists the newest rows first and `gate/plan` is posted first of all, so a read that stops
# early drops the plan on a commit with many rows (758 on one pull request with several mutation runs), and the gate
# then posts nothing and stays pending for good (Issue #380). The cap only stops a runaway loop; reaching it is red.
STATUS_PAGES_MAX = 400


def latest_statuses(api, repo, sha, pages=STATUS_PAGES_MAX, per=50):
    latest, every = {}, {}
    for page in range(1, pages + 2):
        if page > pages:
            raise PlanError(f"more than {pages * per} statuses on {sha}: not all read")
        rows = api("GET", f"/repos/{repo}/commits/{sha}/statuses?page={page}&limit={per}&per_page={per}")
        if not isinstance(rows, list):
            raise PlanError("statuses answer is not a list")
        for r in rows:
            ctx, st = r.get("context"), r.get("status") or r.get("state")
            if not ctx or not st:
                continue
            rid = r.get("id") or 0
            if ctx not in latest or rid > latest[ctx][0]:
                latest[ctx] = (rid, st, r.get("description") or "")
            every[rid] = (rid, ctx, st, r.get("description") or "", r.get("target_url") or "")
        if len(rows) < per:
            break
    return Statuses({c: (s, d) for c, (_i, s, d) in latest.items()}, ids={c: i for c, (i, _s, _d) in latest.items()},
                    rows=[every[i] for i in sorted(every)])


def make_api(base, token):
    def api(method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(base.rstrip("/") + path, data=data, method=method, headers={
            "Authorization": f"token {token}", "Accept": "application/json", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
        return json.loads(raw) if raw else None
    return api


def changed_files(base, head):
    out = subprocess.run(["git", "diff", "--name-only", f"{base}...{head}"], check=True, capture_output=True,
                         text=True, timeout=120).stdout
    return [l for l in out.splitlines() if l]


def cmd_components(a):
    paths = load_paths(a.workflows)
    files = changed_files(a.base, a.head)
    print(json.dumps({"files": len(files), "components": sorted(components_for(files, paths))}))


def scope_run(files, paths_list):
    """Whether one workflow's `paths:` filter selects at least one of the files (the rule `components_for` applies
    per component, so the scope check and the plan cannot drift)."""
    compiled = compile_paths(paths_list)
    return any(path_matches(f, compiled) for f in files)


def cmd_scope(a):
    """A component workflow's first job on a pull request. The forge matches `paths:` against the range from the
    merge base recorded on the pull request, which after a rebase is stale and includes everything the base branch
    gained meanwhile; this re-checks the pull request's own diff against the same filter. Any failure means run."""
    run, why = True, ""
    try:
        with open(a.workflow_file, encoding="utf-8") as f:
            paths = parse_paths(f.read())
        if not paths:
            raise PlanError(f"{a.workflow_file} has no readable pull_request paths filter")
        if not a.base or a.base == "NOBASE":
            raise PlanError("no base commit to diff against")
        files = changed_files(a.base, a.head)
        match = [f for f in files if path_matches(f, compile_paths(paths))]
        run = bool(match)
        why = f"{len(files)} files changed; {len(match)} match {os.path.basename(a.workflow_file)}"
    except Exception as e:  # cannot tell: the safe default is to run
        run, why = True, f"cannot decide ({e}): running"
    lines = [f"run={'true' if run else 'false'}"]
    if a.pr:
        labels = approved = None
        try:
            payload = json.loads(os.environ.get("PR_LABELS") or "null")
            if not isinstance(payload, list):
                payload = None
            api = make_api(a.api, os.environ["GH_TOKEN"])
            labels = read_labels(api, a.repo, a.pr, payload)
            if mutation_wanted(labels):
                approved = head_approved(api, a.repo, a.pr, a.head)
        except Exception as e:
            print(f"cannot read the labels or reviews ({e})")
        marker = mutation_marker(labels, approved)
        want = marker == "on"
        lines += [f"mutation={'true' if want else 'false'}", f"mutation_marker={marker}"]
        print(f"mutation={'true' if want else 'false'}: labels {'unknown' if labels is None else sorted(labels)}, "
              f"head approved: {approved}" + ("" if want else f"; {NOT_RUN[marker]}"))
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write("".join(l + "\n" for l in lines))
    print(f"run={'true' if run else 'false'}: {why}")
    return 0


def cmd_unlabel(a):
    """After a push to a labelled pull request the approval is stale, so the `mutation` label comes off, with one
    comment. It stays when a review already approves the new head (this job may start late) or the reviews cannot be
    read; the scope job decides from the reviews in any case, so a failure here only leaves a label that counts for
    nothing. `full-ci` is left alone: it chooses which mutants run, and needs the same approval."""
    api = make_api(a.api, os.environ["GH_TOKEN"])
    try:
        ids = [l["id"] for l in api("GET", f"/repos/{a.repo}/issues/{a.pr}/labels") or [] if l.get("name") == "mutation"]
        if not ids:
            print("no `mutation` label")
            return 0
        approved = head_approved(api, a.repo, a.pr, a.head)
        if approved is not False:
            print(f"`mutation` label kept (head approved: {approved})")
            return 0
        api("DELETE", f"/repos/{a.repo}/issues/{a.pr}/labels/{ids[0]}")
        api("POST", f"/repos/{a.repo}/issues/{a.pr}/comments", {"body": (
            f"`mutation` label removed: {a.head[:8]} has no approval yet. Add it again after a review approves this head.")})
        print("`mutation` label removed")
    except Exception as e:
        print(f"cannot take the `mutation` label off ({e})")
    return 0


GATE, PLAN = "gate", "gate/plan"
STATE_OF = {"pass": "success", "fail": "failure", "wait": "pending"}
# A status description is stored cut to this length. The plan travels in one, so a plan longer than the cap would lose
# its last component silently and the gate would pass without that verdict: the plan job refuses it instead (Issue #226).
DESCRIPTION_CAP = 140


def encode_plan(plan):
    text = ",".join(plan) or "none"
    if len(text) > DESCRIPTION_CAP:
        raise PlanError(f"plan of {len(plan)} components is {len(text)} characters, over the {DESCRIPTION_CAP} the status holds")
    return text


def post_status(api, repo, sha, context, state, description):
    api("POST", f"/repos/{repo}/statuses/{sha}", {"state": state, "context": context, "description": description[:DESCRIPTION_CAP]})


def parse_plan(description):
    d = (description or "").strip()
    return [] if d in ("", "none") else [c.strip() for c in d.split(",") if c.strip()]


def override_native(statuses, component, job, state):
    """This job is finishing but its own native status is not posted yet: count it as finished with `state`."""
    wf = COMPONENTS[component][0]
    prefix = f"{wf} / {job}"
    ids = getattr(statuses, "ids", {})
    out = Statuses({c: v for c, v in statuses.items() if not (c == prefix or c.startswith(prefix + " ("))},
                   ids={c: i for c, i in ids.items() if not (c == prefix or c.startswith(prefix + " ("))},
                   rows=getattr(statuses, "rows", []))
    out[f"{prefix} (self)"] = (state, "")
    out.ids[f"{prefix} (self)"] = max(ids.values(), default=0) + 1  # this job's state is the newest fact
    return out


def evaluate_and_post(api, repo, sha, override=None, rounds=3):
    """Evaluate the whole commit and post `gate`. Returns the final (verdict, reasons), or None when no plan exists yet
    (the gate job posts the plan and evaluates itself). After a post it reads again: an evaluation that read before
    another finisher posted would otherwise leave a stale state as the newest row."""
    result = None
    for _ in range(rounds):
        st = latest_statuses(api, repo, sha)
        if PLAN not in st:
            return result
        if override:
            st = override_native(st, *override)
        verdict, why = decide(parse_plan(st[PLAN][1]), st)
        want = STATE_OF[verdict]
        result = (verdict, why)
        if st.get(GATE, (None,))[0] == want:
            return result
        post_status(api, repo, sha, GATE, want, "; ".join(why))
    return result


def _job_state(s):
    """A job's status word as a status state. `pending` is the start-of-job evaluation (Issue #226): a verdict job that
    runs again overrides its own status to pending so an older verdict stops counting until the new run posts. So does
    `cancelled`: it is no verdict (Issue #404)."""
    return {"success": "success", "failure": "failure", "pending": "pending", "cancelled": "pending"}.get(s, "error")


def cmd_inherit(a):
    """Whether this run may take over the head's test verdict (see `inheritable`). Every failure means: run the tests."""
    n = None
    try:
        n = inheritable(latest_statuses(make_api(a.api, os.environ["GH_TOKEN"]), a.repo, a.sha), a.component)
    except Exception as e:
        print(f"cannot read this head's statuses ({e})")
    out = os.environ.get("GITHUB_OUTPUT")
    if n and out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"inherited_tests={n}\n")
    print(f"{a.component}: " + (f"the {n} tests of {a.sha[:8]} are green already: not run again" if n else "the tests run"))
    return 0


def manual_run():
    """Whether this job belongs to a manual run (`workflow_dispatch`), which is advisory and posts neither a verdict nor
    `gate` (Issue #419). Its verdict would say `mutation=na` and, on a pull request's branch, replace the pull request's
    own `off` or `early`: with the earlier run's skipped aggregate still reading as success, the gate would turn green
    although no mutant had been tried."""
    return os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch"


def cmd_verdict(a):
    state = _job_state(a.state)  # a cancelled job posts a pending verdict: an older one of this head stops counting
    inherited = int(a.inherited_tests or 0)
    n = (inherited or count_tests(a.junit, a.log)) if state == "success" else 0
    if state == "success" and n <= 0:
        state = "failure"
    if manual_run():
        print(f"{a.component}: {state} tests={n}; a manual run is advisory: no verdict and no gate status posted")
        return
    api = make_api(a.api, os.environ["GH_TOKEN"])
    text = (f"tests={n} mutation={a.mutation}" + ("" if a.awaits is None else f" await={a.awaits or 'none'}")
            + (" inherited" if inherited and n else ""))
    post_status(api, a.repo, a.sha, f"verdict/{a.component}", state, text)
    print(f"verdict/{a.component}: {state} {text}")
    # This job's own native status is still pending while this step runs: count the job as finished with this state,
    # else a component with no aggregate job would leave the gate pending for good.
    print("gate:", evaluate_and_post(api, a.repo, a.sha, (a.component, COMPONENTS[a.component][2], state)))


def cmd_evaluate(a):
    if manual_run():
        print(f"{a.component}: {a.job} {a.state}; a manual run is advisory: no gate status posted")
        return
    api = make_api(a.api, os.environ["GH_TOKEN"])
    print("gate:", evaluate_and_post(api, a.repo, a.sha, (a.component, a.job, _job_state(a.state))))


SHA40 = re.compile(r"^[0-9a-f]{40}$")


def current_pr_base(api, repo, pr):
    """The tip of the pull request's base branch as the forge has it now (Issue #404). A retarget moves a pull request
    onto another base without a new head, so the head's statuses, the plan among them, stay; the gate runs again on
    the `edited` event, and the plan must diff against the branch the pull request now targets, read here rather than
    trusted from an event payload that may predate the retarget."""
    ref = api("GET", f"/repos/{repo}/pulls/{int(pr)}")["base"]["ref"]
    sha = api("GET", f"/repos/{repo}/branches/{urllib.parse.quote(ref, safe='')}")["commit"]["id"]
    if not SHA40.match(sha or ""):
        raise PlanError(f"base branch {ref!r} has no readable tip")
    return sha


def cmd_plan(a):
    api = make_api(a.api, os.environ["GH_TOKEN"])
    if getattr(a, "pr", None):
        try:
            a.base = current_pr_base(api, a.repo, a.pr)
            print(f"base: {a.base} (the pull request's base branch now)")
        except Exception as e:  # cannot tell the base: every component must be tested
            print(f"cannot read the pull request's base ({e}): treating every component as changed")
            a.base = "NOBASE"
    try:
        paths = load_paths(a.workflows)
        try:
            files = changed_files(a.base, a.head)
        except Exception as e:  # cannot tell what changed: every component must be tested
            print(f"cannot diff ({e}): treating every component as changed")
            files = None
        plan = sorted(COMPONENTS) if files is None else sorted(components_for(files, paths))
        if files is not None:
            verify_plan(files, plan, paths)
            compiled = [compile_paths(ps) for ps in paths.values()]
            loose = [f for f in files if not any(path_matches(f, c) for c in compiled)]
            print(f"{len(files)} files changed; {len(loose)} belong to no component (docs and shared files)")
        encoded = encode_plan(plan)
    except PlanError as e:
        post_status(api, a.repo, a.sha, GATE, "failure", f"plan error: {e}")
        print(f"gate: failure ({e})")
        return 1
    print(f"components to gate: {', '.join(plan) or 'none'}")
    post_status(api, a.repo, a.sha, PLAN, "success", encoded)
    print("gate:", evaluate_and_post(api, a.repo, a.sha))
    return 0


def main(argv=None):
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("components")
    plan = sub.add_parser("plan")
    for s_ in (c, plan):
        s_.add_argument("--base", required=True)
        s_.add_argument("--head", required=True)
        s_.add_argument("--workflows", default=".github/workflows")
    sc = sub.add_parser("scope")
    sc.add_argument("--workflow-file", required=True)
    sc.add_argument("--base", required=True)
    sc.add_argument("--head", required=True)
    for k in ("--pr", "--api", "--repo"):  # given together: also decide `mutation` from the pull request's labels
        sc.add_argument(k)
    un = sub.add_parser("unlabel")
    for k in ("--pr", "--head", "--api", "--repo"):
        un.add_argument(k, required=True)
    ev = sub.add_parser("evaluate")
    v = sub.add_parser("verdict")
    inh = sub.add_parser("inherit")
    inh.add_argument("--component", required=True, choices=sorted(COMPONENTS))
    for s_ in (plan, ev, v, inh):
        for k in ("--api", "--repo", "--sha"):
            s_.add_argument(k, required=True)
    plan.add_argument("--pr")  # a pull request: the plan's base is its base branch's tip now (Issue #404)
    for k in ("--component", "--state"):
        v.add_argument(k, required=True)
        ev.add_argument(k, required=True)
    ev.add_argument("--job", required=True)
    # `off`: a pull request without the label, whose mutation jobs were skipped; `early`: skipped too, labelled before an
    # approval of this head; `on`: it ran them; `na`: not a pull request
    v.add_argument("--mutation", choices=["on", "off", "early", "na"], default="na")
    v.add_argument("--inherited-tests", default="")  # what `inherit` wrote; empty when this run ran the tests itself
    # the jobs of this run the gate still waits for, comma-separated (empty: none); without it the component's fixed list
    v.add_argument("--await", dest="awaits")
    v.add_argument("--junit", action="append", default=[])
    v.add_argument("--log", action="append", default=[])
    a = p.parse_args(argv)
    try:
        return {"components": lambda x: cmd_components(x) or 0, "verdict": lambda x: cmd_verdict(x) or 0,
                "evaluate": lambda x: cmd_evaluate(x) or 0, "scope": cmd_scope, "inherit": cmd_inherit,
                "unlabel": cmd_unlabel, "plan": cmd_plan}[a.cmd](a)
    except PlanError as e:
        print(f"gate: fail ({e})")
        return 1


if __name__ == "__main__":
    sys.exit(main())
