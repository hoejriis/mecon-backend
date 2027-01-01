#!/usr/bin/env python3
"""Decide whether a push to main needs the full heavy CI set, or only the gate subset (Issue #125).

Rule: main does not re-test what the pull request tested. Merges here are squash merges, so the head commit's title
ends in "(#N)" and its one parent is the main tip the pull request was merged onto. The push run may skip the heavy
jobs (mutation, end-to-end, image builds, app tests, measurements) only when every one of these holds:

  1. the event is a push to refs/heads/main, and HEAD is the pushed commit;
  2. HEAD has exactly one parent and its title ends in "(#N)";
  3. the forge says pull request N is merged, its merge commit (if the forge reports one) is HEAD, and its recorded
     merge base (if the forge reports one) is HEAD's parent, so main did not move under the pull request after the
     base it was last tested against;
  4. the tree of the pull request's head commit is identical to HEAD's tree: what main now holds is exactly the
     content the pull request's last CI run saw;
  5. the commit statuses of that head commit for this workflow ("<workflow> / ...") are all success (or skipped);
     when none can be attributed to the workflow, the head commit's combined state must be success.

A merge made by the merge train (a `Train-Candidate: <sha>` line in its message, the last one counting, Issue #594) is judged by its
candidate instead, which ran the full set on main plus the batch: the candidate's `gate` is success, and HEAD's tree is
the candidate's (the batch's last member), or main already holds, after HEAD, a commit of the same batch whose tree is
the candidate's, with every commit between them from that batch.

Anything else, any missing field and any error means full=true: today's behaviour. Standard library only.
Writes full=true|false to $GITHUB_OUTPUT (and prints the reason); always exits 0.
"""
import json
import os
import re
import subprocess
import sys
import urllib.request

TITLE_PR = re.compile(r"\(#(\d+)\)\s*$")
TRAIN_CANDIDATE = re.compile(r"^Train-Candidate:\s*([0-9a-f]{40})\s*$", re.M)
SHA = re.compile(r"^[0-9a-f]{40}$")
OK_STATES = {"success", "skipped"}
PAGE = 50
MAX_PAGES = 40


class Doubt(Exception):
    """Something is missing or unexpected: run everything."""


def decide(*, event, ref, repo, sha, workflow, git, api):
    """Return (full, reason). `git(*args)` returns stdout text, `api(path)` returns parsed JSON; both raise on failure."""
    try:
        return _decide(event, ref, repo, sha, workflow, git, api)
    except Doubt as e:
        return True, str(e)
    except Exception as e:  # any API or git failure is doubt
        return True, f"cannot decide ({type(e).__name__}: {e})"


def _decide(event, ref, repo, sha, workflow, git, api):
    if event != "push" or ref != "refs/heads/main":
        return True, f"{event} on {ref}: not a push to main"
    head = git("rev-parse", "HEAD").strip()
    if not sha or head != sha:
        raise Doubt(f"checked-out HEAD {head} is not the pushed commit {sha}")
    parents = git("rev-list", "--parents", "-n", "1", "HEAD").split()
    if len(parents) != 2:
        raise Doubt("HEAD is not a single-parent (squash) commit")
    parent = parents[1]
    candidate = _candidate_of(git, "HEAD")
    if candidate:
        return _decide_train(head, candidate, repo, git, api)
    m = TITLE_PR.search(git("log", "-1", "--format=%s", "HEAD").strip())
    if not m:
        raise Doubt("no pull request number in the commit title")
    n = m.group(1)

    pr = api(f"/repos/{repo}/pulls/{n}")
    if pr.get("merged") is not True:
        raise Doubt(f"pull request #{n} is not reported merged")
    mcs = pr.get("merge_commit_sha")
    if mcs and mcs != head:
        raise Doubt(f"pull request #{n} merge commit {mcs} is not HEAD")
    mb = pr.get("merge_base")
    if mb and mb != parent:
        raise Doubt(f"pull request #{n} merge base {mb} is not HEAD's parent {parent}: main moved under it")
    pr_head = (pr.get("head") or {}).get("sha") or ""
    if not SHA.match(pr_head):
        raise Doubt(f"pull request #{n} reports no head sha")

    _have_commit(git, pr_head, n)
    if git("rev-parse", "HEAD^{tree}").strip() != git("rev-parse", f"{pr_head}^{{tree}}").strip():
        raise Doubt(f"HEAD's tree differs from pull request #{n}'s tested head {pr_head}")

    states = _latest_states(api, repo, pr_head)
    mine = {c: s for c, s in states.items() if c.startswith(f"{workflow} / ")}
    if mine:
        bad = sorted(f"{c}={s}" for c, s in mine.items() if s not in OK_STATES)
        if bad:
            raise Doubt(f"pull request #{n} head has statuses not success: {', '.join(bad)}")
        return False, (f"pull request #{n} head {pr_head[:12]} has the same tree as HEAD on base {parent[:12]}, "
                       f"{len(mine)} {workflow} statuses all success: gate subset only")
    combined = api(f"/repos/{repo}/commits/{pr_head}/status").get("state")
    if combined != "success":
        raise Doubt(f"no statuses attributable to {workflow!r}; combined state of {pr_head[:12]} is {combined!r}")
    return False, (f"pull request #{n} head {pr_head[:12]} has the same tree as HEAD on base {parent[:12]}, "
                   "combined state success: gate subset only")


