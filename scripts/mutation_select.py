"""Selects the mutants a pull request has to run: those with an edit on a line the pull request changed.

The Python counterpart of contracts/scripts/lib/select-changed.mjs, used by the mutation scripts of core, reader-backend,
coverage, capture and processing. With MUTATION_BASE unset (the nightly run, a manual run, a pull request labelled
full-ci, a local run) every mutant is selected, so a full run is the default. With MUTATION_BASE set to a commit, the
change is what HEAD adds since its merge base with that commit (see `merge_base`), so a pull request behind its base
branch is not charged with what the base branch gained meanwhile. A mutant is then selected when:
  - a file of one of its edits is new or deleted since that commit, or
  - one of its edit patterns (the text it replaces), located in the file as it is now, overlaps a changed line, or
  - one of its patterns is not found (the script then reports it, so it must not be skipped), or
  - anything the script names as `always` changed: the script itself, this file, and the tests, test helpers, fixtures
    and configuration its mutants run against (a path ending in "/" stands for everything under it, except Markdown:
    a `.md` file is documentation and matches only an entry that names it exactly, without a trailing "/"; a `.md`
    file under a test directory is no test helper either). A change that only weakens a test is what mutation
    testing exists to catch.
If the diff cannot be read, every mutant is selected. Selecting too much costs time; selecting too little would let a
pull request skip a security test. Sharding is applied by the script after this selection, to the selected list.

On a pull request (GITHUB_EVENT_NAME=pull_request) a selection of every mutant whose only cause is a changed mutation
script (a `mutation*` `.py` or `.mjs` file in a `scripts/` directory, see is_script: the component's script, this file,
a harness helper such as `core/scripts/mutation_cov.py`) runs a sample instead (see `sample`): what the rest of the
change selects, the MUTANTS entries the change adds or changes, and one in SAMPLE_EVERY of the others, chosen by a seed
from the head commit, so a re-run of the same commit runs the same sample. A changed test helper, fixture, conftest.py,
configuration or contract file still selects every mutant, as do the full-ci label and a manual or nightly run
(MUTATION_BASE unset). MUTATION_SAMPLE=off turns the sample off. A full run with MUTATION_ROTATE=i/n runs every n-th
selected mutant from the i-th (see `rotate_of`), so a nightly that moves i each night covers the set in n nights. No
dependencies outside the standard library, so a job that only counts the selection needs no package install.
"""
import ast
import hashlib
import os
import pathlib
import re
import subprocess
import sys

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


def added_paths(text):
    """The paths a `git diff --no-renames` adds (status A): a rename shows as a deletion and an addition."""
    added, in_hunk, status = set(), False, None
    for line in text.split("\n"):
        if line.startswith("diff --git "):
            in_hunk, status = False, None
        elif line.startswith("@@"):
            in_hunk = True
        elif in_hunk:
            continue
        elif line.startswith("new file mode"):
            status = "new"
        elif line.startswith("+++ ") and status == "new" and line != "+++ /dev/null":
            added.add(re.sub(r"^b/", "", line[4:]))
    return added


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


def is_doc(path):
    """A Markdown file: documentation, which no mutant runs against unless an `always` entry names it exactly."""
    return path.endswith(".md")


def always_hit(changed, always):
    """The first changed path an `always` entry covers, else None. An entry ending in "/" covers everything under it
    except a `.md` file; an entry without it covers exactly that path, a `.md` file included."""
    for a in always:
        hit = next((p for p in changed if (p.startswith(a) and not is_doc(p) if a.endswith("/") else p == a)), None)
        if hit:
            return hit
    return None


def select_from(mutants, changed, spans_of, content_of, always=()):
    """The pure rule. `spans_of(m)` gives (repository path, pattern) for each edit of mutant m; `content_of(path)` the
    file's text now (None when it is gone). Returns (selected, reason)."""
    hit = always_hit(changed, always)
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


# ---- narrowing by test file and by changed entry (Issue #201), for a script that names a `Narrowing` ----


