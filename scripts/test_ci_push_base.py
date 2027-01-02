"""Tests for scripts/ci_push_base.py (Issue #396): a train candidate diffs against the main commit it was built on."""
import contextlib
import io
import os
import re
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_push_base as pb  # noqa: E402

A = "a" * 40
B = "b" * 40


def out(argv, env, run):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
        pb.main(argv, env, run)
    return buf.getvalue().strip()


def fake(message="", merge_base=B, on_main=(A,)):
    """A git stand-in: `merge-base --is-ancestor x y` is true only for x in on_main."""
    calls = []

    def run(*args):
        calls.append(args)
        if args[:1] == ("log",):
            return message
        if args[:1] == ("fetch",):
            return ""
        if args[:2] == ("merge-base", "--is-ancestor"):
            if args[2] in on_main:
                return ""
            raise subprocess.CalledProcessError(1, args)
        if args[:1] == ("merge-base",):
            return merge_base
        raise AssertionError(args)
    run.calls = calls
    return run


class Base(unittest.TestCase):
    def test_main_push_uses_before(self):
        self.assertEqual(out([A], {"GITHUB_REF": "refs/heads/main"}, fake()), A)

    def test_zero_or_empty_before_gives_no_base(self):
        for before in ("0" * 40, "", "0"):
            self.assertEqual(out([before], {"GITHUB_REF": "refs/heads/main"}, fake()), "")
        self.assertEqual(out([], {"GITHUB_REF": "refs/heads/main"}, fake()), "")

    def test_train_reads_the_trailer_first(self):
        run = fake(f"Batch 7\n\nTrain-Base: {A}\n")
        self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/7-1"}, run), A)
        self.assertNotIn(("merge-base", "HEAD", "FETCH_HEAD"), run.calls)

    def test_train_without_trailer_takes_the_merge_base_with_main(self):
        run = fake("Batch 7\n")
        self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/7-1"}, run), B)
        self.assertEqual([c[0] for c in run.calls], ["fetch", "log", "merge-base"])

    def test_the_last_trailer_wins_over_one_quoted_in_a_squashed_message(self):
        """The train appends its line, so a PR message carrying its own Train-Base line must not decide the base."""
        c = "c" * 40
        run = fake(f"PR a (#1)\n\nTrain-Base: {c}\n\nTrain-Base: {A}\n", on_main=(A, c))
        self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/7-1"}, run), A)

    def test_a_trailer_not_on_main_falls_back_to_the_merge_base(self):
        c = "c" * 40
        run = fake(f"Batch 7\n\nTrain-Base: {c}\n")
        self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/7-1"}, run), B)
        self.assertIn(("merge-base", "--is-ancestor", c, "FETCH_HEAD"), run.calls)

    def test_train_ignores_before_even_when_set(self):
        self.assertEqual(out([A], {"GITHUB_REF": "refs/heads/train/7-2"}, fake("x", B)), B)

    def test_a_malformed_trailer_or_merge_base_gives_no_base(self):
        self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, fake("Train-Base: abc\n", "not-a-sha")), "")

    def test_an_error_gives_no_base(self):
        def broken(*args):
            raise subprocess.CalledProcessError(128, args)
        self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, broken), "")

    def test_a_branch_named_like_train_elsewhere_is_not_a_train(self):
        self.assertEqual(out([A], {"GITHUB_REF": "refs/heads/feature/train/x"}, fake()), A)