def _candidate_of(git, rev):
    """The last `Train-Candidate` trailer of `rev`'s message, or None."""
    found = TRAIN_CANDIDATE.findall(git("log", "-1", "--format=%B", rev))
    return found[-1] if found else None


def _decide_train(head, candidate, repo, git, api):
    gate = _latest_states(api, repo, candidate).get("gate")
    if gate != "success":
        raise Doubt(f"train candidate {candidate[:12]} gate is {gate!r}, not success")
    # The tree comes from git: the forge commit API reports the commit's own sha as its tree sha.
    # The candidate's train branch is gone by now, but the forge still serves the commit by sha.
    try:
        git("cat-file", "-e", f"{candidate}^{{commit}}")
    except Exception:
        try:
            git("fetch", "--no-tags", "--depth=1", "origin", candidate)
            git("cat-file", "-e", f"{candidate}^{{commit}}")
        except Exception:
            raise Doubt(f"train candidate {candidate[:12]} cannot be fetched") from None
    tree = git("rev-parse", f"{candidate}^{{tree}}").strip()
    if not SHA.match(tree):
        raise Doubt(f"train candidate {candidate[:12]} has no readable tree")
    if git("rev-parse", "HEAD^{tree}").strip() == tree:
        return False, f"train candidate {candidate[:12]} (gate success) has HEAD's tree: gate subset only"
    # An earlier member of the batch: the batch's last member, whose tree is the candidate's, must already be on main.
    git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main")
    later = git("rev-list", "--reverse", "--ancestry-path", "HEAD..refs/remotes/origin/main").split()
    for rev in later:
        if _candidate_of(git, rev) != candidate:
            raise Doubt(f"{rev[:12]} on main after HEAD is not from train candidate {candidate[:12]}")
        if git("rev-parse", f"{rev}^{{tree}}").strip() == tree:
            return False, (f"train candidate {candidate[:12]} (gate success) has the tree of {rev[:12]}, the batch's "
                           "last member after HEAD: gate subset only")
    raise Doubt(f"no commit of train candidate {candidate[:12]} with its tree is on main after HEAD yet")


def _have_commit(git, sha, n):
    try:
        git("cat-file", "-e", f"{sha}^{{commit}}")
        return
    except Exception:
        pass
    for spec in (sha, f"refs/pull/{n}/head"):
        try:
            git("fetch", "--no-tags", "--depth=1", "origin", spec)
            git("cat-file", "-e", f"{sha}^{{commit}}")
            return
        except Exception:
            continue
    raise Doubt(f"cannot fetch the pull request head {sha}")


def _latest_states(api, repo, sha):
    """Latest state per context (highest id wins; without ids the first listed does)."""
    latest = {}
    for page in range(1, MAX_PAGES + 1):
        rows = api(f"/repos/{repo}/commits/{sha}/statuses?page={page}&limit={PAGE}&per_page={PAGE}")
        if not isinstance(rows, list):
            raise Doubt("statuses answer is not a list")
        for r in rows:
            ctx, st = r.get("context"), r.get("status") or r.get("state")
            if not ctx or not st:
                continue
            rid = r.get("id") or 0
            if ctx not in latest or rid > latest[ctx][0]:
                latest[ctx] = (rid, st)
        if len(rows) < PAGE:
            return {c: s for c, (_, s) in latest.items()}
    raise Doubt("too many statuses to read")


def _git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True, timeout=120).stdout


def _make_api(base, token):
    def api(path):
        req = urllib.request.Request(base.rstrip("/") + path, headers={"Authorization": f"token {token}", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    return api


def main(argv):
    workflow = argv[argv.index("--workflow") + 1] if "--workflow" in argv else ""
    env = os.environ
    try:
        full, reason = decide(
            event=env.get("GITHUB_EVENT_NAME", ""), ref=env.get("GITHUB_REF", ""), repo=env.get("GITHUB_REPOSITORY", ""),
            sha=env.get("GITHUB_SHA", ""), workflow=workflow, git=_git,
            api=_make_api(env.get("GITHUB_API_URL", ""), env.get("GH_TOKEN", "")))
    except Exception as e:
        full, reason = True, f"cannot decide ({type(e).__name__}: {e})"
    print(f"full={'true' if full else 'false'}: {reason}")
    out = env.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a") as f:
            f.write(f"full={'true' if full else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
