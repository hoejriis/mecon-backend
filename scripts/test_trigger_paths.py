"""Each component's trigger paths cover its mutation script's `always` entries and contract reads (Issue #237).

A mutation script's ALWAYS list names the files whose change selects every mutant, and core's CONTRACT_READS the
contract directories its tests read. A workflow that does not start on such a change never runs those tests, so the
break shows up only on a later pull request or on main. This test reads each Python component's script and checks
every entry against the component's `paths:` filter, through the same matcher the gate uses. Standard library only.
Shared CI scaffolding (Issue #342): the Makefile, ruff, the mutation selection and guarded lists and the release helpers
run the `scaffolding` workflow plus one representative component (capture), not every component workflow. An ALWAYS
entry that is scaffolding is covered by the scaffolding workflow, whose tests and guarded-mutation check run on it; the
lists themselves are pinned below.

Run from the repository root:   python3 -m unittest scripts/test_trigger_paths.py"""
import ast
import json
import re
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import ci_gate as g  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..")
WF = os.path.join(ROOT, ".github", "workflows")

# component -> the mutation scripts whose selection runs under that component's workflow
SCRIPTS = {
    "core": ["core/scripts/mutation.py", "core/scripts/mutation-jobs.py"],
    "reader-backend": ["reader-backend/scripts/mutation.py"],
    "connector": ["connector/scripts/mutation.py"],
    "capture": ["capture/mutation.json"],
    "coverage": ["coverage/scripts/mutation.py"],
    "processing": ["processing/scripts/mutation.py"],
}

# The representative component: the one workflow besides scaffolding that a scaffolding change starts, and the shared
# files it lists so that its full job (make, ruff, the guarded check, the mutation selection) runs on them.
REPRESENTATIVE = "capture"
REPRESENTATIVE_SHARED = ["Makefile", "ruff.toml", "requirements-ruff.lock", "scripts/mutation_select.py",
                         "scripts/guarded_mutation.py", "scripts/mutation_run.py",
                         ".github/ci/guarded-mutation-baseline.txt"]


def literal(path, name):
    """The list or dict literal bound to `name` at the top level of the Python file at path, else None. A name bound
    more than once fails: the selector reads the last binding, and the pin must read the same one. For a component's
    mutation.json, its member of that name in lower case (scripts/mutation_run.py)."""
    with open(os.path.join(ROOT, path), encoding="utf-8") as f:
        source = f.read()
    if path.endswith(".json"):
        return json.loads(source).get(name.lower())
    tree = ast.parse(source)
    found = [node.value for node in tree.body if isinstance(node, ast.Assign)
             and any(isinstance(t, ast.Name) and t.id == name for t in node.targets)]
    if len(found) > 1:
        raise AssertionError(f"{path} binds {name} {len(found)} times; the selector sees only the last")
    return ast.literal_eval(found[0]) if found else None


def contract_reads(path):
    """The (contract directory prefix, what the file names) pairs a Python file reads: a string literal outside a
    docstring naming "contracts/<name>/v1", a Path join `"contracts" / "<name>" / "v1"`, or a name bound to
    `... / "contracts"` joined with "<name>/v1" or "<name>" / "v1"."""
    with open(os.path.join(ROOT, path), encoding="utf-8") as f:
        source = f.read()
    tree = ast.parse(source)
    docstrings = {id(node.value) for node in ast.walk(tree) if isinstance(node, ast.Expr)
                  and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)}
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings:
            for m in re.finditer(r"contracts/([a-z-]+)/v1\S*", node.value):
                out.add((f"contracts/{m.group(1)}/v1/", m.group(0)))
    roots = ['"contracts"'] + re.findall(r'^(\w+)\s*=.*/\s*"contracts"\s*$', source, re.M)
    for root in roots:
        for m in re.finditer(re.escape(root) + r'\s*/\s*"([a-z-]+)(?:/v1|"\s*/\s*"v1)', source):
            out.add((f"contracts/{m.group(1)}/v1/", m.group(0)))
    return out