class Narrowing:
    """What a component's mutation script tells the selector so that a changed test file and a changed script select only
    the mutants they concern.
      script       repository path of the script that holds MUTANTS
      test_prefix  repository path prefix of the test directory ("core/tests/")
      tests_of(m)  the repository paths of the test files mutant m runs, or None when it runs the default run
      default      the repository paths the default run is limited to (a targeted run), or None for the whole suite
      reads        {path or prefix ending in "/": [test files]}: files outside the test directory that those test
                   files read (a contract's fixtures, cases or profile). A change there counts as a change to those
                   test files, so it selects the mutants they run, not every mutant (Issue #237). A `.md` file under
                   a prefix is documentation and counts for nothing, as with `always`.
    A modified or deleted `test_*.py` file under test_prefix selects the mutants that name it (their own tests, or the
    targeted default run) or that name a test file importing it (transitively); a mutant that runs the whole suite is
    not selected by a test file, it runs nightly, by hand or with full-ci, so an author weakening a test on a guarded
    path adds the full-ci label to the pull request; an added test file selects none by itself (a
    new test can only add kills; its mutants come in as changed entries); a changed helper module (a `.py` file under
    test_prefix that is not a test file, conftest.py or __init__.py) counts as a change to the test files that import it,
    directly or through other helpers, and selects the mutants that run those files; any other file under test_prefix
    (a fixture or data file, conftest.py, a helper that conftest.py reaches) selects every mutant; a change to the
    script selects the changed MUTANTS entries."""

    def __init__(self, script, test_prefix, tests_of, default=None, reads=None):
        self.script, self.test_prefix, self.tests_of, self.default = script, test_prefix, tests_of, default
        self.reads = dict(reads or {})

    def readers_of(self, path):
        """The test files that read a changed path, per `reads`; () when none does or the path is documentation."""
        out = []
        for key, tests in self.reads.items():
            if (path.startswith(key) and not is_doc(path)) if key.endswith("/") else path == key:
                out.extend(tests)
        return tuple(out)

    def is_test_file(self, path):
        return re.fullmatch(re.escape(self.test_prefix) + r"(?:.*/)?test_[^/]+\.py", path) is not None

    def is_helper_module(self, path):
        """A Python module under test_prefix that is not a test file and not conftest.py or __init__.py: code that test
        files import. Fixtures and data files, conftest.py and the pytest configuration are not helper modules."""
        base = path.rsplit("/", 1)[-1]
        return path.startswith(self.test_prefix) and base.endswith(".py") and not base.startswith("test_") \
            and base not in ("conftest.py", "__init__.py")

    def runs(self, m, test_files):
        """Whether mutant m runs one of the changed test files by name: its own tests, or the targeted default run's.
        A mutant that runs the whole suite (no own tests, no targeted default) is not selected by a changed test file:
        on a changed-lines run one edit of a shared test module would otherwise select every default-run mutant of the
        component (Issue #333); it runs nightly, by hand or with the full-ci label instead."""
        own = self.tests_of(m)
        names = own if own else self.default
        return names is not None and any(t in test_files for t in names)


class _Unsupported(Exception):
    pass


def _ev(node, env):
    """A literal evaluator for the shapes MUTANTS is written in: constants, tuples, lists, module-level names, `+`, starred
    items and list comprehensions over a literal. Nothing is imported or executed."""
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, (ast.Tuple, ast.List)):
        out = []
        for e in node.elts:
            if isinstance(e, ast.Starred):
                out.extend(_ev(e.value, env))
            else:
                out.append(_ev(e, env))
        return tuple(out) if isinstance(node, ast.Tuple) else out
    if isinstance(node, ast.Name):
        if node.id not in env:
            raise _Unsupported(f"name {node.id}")
        return env[node.id]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _ev(node.left, env) + _ev(node.right, env)
    if isinstance(node, ast.ListComp) and len(node.generators) == 1 and not node.generators[0].ifs:
        g = node.generators[0]
        out = []
        for item in _ev(g.iter, env):
            local = dict(env)
            _bind(g.target, item, local)
            out.append(_ev(node.elt, local))
        return out
    raise _Unsupported(type(node).__name__)


def _bind(target, value, env):
    if isinstance(target, ast.Name):
        env[target.id] = value
    elif isinstance(target, ast.Tuple) and len(target.elts) == len(value):
        for t, v in zip(target.elts, value):
            _bind(t, v, env)
    else:
        raise _Unsupported("target")


