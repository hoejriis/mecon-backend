#!/usr/bin/env python3
"""The commit a push's changed-line selection diffs against (the merge train, Issue #396).

usage: ci_push_base.py <github.event.before>      prints the base SHA, or nothing (then every mutant runs)

- A push to `refs/heads/train/*` is a merge-train candidate: `main` at the time the batch was built, plus the batch's
  pull requests squashed on top. It is a new branch, so the push's `before` is all zeros. Its base is the `main` commit
  it was built on: the LAST `Train-Base: <sha>` line of the candidate's head commit message (the train appends it, so a
  squashed PR message quoting one of its own does not win), taken only if that commit is on `origin/main` and an
  ancestor of HEAD; else the merge base of HEAD and `origin/main` (fetched, deepened up to DEEPEN commits).
- Any other push: `before` as given, unless it is empty or all zeros.
Nothing found prints nothing, and the caller runs every mutant, as before. Errors print nothing too. GITHUB_REF names the
ref; the working directory is the checkout.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys

TRAIN_PREFIX = "refs/heads/train/"
SHA = re.compile(r"^[0-9a-f]{40}$")
TRAILER = re.compile(r"^Train-Base:\s*([0-9a-f]{40})\s*$", re.M)
DEEPEN = 500


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True, timeout=120).stdout.strip()


def is_ancestor(a: str, b: str, run=git) -> bool:
    """`git merge-base --is-ancestor a b`: exit 0 yes; exit 1 (no) or 128 (an unknown commit) is no."""
    try:
        run("merge-base", "--is-ancestor", a, b)
    except subprocess.CalledProcessError:
        return False
    return True


def train_base(run=git) -> str:
    """The candidate's base: the head commit's last Train-Base trailer if it is on main and under HEAD, else its merge
    base with origin/main; '' if neither."""
    run("fetch", "--no-tags", f"--deepen={DEEPEN}", "origin", "main")
    found = TRAILER.findall(run("log", "-1", "--format=%B", "HEAD"))
    if found and is_ancestor(found[-1], "FETCH_HEAD", run) and is_ancestor(found[-1], "HEAD", run):
        return found[-1]
    base = run("merge-base", "HEAD", "FETCH_HEAD")
    return base if SHA.match(base) else ""


def push_base(ref: str, before: str, run=git) -> str:
    if ref.startswith(TRAIN_PREFIX):
        return train_base(run)
    if not before or set(before) == {"0"}:
        return ""
    return before


def main(argv=None, environ=None, run=git) -> int:
    argv = sys.argv[1:] if argv is None else argv
    environ = os.environ if environ is None else environ
    before = argv[0] if argv else ""
    try:
        base = push_base(environ.get("GITHUB_REF", ""), before, run)
    except Exception as exc:  # noqa: BLE001 -- no base: every mutant runs, as before
        print(f"ci_push_base: {exc!r}; no base", file=sys.stderr)
        base = ""
    if base:
        print(base)
    return 0


if __name__ == "__main__":
    sys.exit(main())