def sample(entry):
    """A path the entry covers: itself, or for a directory prefix a code file under it (Markdown is excluded by
    the filters and by the selector alike)."""
    return entry + "x/sample.json" if entry.endswith("/") else entry


def scaffolding(paths):
    """The scaffolding workflow's own files: its positive patterns, without its workflow file."""
    return [p for p in paths["scaffolding"] if not p.startswith("!") and p != ".github/workflows/scaffolding.yml"]


class TriggerPaths(unittest.TestCase):
    def setUp(self):
        self.paths = g.load_paths(WF)
        self.shared = scaffolding(self.paths)

    def covered(self, component, entry):
        return g.path_matches(sample(entry), g.compile_paths(self.paths[component]))

    def test_every_always_entry_starts_its_workflow(self):
        checked = 0
        for component, scripts in SCRIPTS.items():
            for script in scripts:
                always = literal(script, "ALWAYS")
                self.assertIsInstance(always, list, script)
                for entry in always:
                    checked += 1
                    if entry in self.shared:
                        continue  # scaffolding: the scaffolding workflow runs on it (pinned below)
                    self.assertTrue(self.covered(component, entry), f"{script}: {entry!r} is not in {component}'s paths")
        self.assertGreaterEqual(checked, 30)

    def test_every_contract_core_reads_starts_core_and_the_tests_exist(self):
        reads = literal("core/scripts/mutation.py", "CONTRACT_READS")
        self.assertIsInstance(reads, dict)
        self.assertGreaterEqual(len(reads), 6)
        for prefix, tests in reads.items():
            self.assertTrue(prefix.startswith("contracts/") and prefix.endswith("/"), prefix)
            self.assertTrue(os.path.isdir(os.path.join(ROOT, prefix)), prefix)
            self.assertTrue(self.covered("core", prefix), f"{prefix} is not in core's paths")
            for t in tests:
                self.assertTrue(os.path.isfile(os.path.join(ROOT, "core", t)), t)
                with open(os.path.join(ROOT, "core", t), encoding="utf-8") as f:
                    self.assertIn(prefix.split("/", 1)[1].rstrip("/").split("/")[0], f.read(), (t, prefix))

    def test_every_contract_a_core_test_reads_has_a_reads_entry(self):
        reads = literal("core/scripts/mutation.py", "CONTRACT_READS")
        seen = 0
        for name in sorted(os.listdir(os.path.join(ROOT, "core", "tests"))):
            if not name.endswith(".py"):
                continue
            for prefix, path in contract_reads(os.path.join("core", "tests", name)):
                seen += 1
                self.assertIn(prefix, reads, f"core/tests/{name} reads {path}; CONTRACT_READS has no {prefix}")
                self.assertIn(f"tests/{name}", reads[prefix], f"core/tests/{name} reads {path} but is not among its readers")
        self.assertGreaterEqual(seen, 8)

    def test_no_python_component_selects_everything_on_any_contract(self):
        for component, scripts in SCRIPTS.items():
            for script in scripts:
                self.assertNotIn("contracts/", literal(script, "ALWAYS"), f"{script} still names the whole contracts tree")

    def test_a_contract_core_reads_plans_core_and_one_it_does_not_plans_no_core(self):
        self.assertIn("core", g.components_for(["contracts/endpoint-discovery/v1/fixtures/wire.json"], self.paths))
        self.assertIn("core", g.components_for(["contracts/device-management/v1/profile.json"], self.paths))
        self.assertNotIn("core", g.components_for(["contracts/raw-capture/v1/fixtures/a.json"], self.paths))
        self.assertNotIn("core", g.components_for(["contracts/endpoint-discovery/v1/README.md"], self.paths))
        # the contracts component itself still runs on any of them
        self.assertIn("contracts", g.components_for(["contracts/raw-capture/v1/fixtures/a.json"], self.paths))