def _assigned(stmt):
    """The name a module-level `NAME = value` statement binds, else None."""
    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
        return stmt.targets[0].id
    return None


def _parse(source):
    """(MUTANTS evaluated, the module's statements, the names MUTANTS uses). Raises when the source does not parse or
    MUTANTS is written in a shape not handled."""
    tree = ast.parse(source)
    env, nodes = {}, {}
    for stmt in tree.body:
        name = _assigned(stmt)
        if name is None:
            continue
        nodes[name] = stmt
        try:
            env[name] = _ev(stmt.value, env)
        except _Unsupported:
            env.pop(name, None)
    if "MUTANTS" not in env or not isinstance(env["MUTANTS"], list):
        raise _Unsupported("MUTANTS")
    names = {"MUTANTS"}
    todo = ["MUTANTS"]
    while todo:  # the module-level constants MUTANTS uses, and those they use
        for n in ast.walk(nodes[todo.pop()].value):
            if isinstance(n, ast.Name) and n.id in nodes and n.id not in names:
                names.add(n.id)
                todo.append(n.id)
    return env["MUTANTS"], tree.body, names


def parse_mutants(source):
    """The MUTANTS list of a script, evaluated statically (the script is parsed, never run)."""
    return _parse(source)[0]


def _is_docstring(stmt):
    return isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str)


def _fingerprint(body, data):
    """Everything in the script but MUTANTS, the constants in `data` and the module docstring when the script never
    reads `__doc__` (then a changed description selects no mutant), as a string."""
    reads_doc = any(isinstance(n, ast.Name) and n.id == "__doc__" for s in body for n in ast.walk(s))
    body = body[1:] if body and _is_docstring(body[0]) and not reads_doc else body
    return "\n".join(ast.dump(s) for s in body if _assigned(s) not in data)


def _entries(mutants):
    return {m[0]: m for m in mutants}


def changed_entries(base_source, source):
    """(ids of the entries added or changed against the base, None) or (None, why every mutant must run). The data is
    MUTANTS and the module-level constants either version's MUTANTS names; a constant the code outside MUTANTS also reads
    is code, so a change to it selects every mutant."""
    if base_source is None:
        return None, "the base script cannot be read"
    try:
        old, old_body, old_names = _parse(base_source)
    except (SyntaxError, ValueError, _Unsupported, RecursionError) as e:
        return None, f"the base script cannot be parsed ({type(e).__name__})"
    try:
        new, new_body, new_names = _parse(source)
    except (SyntaxError, ValueError, _Unsupported, RecursionError) as e:
        return None, f"the script cannot be parsed ({type(e).__name__})"
    data = old_names | new_names
    for body in (old_body, new_body):
        read = {n.id for s in body if _assigned(s) not in data for n in ast.walk(s) if isinstance(n, ast.Name)}
        data -= read - {"MUTANTS"}
    if _fingerprint(old_body, data) != _fingerprint(new_body, data):
        return None, "the script changed outside MUTANTS"
    base = _entries(old)
    return {i for i, m in _entries(new).items() if base.get(i) != m}, None


def importers(test_files, sources, helpers=()):
    """The closure of test_files and helpers over the files in `sources` ({path: text}) that name one of them: a test
    file that imports another test file's, or a helper's, code runs that code too. A file names another when its module
    name appears in it as a word (an import or anything else, so a miss errs towards running more). A non-test file
    that names a changed helper (a helper importing a helper) joins the closure, so the test files that import it
    count too. Returns (closure, None), or (None, reason) when a file that reaches every test names one: conftest.py
    (it configures every test), or a non-test file naming a changed test file (a helper importing a test file)."""
    closure, todo = set(test_files) | set(helpers), list(test_files) + list(helpers)
    while todo:
        name = todo.pop().rsplit("/", 1)[-1]
        stem = pathlib.PurePosixPath(name).stem
        word = re.compile(r"\b" + re.escape(stem) + r"\b")
        for path, text in sorted(sources.items()):
            if path in closure or pathlib.PurePosixPath(path).stem == stem or not word.search(text):
                continue
            base = path.rsplit("/", 1)[-1]
            if not base.startswith("test_") and (name.startswith("test_") or base in ("conftest.py", "__init__.py")):
                return None, f"{path} names {stem}"
            closure.add(path)
            todo.append(path)
    return closure, None


