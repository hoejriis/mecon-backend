#!/usr/bin/env python3
"""Decide and cut the next release tag from a green ``main``.

A release here is an annotated tag ``vX.Y.Z``; ``release.yml`` builds and
publishes on the tag. There are no version manifests: the build stamps the
tagged commit in.

``plan`` prints the decision as JSON and changes nothing. ``tag`` makes the
same decision and, when it is ``tag``, creates the annotated tag and pushes it.

The decision, in order:

1. The commit's newest ``gate`` commit status must be ``success``.
2. There must be commits since the last tag (first-parent).
3. The last tag must be at least ``--min-age`` seconds old (default 2 hours),
   unless ``--manual``: a person running ``scripts/release.sh`` is not throttled.
4. The version is the last tag with the third number raised by one, unless a
   commit since the last tag carries a ``Release-As: X.Y.Z`` trailer with the
   last tag's X.Y and a higher third number: then the highest such version is
   taken as is. Any other Release-As is ignored and named in the reason.

The push uses the release deploy key when ``RELEASE_TAG_KEY_FILE`` names a
non-empty file (with ``RELEASE_TAG_SSH_URL`` and ``RELEASE_TAG_KNOWN_HOSTS_FILE``):
a push made with a workflow's own token starts no workflow on this forge, so
``release.yml`` would never run. Without the variables, the tag is pushed to
``origin`` with the caller's own git credentials. In a workflow with no key
configured, ``tag`` skips with a notice instead of pushing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field

TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
RELEASE_AS_RE = re.compile(r"^Release-As:\s*v?(\d+)\.(\d+)\.(\d+)\s*$", re.MULTILINE)
GATE_CONTEXT = "gate"
DEFAULT_MIN_AGE = 2 * 3600

Version = tuple[int, int, int]


def parse_tag(name: str) -> Version | None:
    m = TAG_RE.match(name)
    return (int(m[1]), int(m[2]), int(m[3])) if m else None


def fmt(v: Version) -> str:
    return f"v{v[0]}.{v[1]}.{v[2]}"


def latest_tag(names: Iterable[str]) -> Version | None:
    versions = [v for v in (parse_tag(n) for n in names) if v is not None]
    return max(versions) if versions else None


def release_as_all(bodies: Iterable[str]) -> list[Version]:
    return [
        (int(m[1]), int(m[2]), int(m[3]))
        for body in bodies
        for m in RELEASE_AS_RE.finditer(body)
    ]


def allowed(v: Version, last: Version) -> bool:
    """Versions advance only the third number: same X.Y, higher Z."""
    return v[:2] == last[:2] and v[2] > last[2]


def release_as(bodies: Iterable[str], last: Version) -> Version | None:
    """The highest allowed Release-As version, or None."""
    ok = [v for v in release_as_all(bodies) if allowed(v, last)]
    return max(ok) if ok else None


def next_version(last: Version, bodies: Iterable[str]) -> Version:
    chosen = release_as(bodies, last)
    return chosen if chosen is not None else (last[0], last[1], last[2] + 1)


def newest_state(statuses: Iterable[dict], context: str = GATE_CONTEXT) -> str | None:
    """State of the newest status row for ``context``.

    The forge keeps every row it was sent, in no guaranteed order, so the
    newest is the highest id, never the first or last row.
    """
    rows = [s for s in statuses if s.get("context") == context]
    if not rows:
        return None
    newest = max(rows, key=lambda s: int(s.get("id", 0)))
    return newest.get("status") or newest.get("state")


@dataclass
class Repo:
    """What the decision reads. Tests pass fakes; ``live_repo`` reads git and the forge."""

    tags: list[str]
    tag_time: Callable[[str], int]
    commits_since: Callable[[str, str], list[tuple[str, str]]]  # (subject, body)
    statuses: Callable[[str], list[dict]]


@dataclass
class Plan:
    action: str  # "tag" or "skip"
    reason: str
    sha: str
    version: str | None = None
    last: str | None = None
    notes: list[str] = field(default_factory=list)


def plan(
    repo: Repo, sha: str, now: int, min_age: int = DEFAULT_MIN_AGE, manual: bool = False
) -> Plan:
    state = newest_state(repo.statuses(sha))
    if state != "success":
        return Plan(
            "skip", f"gate at {sha[:8]} is {state or 'missing'}, not success", sha
        )
    last = latest_tag(repo.tags)
    if last is None:
        return Plan("skip", "no vX.Y.Z tag to count from", sha)
    last_name = fmt(last)
    commits = repo.commits_since(last_name, sha)
    if not commits:
        return Plan(
            "skip", f"nothing unreleased since {last_name}", sha, last=last_name
        )
    age = now - repo.tag_time(last_name)
    if not manual and age < min_age:
        return Plan(
            "skip",
            f"{last_name} is {age // 60} min old, under the {min_age // 60} min throttle",
            sha,
            last=last_name,
        )
    bodies = [body for _, body in commits]
    version = next_version(last, bodies)
    reason = f"{len(commits)} commit(s) since {last_name}"
    ignored = sorted({fmt(v) for v in release_as_all(bodies) if not allowed(v, last)})
    if ignored:
        # A trailer outside the rule is ignored, not obeyed and not blocking:
        # it stays in the range until the next tag, so a skip would stop every release.
        reason += f"; Release-As {', '.join(ignored)} ignored (only the third number may advance)"
    return Plan(
        "tag",
        reason,
        sha,
        version=fmt(version),
        last=last_name,
        notes=[subject for subject, _ in commits],
    )


def tag_message(p: Plan) -> str:
    lines = [p.version or "", "", f"Changes since {p.last}:", ""]
    lines += [f"- {s}" for s in p.notes]
    return "\n".join(lines) + "\n"


# --- live readers -----------------------------------------------------------


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], check=True, capture_output=True, text=True
    ).stdout


def forge_statuses(api: str, repo: str, sha: str, token: str | None) -> list[dict]:
    rows: list[dict] = []
    page = 1
    while True:
        req = urllib.request.Request(
            f"{api}/repos/{repo}/commits/{sha}/statuses?limit=50&page={page}"
        )
        if token:
            req.add_header("Authorization", f"token {token}")
        with urllib.request.urlopen(req, timeout=30) as r:
            batch = json.load(r)
        rows += batch
        if len(batch) < 50:
            return rows
        page += 1


def live_repo(api: str, repo: str, token: str | None) -> Repo:
    def commits_since(tag: str, sha: str) -> list[tuple[str, str]]:
        out = git("log", "--first-parent", "--format=%s%x1f%b%x1e", f"{tag}..{sha}")
        pairs = []
        for rec in out.split("\x1e"):
            rec = rec.strip("\n")
            if rec:
                subject, _, body = rec.partition("\x1f")
                pairs.append((subject, body))
        return pairs

    return Repo(
        tags=git("tag", "--list", "v*").split(),
        tag_time=lambda t: int(
            git(
                "for-each-ref", f"refs/tags/{t}", "--format=%(creatordate:unix)"
            ).strip()
        ),
        commits_since=commits_since,
        statuses=lambda sha: forge_statuses(api, repo, sha, token),
    )


def push_tag(name: str) -> None:
    key = os.environ.get("RELEASE_TAG_KEY_FILE", "")
    if key:
        url = os.environ["RELEASE_TAG_SSH_URL"]
        known = os.environ["RELEASE_TAG_KNOWN_HOSTS_FILE"]
        ssh = f"ssh -i {key} -o IdentitiesOnly=yes -o UserKnownHostsFile={known} -o StrictHostKeyChecking=yes"
        subprocess.run(
            ["git", "-c", f"core.sshCommand={ssh}", "push", url, f"refs/tags/{name}"],
            check=True,
        )
    else:
        subprocess.run(["git", "push", "origin", f"refs/tags/{name}"], check=True)


def has_key() -> bool:
    key = os.environ.get("RELEASE_TAG_KEY_FILE", "")
    return bool(key) and os.path.isfile(key) and os.path.getsize(key) > 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("command", choices=["plan", "tag"])
    ap.add_argument(
        "--sha", default=None, help="commit to release (default: origin/main)"
    )
    ap.add_argument(
        "--manual", action="store_true", help="a person is releasing: no throttle"
    )
    ap.add_argument("--min-age", type=int, default=DEFAULT_MIN_AGE)
    ap.add_argument(
        "--api", default=os.environ.get("FORGE_API", "https://git.deimos.dk/api/v1")
    )
    ap.add_argument(
        "--repo", default=os.environ.get("FORGE_REPO", "hoejriis/mecon-backend")
    )
    args = ap.parse_args(argv)

    sha = args.sha or git("rev-parse", "origin/main").strip()
    token = os.environ.get("FORGE_TOKEN") or None
    p = plan(
        live_repo(args.api, args.repo, token),
        sha,
        int(time.time()),
        args.min_age,
        args.manual,
    )
    print(json.dumps(p.__dict__, indent=2))
    if args.command == "plan" or p.action != "tag":
        return 0
    in_workflow = os.environ.get("GITHUB_ACTIONS") == "true"
    if in_workflow and not has_key():
        print(
            "::notice::no release deploy key configured (secret RELEASE_TAG_KEY); tag not created"
        )
        return 0
    assert p.version
    if has_key() and not os.environ.get("RELEASE_TAG_SSH_URL"):
        print(
            "::error::RELEASE_TAG_KEY is set but RELEASE_TAG_SSH_URL is not; tag not created"
        )
        return 1
    subprocess.run(
        ["git", "tag", "-a", p.version, sha, "-F", "-"],
        input=tag_message(p),
        text=True,
        check=True,
    )
    push_tag(p.version)
    print(f"pushed {p.version} at {sha[:8]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
