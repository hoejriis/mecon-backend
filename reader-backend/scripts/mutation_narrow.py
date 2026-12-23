"""Which tests a reader-backend mutant runs (Issue #127): the tests that reach its line, inside its old selection.

The coverage map and the plugin come from core/scripts/mutation_cov.py (shared; standard library plus coverage.py inside
the plugin only). This module adds what is the facade's own: a mutant already has a selection (a group's test files, or
the whole suite without the app test endpoint's tests), and the node ids the map names are kept only when they lie inside
that selection. When nothing is left the mutant keeps its old selection and the fallback is named. Standard library only.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "core" / "scripts"))
import mutation_cov  # noqa: E402,F401  (re-exported: select_tests, locate, settle, describe, control_run, all_tests_wanted)


def inside(node_id, spec):
    """Whether a test node id is selected by one entry of a selection (a file, a directory or a node id)."""
    return node_id == spec or node_id.startswith(spec + "::") or node_id.startswith(spec.rstrip("/") + "/")


def narrow(cmap, locations, selection, ignored=()):
    """(node ids, None) or (None, why the mutant keeps its old selection).

    ``selection`` is the entries the mutant ran before (empty: the whole suite); ``ignored`` are entries of the whole
    suite it never ran (the app test endpoint's tests). Ids outside the selection are dropped; an empty rest falls back."""
    tests, note = mutation_cov.select_tests(cmap, locations)
    if tests is None:
        return None, note
    if selection:
        tests = [t for t in tests if any(inside(t, s) for s in selection)]
    else:
        tests = [t for t in tests if not any(inside(t, s) for s in ignored)]
    if not tests:
        return None, "fallback: no mapped test is inside the mutant's old selection"
    return tests, None


def locations_of(src, fname, edits):
    """[(file key, first line, last line)] of a mutant's edits in the unmutated source, or (None, why)."""
    text = (pathlib.Path(src) / fname).read_text()
    out = []
    for old, _new in edits:
        if text.count(old) != 1:
            return None, f"fallback: the text to replace is not found once in {fname}"
        first, last = mutation_cov.locate(text, old)
        out.append((mutation_cov.rel_key(fname), first, last))
    return out, None