def select_narrowed(mutants, changed, spans_of, content_of, always, narrow, base_source, added=(), test_sources=None):
    """The rule with narrowing. Returns (selected, reasons) where reasons is [(label, [ids])] in the order changed line,
    changed test file, changed entry, always path (a cause that selects every mutant is named in its label).
    test_sources ({path: text} of the .py files under the test prefix) closes a changed test file over the test files
    that import it; without it no closure is made (the unit tests' fixtures)."""
    def everything(why):
        return list(mutants), [(f"always path ({why})", [m[0] for m in mutants])]

    hit = always_hit(changed, always)
    if hit:
        return everything(f"{hit} changed")
    test_files, entries, helpers = set(), set(), set()
    for p in sorted(changed):
        test_files.update(narrow.readers_of(p))  # a contract file a test reads counts as that test file changing
        if p.startswith(narrow.test_prefix):
            if is_doc(p):
                continue
            if not narrow.is_test_file(p):
                if test_sources is not None and narrow.is_helper_module(p):
                    helpers.add(p)  # a helper module: the mutants whose tests import it (below)
                    continue
                return everything(f"{p} is a test helper, fixture or configuration")
            if p not in added:  # a new test file only adds kills: its mutants are entries, its sources changed lines
                test_files.add(p)
    if (test_files or helpers) and test_sources is not None:
        test_files, why = importers(test_files, test_sources, helpers)
        if test_files is None:
            return everything(why)
    if narrow.script in changed:
        source = content_of(narrow.script)
        if source is None or changed[narrow.script] == "all":
            return everything(f"{narrow.script} is new or deleted")
        ids, why = changed_entries(base_source() if callable(base_source) else base_source, source)
        if ids is None:
            return everything(why)
        entries = ids

    def line_wanted(m):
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

    got = {"changed line": [], "changed test file": [], "changed entry": []}
    for m in mutants:
        if line_wanted(m):
            got["changed line"].append(m)
        elif test_files and narrow.runs(m, test_files):
            got["changed test file"].append(m)
        elif m[0] in entries:
            got["changed entry"].append(m)
    chosen = {id(m) for ms in got.values() for m in ms}
    return [m for m in mutants if id(m) in chosen], [(k, [m[0] for m in v]) for k, v in got.items()] + [("always path", [])]


def merge_base(base, log=print):
    """The commit where HEAD left `base` (the base branch's tip on a pull request), so that the tip's own commits, which
    a diff against the tip shows in reverse, select nothing (Issue #315). On a push `base` is an ancestor of HEAD and
    comes back as it is. A shallow checkout gets the history it lacks. When no merge base is found, `base` itself: the
    wider diff, which selects too much and never too little."""
    def git(*args):
        try:
            r = subprocess.run(["git", *args], cwd=REPO, capture_output=True, text=True, timeout=300)
        except (OSError, subprocess.TimeoutExpired):
            return None
        return r.stdout.strip() if r.returncode == 0 else None

    # In a shallow checkout a merge base can be found and still be wrong: a cut-off parent hides the later one.
    if git("rev-parse", "--is-shallow-repository") != "false":
        if git("fetch", "--no-tags", "--quiet", "--unshallow", "origin", base) is None:
            log(f"mutation selection: the history back to the merge base with {base[:12]} cannot be fetched; diffing against it as it is")
            return base
    found = git("merge-base", base, "HEAD")
    if not found:
        log(f"mutation selection: no merge base with {base[:12]}; diffing against it as it is")
        return base
    return found


