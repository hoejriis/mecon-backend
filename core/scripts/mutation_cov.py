"""Run only the tests that reach a mutant's line (Issue #127), shared by mutation.py and mutation-jobs.py.

Once per run, the control run (the unmutated suite, which has to pass anyway) is made with this module loaded as a pytest
plugin (``-p mutation_cov``): it records, with coverage.py, which test node ids execute which lines of the core's source.
The result is a map ``{path relative to src/mecon_core: {line: {node id, ...}}}``. A mutant then runs only the node ids
that reach the lines its edits change (``locate`` finds them and leaves out the unchanged lines an edit quotes only to
be unique; ``select_tests`` takes the union over the lines and the edits). Nothing is guessed: when any edit has no line in the map (a file the map does not know, a line only a subprocess
or a thread reaches, a line no test runs, an edit outside the source tree) the mutant falls back to the test selection it
had before, and the fallback is printed. ``--all-tests`` or MUTATION_ALL_TESTS=1 turns the narrowing off.

Two kinds of edit have no per-test line and still get a bounded set (Issue #332), each with the tests that can see it:
  * An edit inside a multi-line statement (a SQL string, a tuple of constants, a call split over lines): coverage.py
    records only the first line of a statement, so the edit's own lines are never in the map. The edit is looked up
    under the first line of the statement (and of the decorators and header of a def or class) that holds it. The edit
    changes that statement and nothing else, so the tests that run the statement are the ones that can see it.
  * An edit on a line that runs at import time (a module-level constant, a def or class line, a decorator): it runs once,
    when the first test file imports the module, before any test's context starts, so it is recorded under the empty
    context, which ``read_map`` keeps in ``CovMap.imported``. The edit changes a module-level value that only code of that
    module, or code that reads the module's names, can observe; it is looked up as the tests that run any line of the same
    file. This is a bounded set, not a proof that no other test reads the value (a constant a test reads through another
    module without running a line of this one is missed), and that is why a narrowed survivor is never final: ``settle``
    re-runs it on the mutant's whole selection before it counts, so the narrowing can cost a second run but cannot hide a
    survivor, and a kill by the narrowed set is a kill. A file with no per-test line at all (a module of data only, such
    as a migration list read by the database layer) has no such set.

An edit without any such set, in a module's migration list or in a test helper, still has test files that are about it:
``near_tests`` names them (the module's own test files, or the test files that import the helper). The mutant runs those
first and, through ``settle``, everything else only when they do not kill it.

The pure helpers import nothing outside the standard library; coverage is imported only inside the plugin and the reader.
"""
import gzip
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys

ENV_DATA = "MUTATION_COV_DATA"  # the plugin records into this file when set
ENV_SRC = "MUTATION_COV_SRC"  # the source directory it measures
SHOW = 3  # test ids named in a log line


def all_tests_wanted(argv):
    """(arguments without --all-tests, whether every mutant runs the whole selection)."""
    rest = [a for a in argv if a != "--all-tests"]
    env = os.environ.get("MUTATION_ALL_TESTS", "").strip().lower() not in ("", "0", "false", "no")
    return rest, env or len(rest) != len(argv)


# ---- the plugin (loaded with -p mutation_cov, scripts/ on PYTHONPATH) ----

_cov = None


def pytest_configure(config):
    global _cov
    data, src = os.environ.get(ENV_DATA), os.environ.get(ENV_SRC)
    if not data or not src:
        return
    # The sys.monitoring core (COVERAGE_CORE=sysmon, coverage.py's default from Python 3.14) records a line once, under
    # the first test that reaches it, so every later test would be missing from the map. The C tracer records it for
    # every context; set before coverage reads its configuration.
    os.environ["COVERAGE_CORE"] = "ctrace"
    import coverage
    _cov = coverage.Coverage(data_file=data, source=[src], config_file=False)
    _cov.start()


def pytest_runtest_protocol(item, nextitem):
    # a context per test, set around setup, call and teardown (a fixture's lines belong to the test that ran it)
    if _cov is not None:
        _cov.switch_context(item.nodeid)
    return None  # let pytest run the protocol as usual


def pytest_runtest_logfinish(nodeid, location):
    if _cov is not None:
        _cov.switch_context("")


def pytest_unconfigure(config):
    global _cov
    if _cov is not None:
        _cov.stop()
        _cov.save()
        _cov = None


# ---- the control run that builds the map ----