class RealGit(unittest.TestCase):
    """The merge-base path against a real repository: main, then two squashed PRs on a train branch."""

    def test_merge_base_of_a_candidate(self):
        with tempfile.TemporaryDirectory() as d:
            origin, work = os.path.join(d, "origin"), os.path.join(d, "work")
            g = lambda cwd, *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a],  # noqa: E731
                                               cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()
            os.mkdir(origin)
            g(origin, "init", "-q", "-b", "main")
            g(origin, "commit", "-q", "--allow-empty", "-m", "zero")
            older = g(origin, "rev-parse", "HEAD")
            g(origin, "commit", "-q", "--allow-empty", "-m", "one")
            tip = g(origin, "rev-parse", "HEAD")
            g(d, "clone", "-q", origin, work)
            g(work, "checkout", "-q", "-b", "train/1")
            g(work, "commit", "-q", "--allow-empty", "-m", "PR a (#1)")
            g(work, "commit", "-q", "--allow-empty", "-m", "PR b (#2)")
            cwd = os.getcwd()
            try:
                os.chdir(work)
                self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, pb.git), tip)
                # A trailer naming main's commit is taken; one naming a commit off main, or no commit at all, is not.
                g(work, "commit", "-q", "--allow-empty", "-m", f"Batch\n\nTrain-Base: {older}")
                self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, pb.git), older)
                off = g(work, "rev-parse", "HEAD~1")
                g(work, "commit", "-q", "--allow-empty", "-m", f"Batch\n\nTrain-Base: {off}")
                self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, pb.git), tip)
                g(work, "commit", "-q", "--allow-empty", "-m", f"Batch\n\nTrain-Base: {'d' * 40}")
                self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, pb.git), tip)
                # main moved after the cut: a trailer naming the newer main commit is on main but not under the candidate.
                g(origin, "commit", "-q", "--allow-empty", "-m", "two")
                newer = g(origin, "rev-parse", "HEAD")
                g(work, "commit", "-q", "--allow-empty", "-m", f"Batch\n\nTrain-Base: {newer}")
                self.assertEqual(out(["0" * 40], {"GITHUB_REF": "refs/heads/train/1"}, pb.git), tip)
            finally:
                os.chdir(cwd)


