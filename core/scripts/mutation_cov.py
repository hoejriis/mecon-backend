"""Run only the tests that reach a mutant's line (Issue #127), shared by mutation.py and mutation-jobs.py.

Once per run, the control run (the unmutated suite, which has to pass anyway) is made with this module loaded as a pytest
plugin (``-p mutation_cov``): it records, with coverage.py, which test node ids execute which lines of the core's source.
The result is a map ``{path relative to src/mecon_core: {line: {node id, ...}}}``. A mutant then runs only the node ids
that reach the lines its edits replace (``locate`` finds them; ``select_tests`` takes the union over the lines and the
edits). Nothing is guessed: when any edit has no line in the map (an import-time line, a file the map does not know, a
line only a subprocess or a thread reaches, an edit outside the source tree) the mutant falls back to the test selection it
had before, and the fallback is printed. ``--all-tests`` or MUTATION_ALL_TESTS=1 turns the narrowing off.

The pure helpers import nothing outside the standard library; coverage is imported only inside the plugin and the reader.
"""
import os
import pathlib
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

def read_map(data_file, src):
    """{relative path: {line: {node id}}} from a coverage data file; the empty context (import time) is left out."""
    import coverage
    data = coverage.CoverageData(basename=str(data_file))
    data.read()
    src = pathlib.Path(src).resolve()
    out = {}
    for f in data.measured_files():
        try:
            rel = str(pathlib.Path(f).resolve().relative_to(src))
        except ValueError:
            continue
        lines = {}
        for line, ctxs in data.contexts_by_lineno(f).items():
            ids = {c for c in ctxs if c}
            if ids:
                lines[line] = ids
        out[rel] = lines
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
        return 124, "FAILED (timeout: the control run hung)", None, "the control run timed out"
    out = p.stdout + p.stderr
    if p.returncode != 0:
        return p.returncode, out, None, "the control run failed"
    try:
        return 0, out, read_map(data, src), None
    except Exception as e:  # no data (coverage missing, plugin not loaded): every mutant keeps its old selection
        return 0, out, None, f"no coverage data ({type(e).__name__}: {e})"


# ---- the lines a mutant's edit replaces, and the tests that reach them ----

def locate(text, old):
    """The 1-based (first line, last line) the text ``old`` occupies in ``text`` (which holds it once)."""
    start = text.index(old)
    first = text.count("\n", 0, start) + 1
    return first, first + old.count("\n")


def rel_key(f):
    """The map's key for an edit's file (relative to the source directory; '../..' paths stay outside it)."""
    return os.path.normpath(f).replace(os.sep, "/")


def select_tests(cmap, locations):
    """The node ids to run for edits at ``locations`` [(file key, first line, last line)], as (sorted ids, None); or
    (None, 'fallback: no coverage for <file>:<lines>') when any edit has no covered line, or there is no map. The ids of
    every line of an edit, and of every edit, are joined (a union)."""
    if cmap is None:
        return None, "fallback: no coverage map"
    chosen = set()
    for f, first, last in locations:
        lines = cmap.get(f, {})
        hit = set()
        for n in range(first, last + 1):
            hit |= lines.get(n, set())
        if not hit:
            return None, f"fallback: no coverage for {f}:{first}-{last}" if last > first else f"fallback: no coverage for {f}:{first}"
        chosen |= hit
    return sorted(chosen), None


def describe(tests):
    """'12 tests: a, b, c, ...' for a log line or a survivor report."""
    if tests is None:
        return "all tests of the selection"
    head = ", ".join(tests[:SHOW]) + (", ..." if len(tests) > SHOW else "")
    return f"{len(tests)} test{'s' if len(tests) != 1 else ''}: {head}"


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