class CovMap(dict):
    """{relative path: {line: {node id}}}, with ``imported`` = {relative path: {line}}: the lines that ran outside any
    test (at import time, in the empty context). Those lines name no test; ``select_tests`` resolves them to the tests
    that run the same file."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.imported = {}


def read_map(data_file, src):
    """A CovMap from a coverage data file: per line the test node ids that ran it, and in ``imported`` the lines that
    ran in the empty context (import time), which belong to no test."""
    import coverage
    data = coverage.CoverageData(basename=str(data_file))
    data.read()
    src = pathlib.Path(src).resolve()
    out = CovMap()
    for f in data.measured_files():
        try:
            rel = str(pathlib.Path(f).resolve().relative_to(src))
        except ValueError:
            continue
        lines, imported = {}, set()
        for line, ctxs in data.contexts_by_lineno(f).items():
            ids = {c for c in ctxs if c}
            if ids:
                lines[line] = ids
            if "" in ctxs:
                imported.add(line)
        out[rel] = lines
        out.imported[rel] = imported
    return out


def control_run(root, src, targets, timeout, tmp, extra_env=None):
    """The control run of the unmutated tree under the plugin: (return code, output, map or None, why no map)."""
    data = pathlib.Path(tmp) / "mutation.coverage"
    scripts = str(pathlib.Path(__file__).resolve().parent)
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", **(extra_env or {}))
    env[ENV_DATA], env[ENV_SRC] = str(data), str(src)
    env["PYTHONPATH"] = scripts + os.pathsep + env.get("PYTHONPATH", "")
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", "-p", "mutation_cov",
                            *targets], cwd=root, capture_output=True, text=True, env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, f"FAILED (timeout: the control run was not done in {timeout} s)", None, "the control run timed out"
    out = p.stdout + p.stderr
    if p.returncode != 0:
        return p.returncode, out, None, "the control run failed"
    try:
        return 0, out, read_map(data, src), None
    except Exception as e:  # no data (coverage missing, plugin not loaded): every mutant keeps its old selection
        return 0, out, None, f"no coverage data ({type(e).__name__}: {e})"


# ---- one control run for every shard of a run (Issue #127) ----
#
# Each shard used to make the same control run, 18 to 30 minutes of it on a shared runner, before its first mutant. Now one
# job makes it (``mutation.py --save-map FILE``) and the shards read its map (MUTATION_MAP=FILE). A map is written only after
# a control run that passed, and read only for the very tree and tests it was made from.

ENV_MAP = "MUTATION_MAP"


def tree_key(root, src, targets=()):
    """A digest of what a control run depends on: every file under the source and tests/, the component's pyproject.toml and
    locks, and the tests asked for."""
    root = pathlib.Path(root)
    h = hashlib.sha256(json.dumps(list(targets)).encode())
    found = [p for d in (pathlib.Path(src), root / "tests") for p in d.rglob("*")] + [*root.glob("*.toml"), *root.glob("*.lock")]
    for p in sorted(p for p in found if p.is_file() and p.suffix != ".pyc"):
        h.update(f"{os.path.relpath(p, root)}\0".encode() + hashlib.sha256(p.read_bytes()).digest())
    return h.hexdigest()


def save_map(path, cmap, key):
    """Write a passed control run's map for the other shards (each test's id once, the lines refer to it by number)."""
    names = sorted({t for lines in cmap.values() for ids in lines.values() for t in ids})
    number = {t: i for i, t in enumerate(names)}
    files = {f: {"lines": {str(n): sorted(number[t] for t in ids) for n, ids in lines.items()},
                 "imported": sorted(cmap.imported.get(f, ()))} for f, lines in cmap.items()}
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(json.dumps({"key": key, "tests": names, "files": files}).encode(), mtime=0))


def load_map(path, key):
    """The CovMap another job saved. ValueError when it was made from another tree or other tests: a control run that
    passed there says nothing about this one."""
    d = json.loads(gzip.decompress(pathlib.Path(path).read_bytes()))
    if d["key"] != key:
        raise ValueError("the control run's map was made from another tree or other tests")
    out = CovMap()
    for f, v in d["files"].items():
        out[f] = {int(n): {d["tests"][i] for i in ids} for n, ids in v["lines"].items()}
        out.imported[f] = set(v["imported"])
    return out


# ---- the lines a mutant's edit replaces, and the tests that reach them ----

def locate(text, old, new=None):
    """The 1-based (first line, last line) the text ``old`` occupies in ``text`` (which holds it once). With ``new``, the
    lines the edit changes: whole lines that open or close both texts are context that only makes ``old`` unique, and a
    context line can be one every test runs (a ``def`` that runs whenever the app is built). An edit that only adds
    lines changes none of the old ones, so it keeps the whole span."""
    start = text.index(old)
    first = text.count("\n", 0, start) + 1
    last = first + old.count("\n")
    if new is None:
        return first, last
    was, now = old.split("\n"), new.split("\n")
    shorter = min(len(was), len(now))
    head = 0
    while head < shorter and was[head] == now[head]:
        head += 1
    tail = 0
    while tail < shorter - head and was[-1 - tail] == now[-1 - tail]:
        tail += 1
    return (first + head, last - tail) if head + tail < len(was) else (first, last)


def rel_key(f):
    """The map's key for an edit's file (relative to the source directory; '../..' paths stay outside it)."""
    return os.path.normpath(f).replace(os.sep, "/")


def statement_lines(text, first, last):
    """The lines to look up for an edit on lines ``first``..``last`` of ``text``: those lines, and the first line of every
    statement they fall in (coverage.py records a multi-line statement under its first line only; a def or class is
    recorded under its decorator or its own line, so those are included when the edit is in its header). The text
    that does not parse gives just the lines."""
    import ast
    lines = set(range(first, last + 1))
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return sorted(lines)
    for node in ast.walk(tree):
        if not isinstance(node, ast.stmt):
            continue
        body = getattr(node, "body", None)
        # a compound statement's own lines end where its body begins; a simple statement's at its last line
        end = body[0].lineno - 1 if isinstance(body, list) and body else node.end_lineno
        start = min([node.lineno] + [d.lineno for d in getattr(node, "decorator_list", ())])
        if any(start <= n <= end for n in range(first, last + 1)):
            lines.add(node.lineno)
            lines.update(d.lineno for d in getattr(node, "decorator_list", ()))
    return sorted(lines)


def select_tests(cmap, locations):
    """The node ids to run for edits at ``locations`` [(file key, first line, last line[, lines to look up])], as (sorted
    ids, None); or (None, 'fallback: no coverage for <file>:<lines>') when any edit has no covered line and no import-time
    line of a file some test runs, or there is no map. The ids of every line of an edit, and of every edit, are joined (a
    union). An edit with no per-test line that runs at import time takes the ids of every line of its file (see the
    module's docstring for why that is bounded and why the re-run in ``settle`` keeps it sound)."""
    if cmap is None:
        return None, "fallback: no coverage map"
    chosen = set()
    for f, first, last, *more in locations:
        lines = cmap.get(f, {})
        look = set(range(first, last + 1)) | set(more[0] if more else ())
        hit = set()
        for n in look:
            hit |= lines.get(n, set())
        if not hit and look & getattr(cmap, "imported", {}).get(f, set()):
            hit = {t for ids in lines.values() for t in ids}
        if not hit:
            return None, f"fallback: no coverage for {f}:{first}-{last}" if last > first else f"fallback: no coverage for {f}:{first}"
        chosen |= hit
    return sorted(chosen), None


def near_tests(files, root):
    """The test files, relative to ``root`` (the component's directory), closest to edits no line of the map covers:
    for a module's ``migrations.py`` the files named after the module (``devices/migrations.py``: tests/test_devices*.py),
    for a helper in tests/ the test files that import it. Empty when no edited file has such files: the mutant then runs
    everything at once. A guess about where the kill is, never about the verdict: ``settle`` re-runs a survivor."""
    tests, out = pathlib.Path(root) / "tests", set()
    for f in files:
        parts = rel_key(f).split("/")
        if parts[:-1] == ["..", "..", "tests"]:
            name = re.escape(parts[-1].removesuffix(".py"))
            imports = re.compile(rf"^\s*(?:from {name} import|import {name}\b)", re.M)
            out.update(p.name for p in tests.glob("test_*.py") if imports.search(p.read_text("utf-8")))
        elif len(parts) == 2 and parts[1] == "migrations.py":
            out.update(p.name for p in tests.glob("test_*.py") if re.match(rf"test_{re.escape(parts[0])}(_|\.py$)", p.name))
    return sorted(f"tests/{n}" for n in out)


def describe(tests):
    """'12 tests: a, b, c, ...' for a log line or a survivor report."""
    if tests is None:
        return "all tests of the selection"
    head = ", ".join(tests[:SHOW]) + (", ..." if len(tests) > SHOW else "")
    return f"{count(tests)}: {head}"


def count(tests):
    """'1 test', '12 tests', or '3 test files' for the closest files of ``near_tests``."""
    what = "test file" if tests and all(t.endswith(".py") for t in tests) else "test"
    return f"{len(tests)} {what}{'s' if len(tests) != 1 else ''}"


def settle(narrowed, rc, rerun):
    """The verdict on one mutant: (killed, note, return code of the final run). ``rc`` is the result on the selection it
    ran; ``narrowed`` says that selection was the coverage map's. A mutant that survives a narrowed selection is run once
    more, by ``rerun()`` (the old selection), before it counts as a survivor: a line only a fixture, a subprocess or a
    thread reaches can hide a kill from the selected tests. A mutant that ran its old selection is never re-run."""
    if rc != 0:
        return True, "", rc
    if not narrowed:
        return False, "", rc
    rc2 = rerun()
    if rc2 != 0:
        return True, "on re-run", rc2
    return False, "", rc2
