"""Selects the mutants a pull request has to run: those with an edit on a line the pull request changed.

The Python counterpart of contracts/scripts/lib/select-changed.mjs, used by the mutation scripts of core, reader-backend,
coverage, capture and processing. With MUTATION_BASE unset (the nightly run, a manual run, a pull request labelled
full-ci, a local run) every mutant is selected, so a full run is the default. With MUTATION_BASE set to a commit, a
mutant is selected when:
  - a file of one of its edits is new or deleted since that commit, or
  - one of its edit patterns (the text it replaces), located in the file as it is now, overlaps a changed line, or
  - one of its patterns is not found (the script then reports it, so it must not be skipped), or
  - anything the script names as `always` changed: the script itself, this file, and the tests, test helpers, fixtures
    and configuration its mutants run against (a path ending in "/" stands for everything under it). A change that only
    weakens a test is what mutation testing exists to catch.
If the diff cannot be read, every mutant is selected. Selecting too much costs time; selecting too little would let a
pull request skip a security test. Sharding is applied by the script after this selection, to the selected list.

No dependencies outside the standard library, so a job that only counts the selection needs no package install.
"""
import os
import pathlib
import re
import subprocess

REPO = pathlib.Path(__file__).resolve().parents[1]


def repo_path(path):
    """A path relative to the repository root, in the form `git diff` prints, from an absolute or `..`-containing path."""
    return pathlib.Path(os.path.normpath(path)).relative_to(REPO).as_posix()


def parse_diff(text):
    """Parses `git diff --unified=0 --no-renames` output into {path: 'all' | [(first, last)]}: the changed lines of the
    new file. A file added or deleted is 'all'. A pure deletion marks the two lines it sat between."""
    changed = {}
    old_path = new_path = None
    status = None
    in_hunk = False  # a removed line "-- x" prints as "--- x": file headers count only before the first hunk
    for line in text.split("\n"):
        if line.startswith("diff --git "):
            old_path = new_path = status = None
            in_hunk = False
        elif line.startswith("@@") and (h := re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", line)):
            in_hunk = True
            path = new_path or old_path
            if path and changed.get(path) != "all":
                start = int(h[1])
                count = 1 if h[2] is None else int(h[2])
                changed[path].append((start, start + 1) if count == 0 else (start, start + count - 1))
        elif in_hunk:
            continue
        elif line.startswith("new file mode"):
            status = "new"
        elif line.startswith("deleted file mode"):
            status = "deleted"
        elif line.startswith("--- "):
            old_path = None if line == "--- /dev/null" else re.sub(r"^a/", "", line[4:])
        elif line.startswith("+++ "):
            new_path = None if line == "+++ /dev/null" else re.sub(r"^b/", "", line[4:])
            path = new_path or old_path
            if path:
                changed[path] = "all" if status else changed.get(path, [])
    return changed


def lines_of(content, pattern):
    """The first and last line (1-based) of `pattern` in `content`, or None when it does not occur."""
    at = content.find(pattern)
    if at < 0:
        return None
    first = content.count("\n", 0, at) + 1
    return first, first + pattern.count("\n")


def _overlaps(ranges, span):
    a, b = span
    return any(a <= d and c <= b for c, d in ranges)


def select_from(mutants, changed, spans_of, content_of, always=()):
    """The pure rule. `spans_of(m)` gives (repository path, pattern) for each edit of mutant m; `content_of(path)` the
    file's text now (None when it is gone). Returns (selected, reason)."""
    for a in always:
        hit = next((p for p in changed if (p.startswith(a) if a.endswith("/") else p == a)), None)
        if hit:
            return list(mutants), f"{hit} changed, so every mutant runs"

    def wanted(m):
        for path, pattern in spans_of(m):
            ranges = changed.get(path)
            if ranges is None:
                continue
            if ranges == "all":
                return True
            content = content_of(path)
            span = None if content is None else lines_of(content, pattern)
            if span is None or _overlaps(ranges, span):
                return True
        return False

    return [m for m in mutants if wanted(m)], "changed code"


def select(mutants, spans_of, always=(), env=None, log=print):
    """The script's entry point: the mutants to run, and one printed line saying what was selected."""
    env = os.environ if env is None else env
    base = (env.get("MUTATION_BASE") or "").strip()
    if not base:
        return list(mutants)
    r = subprocess.run(["git", "diff", "--unified=0", "--no-renames", "--no-color", base, "HEAD"],
                       cwd=REPO, capture_output=True, text=True)
    if r.returncode != 0:
        first = (r.stderr.strip().splitlines() or [""])[0]
        log(f"mutation selection: cannot diff against {base} ({first}); every mutant runs")
        return list(mutants)

    def content_of(path):
        try:
            return (REPO / path).read_text("utf-8")
        except OSError:
            return None

    selected, reason = select_from(mutants, parse_diff(r.stdout), spans_of, content_of, always)
    log(f"mutation selection: {len(selected)} of {len(mutants)} mutants, {reason} since {base[:12]}")
    return selected


MIN_PER_SHARD = 25


def shard_of(selected, spec):
    """Part i of n (spec "i/n", 1-based) of the selected list: index modulo n, or MIN_PER_SHARD at a time for a small one;
    (None, message) when spec is invalid."""
    m = re.fullmatch(r"(\d+)/(\d+)", spec or "1/1")
    if not m or not 1 <= int(m[1]) <= int(m[2]):
        return None, "MUTATION_SHARD must be i/n with 1 <= i <= n"
    i, n = int(m[1]), int(m[2])
    if len(selected) <= MIN_PER_SHARD * n:
        # A small selection fills the first shards MIN_PER_SHARD at a time, so a few mutants start one control run, not
        # one per shard; the other shards find nothing and end at once.
        return selected[(i - 1) * MIN_PER_SHARD:i * MIN_PER_SHARD], None
    return [x for k, x in enumerate(selected) if k % n == i - 1], None


def report_count(n):
    """For `--count`: prints the number and, in a workflow, writes `count=<n>` to $GITHUB_OUTPUT."""
    print(n)
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"count={n}\n")