def select(mutants, spans_of, always=(), env=None, log=print, narrow=None):
    """The script's entry point: the mutants to run, and the printed lines saying what was selected. With `narrow`, a
    changed test file and a changed script select only what they concern (see Narrowing)."""
    env = os.environ if env is None else env
    base = (env.get("MUTATION_BASE") or "").strip()
    if not base:
        rotated, err = rotate_of(list(mutants), env.get("MUTATION_ROTATE"))
        if err:
            log(f"mutation selection: {err}; every mutant runs")
            return list(mutants)
        if len(rotated) != len(mutants):
            log(f"mutation selection: rotation {env['MUTATION_ROTATE'].strip()}, {len(rotated)} of {len(mutants)} mutants")
        return rotated
    base = merge_base(base, log)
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

    def base_of(path):
        b = subprocess.run(["git", "show", f"{base}:{path}"], cwd=REPO, capture_output=True, text=True)
        return b.stdout if b.returncode == 0 else None

    changed, added = parse_diff(r.stdout), added_paths(r.stdout)
    sources = {}
    if narrow is not None:
        for f in sorted((REPO / narrow.test_prefix).rglob("*.py")):
            sources[f.relative_to(REPO).as_posix()] = f.read_text("utf-8", errors="replace")
        selected, reasons = select_narrowed(mutants, changed, spans_of, content_of, always, narrow,
                                              lambda: base_of(narrow.script), added, sources)
        log(f"mutation selection: {len(selected)} of {len(mutants)} mutants since {base[:12]}")
        for label, ids in reasons:
            log(f"  {label}: {len(ids)}" + (f" ({' '.join(ids)})" if ids else ""))
    else:
        selected, reason = select_from(mutants, changed, spans_of, content_of, always)
        log(f"mutation selection: {len(selected)} of {len(mutants)} mutants, {reason} since {base[:12]}")
    if (env.get("GITHUB_EVENT_NAME") == "pull_request" and (env.get("MUTATION_SAMPLE") or "").strip() != "off"
            and mutants and len(selected) == len(mutants)):
        seed = (env.get("MUTATION_SEED") or "").strip() or subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO, capture_output=True, text=True).stdout.strip()
        got = sample(mutants, changed, spans_of, content_of, always, narrow, base_of, added, sources if narrow else None, seed)
        if got is not None:
            picked, counts = got
            log(f"mutation selection: only mutation scripts changed, so a sample runs: sampled {len(picked)} of "
                f"{len(mutants)} (rest of the change {counts[0]}, changed entries {counts[1]}, one in {SAMPLE_EVERY} "
                f"of the others by seed {seed[:12]} {counts[2]}); full-ci or a manual run runs every mutant")
            return picked
    return selected


# ---- the sample of a pull request that changes only mutation scripts (Issue #337) ----

SAMPLE_EVERY = 20


def is_script(path):
    """A mutation script, by name: a `mutation.*`, `mutation-*` or `mutation_*` `.py` or `.mjs` file directly in a
    `scripts/` directory (a component's script, this selector, a harness helper such as core/scripts/mutation_cov.py).
    Any other file there, a fixture generator above all, keeps every mutant."""
    return re.fullmatch(r"(?:[^/]+/)?scripts/mutation(?:[-_][^/]*)?\.(?:py|mjs)", path) is not None


def entry_diff(base_source, source):
    """The ids of the MUTANTS entries added or changed against the base, whatever else changed; an empty set when
    either version has no MUTANTS list that parses (the selector itself, a helper, a new script)."""
    try:
        old, new = _parse(base_source or ""), _parse(source or "")
    except (SyntaxError, ValueError, _Unsupported, RecursionError):
        return set()
    base = _entries(old[0])
    return {i for i, m in _entries(new[0]).items() if base.get(i) != m}


def _mid(m):
    """A mutant's id: m[0], or m[0][0] for a script that selects (mutant, tests) pairs (the connector)."""
    while not isinstance(m, str):
        m = m[0]
    return m


def _seeded(seed, mid):
    return int(hashlib.sha256(f"{seed}:{mid}".encode()).hexdigest(), 16)