class Workflows(unittest.TestCase):
    """The merge train's wiring in every component workflow and the gate (Issue #396)."""
    WF = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".github", "workflows")
    COMPONENTS = ["ci", "contracts", "core", "reader-backend", "coverage", "capture", "processing", "connector"]

    def text(self, name):
        with open(os.path.join(self.WF, f"{name}.yml"), encoding="utf-8") as f:
            return f.read()

    def test_train_pushes_start_the_components_and_the_gate(self):
        for name in self.COMPONENTS + ["gate", "scaffolding"]:
            self.assertIn("  push:\n    branches: [main, 'train/**']\n", self.text(name), name)

    def test_images_are_never_built_for_a_candidate(self):
        for name in ("images", "core-image"):
            self.assertNotIn("train/", self.text(name), name)

    def test_every_push_base_goes_through_the_helper(self):
        for name in self.COMPONENTS:
            text = self.text(name)
            self.assertNotIn('            if [ -z "$BEFORE" ] || [ "$BEFORE" = 0000000000000000000000000000000000000000 ]; then echo "no previous commit',
                             text.replace('ci_push_base.py" "$BEFORE")  # a merge-train candidate diffs against the main it was built on\n'
                                          '            if [ -z "$BEFORE" ]', "HELPER"), name)
        self.assertIn('base=$(python3 "$GITHUB_WORKSPACE/scripts/ci_push_base.py" "$BEFORE")', self.text("contracts"))
        self.assertIn('base=$(python3 "$GITHUB_WORKSPACE/scripts/ci_push_base.py" "$PUSH_BEFORE")', self.text("gate"))

    # These are one job on a pull request (Issue #401): their scope is a step of the job that tests, named here, which has
    # no `if`, so a train push runs it; the other components keep a scope job of their own.
    ONE_JOB = {"core": "test", "reader-backend": "test", "ci": "reader"}

    def scope_of(self, name, text):
        if name in self.ONE_JOB:
            return text.split("\n      - name: Scope\n        id: scope\n", 1)[1].split("\n      - ", 1)[0]
        return text.split("\n  scope:\n", 1)[1].split("\n\n  ", 1)[0]

    def test_the_switch_gives_pull_requests_the_gate_subset_and_an_na_verdict(self):
        for name in self.COMPONENTS:
            text = self.text(name)
            scope = self.scope_of(name, text)
            self.assertIn("MERGE_TRAIN: ${{ vars.MERGE_TRAIN }}", scope, name)
            self.assertIn('if [ "$MERGE_TRAIN" = on ]; then printf \'full=false\\nmutation=false\\n\'', scope, name)
            outputs = "steps.scope.outputs.mutation" if name in self.ONE_JOB else "needs.scope.outputs.mutation"
            self.assertIn(f"github.event_name == 'pull_request' && vars.MERGE_TRAIN != 'on' && ({outputs}", text, name)
            if name not in self.ONE_JOB:
                self.assertIn("startsWith(github.ref, 'refs/heads/train/')", scope, name)

    def test_a_one_job_component_runs_on_a_train_push_and_diffs_through_the_helper(self):
        for name, job in self.ONE_JOB.items():
            text = self.text(name)
            test_job = text.split(f"\n  {job}:\n", 1)[1].split("\n    steps:\n", 1)[0]
            self.assertNotIn("\n    if:", test_job, name)
            mutants = text.split("\n        id: mutants\n", 1)[1].split("\n      - ", 1)[0]
            self.assertIn('if [ "$EVENT" = push ]; then BASE=$(python3 scripts/ci_push_base.py "$BASE"); fi', mutants, name)

    def scope_script(self, name):
        """The shell of the component's Scope step, dedented."""
        text = self.text(name)
        region = self.scope_of(name, text) if name in self.ONE_JOB else text.split("\n  scope:\n", 1)[1]
        body = region.split("        run: |\n", 1)[1]
        lines = []
        for line in body.split("\n"):
            if line and not line.startswith("          "):
                break
            lines.append(line[10:])
        return "\n".join(lines)

    def run_scope(self, name, event, ref):
        """The outputs the Scope step writes for `event` on `ref`, with every helper script stubbed out."""
        with tempfile.TemporaryDirectory() as d:
            stub = os.path.join(d, "python3")
            with open(stub, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\nexit 0\n")  # the helpers write nothing: the step's own lines are what is left
            os.chmod(stub, 0o755)
            out_file = os.path.join(d, "out")
            open(out_file, "w").close()
            env = {"PATH": d + os.pathsep + os.environ.get("PATH", ""), "EVENT": event, "GITHUB_REF": ref,
                   "GITHUB_OUTPUT": out_file, "MERGE_TRAIN": "on", "WORKFLOW": name}
            subprocess.run(["bash", "-e", "-c", self.scope_script(name)], env=env, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            with open(out_file, encoding="utf-8") as f:
                return dict(l.split("=", 1) for l in f.read().split("\n") if "=" in l)

    def test_a_train_candidate_runs_the_full_set_and_no_mutants(self):
        # Owner decision 2027-01-01: mutants run nightly only for two weeks, never on a candidate (Issue #592).
        for name in self.COMPONENTS:
            self.assertEqual(self.run_scope(name, "push", "refs/heads/train/batch-1"),
                             {"full": "true", "mutation": "false"}, name)

    def test_main_pushes_and_manual_runs_keep_their_own_answer(self):
        # Only the candidate is switched off: a manual run still runs every mutant, and main keeps ci_main_scope.py.
        for name in self.COMPONENTS:
            self.assertNotIn("mutation", self.run_scope(name, "push", "refs/heads/main"), name)
            self.assertNotIn("mutation", self.run_scope(name, "workflow_dispatch", "refs/heads/main"), name)
            self.assertNotIn("mutation", self.run_scope(name, "push", "refs/heads/trainee"), name)

    def test_a_manual_run_on_a_train_branch_keeps_every_mutant(self):
        for name in self.COMPONENTS:
            self.assertNotIn("mutation", self.run_scope(name, "workflow_dispatch", "refs/heads/train/batch-1"), name)

    MAIN_PUSH = "!(github.event_name == 'push' && github.ref == 'refs/heads/main')"

    def test_no_mutant_runs_on_a_push_to_main(self):
        # With the candidate running no mutants, a survivor found on main would turn main red (Issue #592).
        for name in ("capture", "coverage", "processing"):
            text = self.text(name)
            for step in ("      - name: Which mutants run\n", "      - name: Mutation check ("):
                cond = text.split(step, 1)[1].split("        if: ", 1)[1].split("\n", 1)[0]
                self.assertIn(self.MAIN_PUSH, cond, f"{name}: {step.strip()}")
        for name in ("contracts", "connector"):
            gos = [b for b in re.split(r"\n  (?=[a-z][\w-]*:\n)", self.text(name))[1:] if b.split(":", 1)[0].endswith("-go")]
            self.assertTrue(gos, name)
            for job in gos:
                self.assertIn(self.MAIN_PUSH, job.split("    if: ", 1)[1].split("\n", 1)[0], f"{name}: {job.split(':', 1)[0]}")
        for name in self.ONE_JOB:
            mutants = self.text(name).split("\n        id: mutants\n", 1)[1].split("\n      - ", 1)[0]
            self.assertIn('if { [ "$EVENT" = push ] && [ "$GITHUB_REF" = refs/heads/main ]; }', mutants, name)


if __name__ == "__main__":
    unittest.main()