class Scaffolding(unittest.TestCase):
    """Issue #342: a scaffolding change runs the scaffolding workflow and one representative component, not all."""

    def setUp(self):
        self.paths = g.load_paths(WF)
        self.shared = scaffolding(self.paths)

    def test_the_scaffolding_list(self):
        self.assertEqual(sorted(self.shared), sorted([
            "Makefile", "ruff.toml", "requirements-ruff.lock",
            "scripts/mutation_select.py", "scripts/test_mutation_select.py",
            "scripts/mutation_run.py", "scripts/test_mutation_run.py",
            "scripts/guarded_mutation.py", "scripts/test_guarded_mutation.py",
            ".github/ci/guarded-mutation/**", ".github/ci/guarded-mutation-baseline.txt",
            "scripts/ci_main_scope.py", "scripts/test_ci_main_scope.py",
            "scripts/schedule_moved.py", "scripts/test_schedule_moved.py",
            "scripts/release_next.py", "scripts/test_release_next.py",
            "core/scripts/mutation_cov.py", "core/scripts/test_mutation_cov.py"]))
        for f in self.shared:
            there = os.path.isdir if f.endswith("/**") else os.path.isfile
            self.assertTrue(there(os.path.join(ROOT, f.removesuffix("/**"))), f)

    def test_a_guarded_list_starts_scaffolding_alone(self):
        lists = [f for f in os.listdir(os.path.join(ROOT, ".github/ci/guarded-mutation")) if f.endswith(".yml")]
        moved = [s for scripts in SCRIPTS.values() for s in scripts if s.endswith("/mutation.json")]
        self.assertGreaterEqual(len(lists) + len(moved), 10)
        for f in lists:
            self.assertEqual(g.components_for([f".github/ci/guarded-mutation/{f}"], self.paths), {"scaffolding"}, f)
        for f in moved:
            self.assertEqual(g.components_for([f], self.paths), {f.split("/")[0]}, f)

    def test_a_ruff_only_change_starts_scaffolding_and_one_component(self):
        self.assertEqual(g.components_for(["ruff.toml"], self.paths), {"scaffolding", REPRESENTATIVE})
        self.assertEqual(g.components_for(["Makefile", "requirements-ruff.lock"], self.paths), {"scaffolding", REPRESENTATIVE})

    def test_every_scaffolding_file_starts_scaffolding_and_at_most_its_owner_and_the_representative(self):
        for f in self.shared:
            hit = g.components_for([f], self.paths)
            self.assertIn("scaffolding", hit, f)
            allowed = {"scaffolding", REPRESENTATIVE} | ({"core"} if f.startswith("core/") else set())
            self.assertLessEqual(hit, allowed, f)

    def test_the_representative_lists_the_shared_files_and_no_other_component_does(self):
        for f in REPRESENTATIVE_SHARED:
            self.assertIn(f, self.shared, f)
            self.assertIn(f, self.paths[REPRESENTATIVE], f)
        for component, pats in self.paths.items():
            if component in ("scaffolding", REPRESENTATIVE):
                continue
            listed = [p for p in pats if p in self.shared]
            self.assertEqual(listed, [], f"{component} lists scaffolding files {listed}")

    def test_the_scaffolding_job_runs_each_listed_test_and_checks_every_guarded_list(self):
        with open(os.path.join(WF, "scaffolding.yml"), encoding="utf-8") as f:
            text = f.read()
        tests = [f for f in self.shared if os.path.basename(f).startswith("test_")]
        # core/scripts/mutation_cov.py is imported by connector's and reader-backend's mutation scripts too, and those two
        # workflows no longer start on it: their narrowing tests run in the scaffolding job instead.
        tests += ["connector/scripts/test_mutation_narrow.py", "reader-backend/scripts/test_mutation_narrow.py"]
        self.assertGreaterEqual(len(tests), 7)
        step = re.search(r"- name: The scaffolding's own unit tests\n(.*?)(?=\n      - name:)", text, re.S)
        self.assertIsNotNone(step, "scaffolding.yml has no unit-test step")
        for t in tests:
            self.assertIn(t, step.group(1), f"scaffolding.yml's unit-test step does not run {t}")
        self.assertIn("python3 scripts/guarded_mutation.py check\n", text)
        self.assertIn("ruff check --config ruff.toml core capture coverage processing connector reader-backend", text)


if __name__ == "__main__":
    unittest.main()