def sample(mutants, changed, spans_of, content_of, always, narrow, base_of, added=(), test_sources=None, seed="",
           every=SAMPLE_EVERY):
    """The sample that replaces a selection of every mutant on a pull request, or None when that selection has a cause
    other than a changed mutation script (then every mutant runs). The sample is the union of what the change without
    its script files selects, the MUTANTS entries a changed script adds or changes, and the mutants whose seeded hash
    is 0 modulo `every` (at least one, the lowest hash, so a harness change still runs a mutant). Returns
    (selected in list order, (rest of the change, changed entries, seeded)) with the three counts of the union's
    parts, each counting only mutants not counted before."""
    covered = [p for p in changed if any((p.startswith(a) and not is_doc(p)) if a.endswith("/") else p == a for a in always)]
    if narrow is not None and narrow.script in changed:
        covered.append(narrow.script)
    if not covered:
        return None
    # The change without its script files: when it selects every mutant (a helper, fixture, configuration or contract
    # file among the `always` paths, or a changed line on every mutant), so does the pull request.
    rest = {p: r for p, r in changed.items() if not is_script(p)}
    if narrow is not None:
        by_rest, _ = select_narrowed(mutants, rest, spans_of, content_of, always, narrow, lambda: None, added, test_sources)
    else:
        by_rest, _ = select_from(mutants, rest, spans_of, content_of, always)
    if len(by_rest) == len(mutants):
        return None
    entries = set()
    for p in sorted(set(covered)):
        if changed.get(p) != "all":
            entries |= entry_diff(base_of(p), content_of(p))
    chosen, parts = {id(m) for m in by_rest}, [len(by_rest), 0, 0]
    for m in mutants:
        if id(m) not in chosen and _mid(m) in entries:
            chosen.add(id(m))
            parts[1] += 1
    hashed = sorted(mutants, key=lambda m: _seeded(seed, _mid(m)))
    for m in hashed:
        if id(m) not in chosen and _seeded(seed, _mid(m)) % every == 0:
            chosen.add(id(m))
            parts[2] += 1
    if not chosen:
        chosen.add(id(hashed[0]))
        parts[2] = 1
    return [m for m in mutants if id(m) in chosen], tuple(parts)


def rotate_of(selected, spec):
    """Part i of n (spec "i/n", 1-based) of a full run's list: every n-th mutant from the i-th, so a nightly that moves
    i each night runs every mutant within n nights. An empty spec is "1/1", the whole list. (list, None) or
    (None, message) when spec is invalid."""
    m = re.fullmatch(r"(\d+)/(\d+)", (spec or "").strip() or "1/1")
    if not m or not 1 <= int(m[1]) <= int(m[2]):
        return None, "MUTATION_ROTATE must be i/n with 1 <= i <= n"
    i, n = int(m[1]), int(m[2])
    return [x for k, x in enumerate(selected) if k % n == i - 1], None


MIN_PER_SHARD = 25


def shard_of(selected, spec):
    """Part i of n (spec "i/n", 1-based) of the selected list, or (None, message) when spec is invalid.

    The selection is dealt out round-robin (index modulo the shards in use), never in consecutive blocks: the mutants of
    one module sit next to each other in the list, and when each of them runs a hundred tests a block of them fills one
    shard past the job's time limit while others end in minutes. A small selection uses only as many shards as it needs,
    at most MIN_PER_SHARD mutants each, so a few mutants start one control run, not one per shard; the other shards find
    nothing and end at once. Every selected mutant is in exactly one shard."""
    m = re.fullmatch(r"(\d+)/(\d+)", spec or "1/1")
    if not m or not 1 <= int(m[1]) <= int(m[2]):
        return None, "MUTATION_SHARD must be i/n with 1 <= i <= n"
    i, n = int(m[1]), int(m[2])
    used = min(n, max(1, -(-len(selected) // MIN_PER_SHARD)))  # ceil(len / MIN_PER_SHARD), from 1 to n
    if i > used:
        return [], None
    return [x for k, x in enumerate(selected) if k % used == i - 1], None


def report_count(n):
    """For `--count`: prints the number and, in a workflow, writes `count=<n>` to $GITHUB_OUTPUT."""
    print(n)
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"count={n}\n")


if __name__ == "__main__":
    # For the workflows whose selector is not this one (contracts, the Reader): prints the merge base, notes to stderr.
    if len(sys.argv) != 3 or sys.argv[1] != "--merge-base" or not sys.argv[2].strip():
        sys.exit("usage: mutation_select.py --merge-base <commit>")
    print(merge_base(sys.argv[2].strip(), log=lambda line: print(line, file=sys.stderr)))
