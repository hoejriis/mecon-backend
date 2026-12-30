#!/usr/bin/env python3
"""Runs the mutants of one component (Issue #402): python scripts/mutation_run.py <component> [ids...] [options]

A mutant is a small break of the source that the component's tests must notice. There are two kinds:

- hand-written, in <component>/mutation.json, only for guarded code: security and authentication, authority, destructive or
  irreversible logic, and the regression tests of fixed bugs. A survivor fails the run.
- generated here from the source, for everything else: a comparison, `and`/`or`, `not`, a returned True or False, `+=`, or a
  call that is left out. They are never committed. A survivor is listed and fails nothing: some generated mutants change
  nothing a test could see.

What runs:
  no option           every mutant
  ids...              those
  --ci                what the workflows run: with MUTATION_BASE as below; without it (a scheduled or manual run, the full-ci
                      label) every hand-written mutant and the night's share of the generated ones, so that a job's size is known
  MUTATION_BASE=<c>   (a pull request or push) the hand-written mutants the change since <c> touches (scripts/mutation_select.py:
                      their lines, their own entries, the tests, fixtures and settings under `always`), and at most
                      GENERATED_MAX of the generated ones on changed lines, drawn by the head commit
  --count             prints how many would run, and runs none
  --list              prints their ids and descriptions
  --check             the data file is sound and every pattern occurs exactly once; needs no installed package

A control run of the unmutated tree comes first and must pass. A mutated file is restored, and compared, whatever happens.
A mutant is killed only by a named failing test: a hang, a crash or a collection error is no verdict, and for a
hand-written mutant that fails the run. MUTATION_TIMEOUT_S raises the limit of one run of the tests; under a mutant the limit
is at most HANG_FACTOR times what the control run took, so a hang does not use up a job. MUTATION_SHARD=i/n runs part i of n.
With `narrow` in the data file a mutant runs only the tests that reach its lines, as the control run recorded them
(core/scripts/mutation_cov.py). A hand-written one that survives those runs the whole suite before it counts; a generated
one does not, and one that no test is recorded to reach is listed without a run.
mutation.json: `src` and `tests` (pytest arguments), `always`, optionally `narrow`,
and `groups` of {group, reason, mutants}, optionally with `tests`, the pytest arguments its mutants run in place of the
suite (their own control run comes first), and `nights`, over how many nights the generated ones are spread (7).
`kind: vitest` is a TypeScript component: its scripts/mutants_ts.mjs generates its mutants, and `narrow` runs the test files
that import the changed file. `kind: node` is the contracts' JavaScript, run with node's own test runner: every group names its
`tests`, files that run one after another, and may name what those tests `reads`; nothing is generated. A mutant is {id, breaks, file, edits: [[old, new] or [old, new, other file]]}.
"""
import argparse
import ast
import contextlib
import hashlib
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time

sys.path[:0] = [str(pathlib.Path(__file__).resolve().parent), str(pathlib.Path(__file__).resolve().parents[1] / "core" / "scripts")]
import guarded_mutation  # noqa: E402
import mutation_cov  # noqa: E402
import mutation_select  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[1]
NIGHTS = 7
GENERATED_MAX = 20
TIMEOUT_FLOOR_S = 120
HANG_FACTOR = 4
ID = re.compile(r"[a-z][a-z0-9-]*")  # never a generated one, which holds a colon
REASON = re.compile(r"(rule of AGENTS\.md|security|auth|authority|destructive|irreversible|regression of Issue #\d+)\b.*: \S")


class DataError(Exception):
    """A data file or a mutant that is not what it says."""


# ---- the generated mutants ----

COMPARE = {ast.Lt: "<=", ast.LtE: "<", ast.Gt: ">=", ast.GtE: ">", ast.Eq: "!=", ast.NotEq: "==", ast.Is: "is not",
           ast.IsNot: "is", ast.In: "not in", ast.NotIn: "in"}
SYMBOL = {ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">=", ast.Eq: "==", ast.NotEq: "!=", ast.Is: "is",
          ast.IsNot: r"is\s+not", ast.In: "in", ast.NotIn: r"not\s+in"}
QUIET = re.compile(r"(^|[._])(log|logger|print)([._]|$)", re.I)  # a call only a reader of the log would miss


class _Finder(ast.NodeVisitor):
    def __init__(self, text: str):
        self.raw = text.encode("utf-8")
        self.starts = [0]
        for line in self.raw.splitlines(keepends=True):
            self.starts.append(self.starts[-1] + len(line))
        self.scope: list[str] = []
        self.found: list[tuple[str, str, int, int, bytes, int, int]] = []  # scope, operator, start, end, new, first, last

    def at(self, line: int, col: int) -> int:
        return self.starts[line - 1] + col

    def span(self, node: ast.AST) -> tuple[int, int]:
        return self.at(node.lineno, node.col_offset), self.at(node.end_lineno, node.end_col_offset)

    def add(self, op: str, node: ast.AST, start: int, end: int, new: str) -> None:
        self.found.append((".".join(self.scope), op, start, end, new.encode(), node.lineno, node.end_lineno))

    def between(self, op: str, node: ast.AST, left: ast.AST, right: ast.AST, old: str, new: str) -> None:
        """Replaces the operator that stands between two operands."""
        start, end = self.span(left)[1], self.span(right)[0]
        gap = self.raw[start:end].decode("utf-8")
        hits = list(re.finditer(rf"(?<![\w<>=!]){old}(?![\w<>=!])", gap))
        if len(hits) == 1:  # a comment between them that holds the operator too: not worth telling apart
            self.add(op, node, start + len(gap[:hits[0].start()].encode()), start + len(gap[:hits[0].end()].encode()), new)

    def _named(self, node) -> None:
        self.scope.append(node.name)
        self.generic_visit(node)
        self.scope.pop()

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = _named

    def visit_If(self, node: ast.If) -> None:
        if not (isinstance(node.test, ast.Compare) and isinstance(node.test.left, ast.Name) and node.test.left.id == "__name__"):
            self.generic_visit(node)

    def visit_JoinedStr(self, node: ast.JoinedStr) -> None:
        """Message text: the positions inside an f-string are not reliable, and nothing is decided there."""

    def visit_Compare(self, node: ast.Compare) -> None:
        if len(node.ops) == 1 and type(node.ops[0]) in COMPARE:
            kind = type(node.ops[0])
            self.between("compare", node, node.left, node.comparators[0], SYMBOL[kind], COMPARE[kind])
        self.generic_visit(node)

    def visit_BoolOp(self, node: ast.BoolOp) -> None:
        old, new = ("and", "or") if isinstance(node.op, ast.And) else ("or", "and")
        self.between("logic", node, node.values[0], node.values[1], old, new)
        self.generic_visit(node)

    def visit_UnaryOp(self, node: ast.UnaryOp) -> None:
        if isinstance(node.op, ast.Not):
            start = self.span(node)[0]
            self.add("not", node, start, start + 3, "")
        self.generic_visit(node)

    def visit_Return(self, node: ast.Return) -> None:
        if isinstance(node.value, ast.Constant) and isinstance(node.value.value, bool):
            self.add("return", node, *self.span(node.value), str(not node.value.value))
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        if isinstance(node.op, ast.Add):
            self.between("add", node, node.target, node.value, r"\+=", "-=")
        self.generic_visit(node)

    def visit_Expr(self, node: ast.Expr) -> None:
        if isinstance(node.value, ast.Call):
            if QUIET.search(ast.unparse(node.value.func)):
                return
            self.add("call", node, *self.span(node), "pass")
        self.generic_visit(node)


def generated(src: pathlib.Path) -> list[dict]:
    """Every generated mutant of the sources, in a stable order. An id names its function, so an edit elsewhere keeps it."""
    out = []
    for path in sorted(src.rglob("*.py")):
        text = path.read_text("utf-8")
        finder = _Finder(text)
        finder.visit(ast.parse(text))
        rel, seen = path.relative_to(src).as_posix(), {}
        for scope, op, start, end, new, first, last in sorted(finder.found, key=lambda f: (f[2], f[3])):
            base = f"{rel.removesuffix('.py').replace('/', '.')}{'.' if scope else ''}{scope}:{op}"
            seen[base] = seen.get(base, 0) + 1
            mutated = (finder.raw[:start] + new + finder.raw[end:]).decode("utf-8")
            try:
                ast.parse(mutated)
            except SyntaxError:
                continue
            old = " ".join(finder.raw[start:end].decode("utf-8").split())
            out.append({"id": f"{base}:{seen[base]}", "breaks": f"line {first}: {old[:60]!r} becomes {new.decode()!r}",
                        "file": rel, "lines": (first, last), "text": mutated})
    return out


# ---- the hand-written mutants ----

class Component:
    def __init__(self, name: str, repo: pathlib.Path = REPO):
        self.name, self.repo, self.root = name, repo, repo / name
        self.data_path = self.root / "mutation.json"
        try:
            self.data = json.loads(self.data_path.read_text("utf-8"))
        except (OSError, ValueError) as e:
            raise DataError(f"{name}/mutation.json: {e}") from None
        self.src = self.root / self.data["src"]
        self.control_s: float | None = None  # what the control run took, once it has run
        self.hand = [m | {"tests": g["tests"]} if "tests" in g else m for g in self.data["groups"] for m in g["mutants"]]
        self.nights = self.data.get("nights", NIGHTS)
        self.generated = self.generate()

    def generate(self) -> list[dict]:
        return generated(self.src)

    def texts(self, m: dict) -> dict[pathlib.Path, str]:
        """The changed files of a mutant, as they read with it."""
        if "text" in m:
            return {self.src / m["file"]: m["text"]}
        if "splice" in m:
            start, end, new = m["splice"]
            raw = (self.src / m["file"]).read_bytes()
            return {self.src / m["file"]: (raw[:start] + new.encode() + raw[end:]).decode("utf-8")}
        out: dict[pathlib.Path, str] = {}
        for old, new, *other in m["edits"]:
            path = self.src / (other[0] if other else m["file"])
            text = out[path] if path in out else path.read_text("utf-8")
            if (n := text.count(old)) != 1:
                raise DataError(f"{m['id']}: the text to replace occurs {n} times in {path.name}, expected once: {old[:60]!r}")
            if old == new:
                raise DataError(f"{m['id']}: an edit changes nothing")
            out[path] = text.replace(old, new)
        return out

    def check(self) -> list[str]:
        problems, seen = [], set()
        for g in self.data["groups"]:
            if not REASON.match(g.get("reason", "")):
                problems.append(f"{g.get('group', '?')}: the reason does not start with why the code is guarded")
        for m in self.hand:
            if not ID.fullmatch(m["id"]) or m["id"] in seen:
                problems.append(f"{m['id']}: not lower-case letters, digits and hyphens, or used twice")
            seen.add(m["id"])
            try:
                self.texts(m)
            except (DataError, OSError) as e:
                problems.append(str(e))
        return problems

    # ---- what a change selects ----

    def spans(self, m: dict) -> list[tuple[str, str]]:
        return [(self.path_of(e[2] if len(e) == 3 else m["file"]), e[0]) for e in m["edits"]]

    def path_of(self, file: str) -> str:
        """A mutant's file, from the repository's root; it may lie outside the source directory (../../scripts/x.py)."""
        return pathlib.Path(os.path.normpath(self.src / file)).relative_to(self.repo).as_posix()

    def git(self, *args: str) -> str | None:
        r = subprocess.run(["git", *args], cwd=self.repo, capture_output=True, text=True)
        return r.stdout if r.returncode == 0 else None

    def always(self, changed: dict) -> list[str]:
        """More paths whose change selects every hand-written mutant."""
        return ["core/scripts/mutation_cov.py"] if self.data.get("narrow") else []

    def changed(self, base: str, log=print) -> list[dict]:
        base = mutation_select.merge_base(base, log)  # what the base branch gained meanwhile selects nothing (Issue #315)
        diff = self.git("diff", "--unified=0", "--no-renames", "--no-color", base, "HEAD")
        if diff is None:
            log(f"cannot diff against {base}: every hand-written mutant runs, and the night's share of the generated ones")
            return self.nightly(guarded_mutation.night_of(time.time()), log)
        lines = mutation_select.parse_diff(diff)
        always = [*self.data["always"], "scripts/mutation_run.py", "scripts/mutation_select.py", *self.always(lines)]

        def content(path):
            p = self.repo / path
            return p.read_text("utf-8") if p.is_file() else None

        hand, why = mutation_select.select_from(self.hand, lines, self.spans, content, always)
        own = {m["id"] for g in self.data["groups"] for m in g["mutants"]
               if any(f"{self.name}/{f}" in lines for f in [*g.get("tests", []), *g.get("reads", [])])}
        if own:  # a group's own test file, or a file those tests read, changed: its mutants, and no other group's
            keep = own | {m["id"] for m in hand}
            hand = [m for m in self.hand if m["id"] in keep]
        entry = self.data_path.relative_to(self.repo).as_posix()
        if entry in lines and len(hand) < len(self.hand):
            before = json.loads(self.git("show", f"{base}:{entry}") or '{"groups": []}')
            old = {m["id"]: m for g in before["groups"] for m in g["mutants"]}
            keep = {m["id"] for m in hand} | {m["id"] for m in self.hand if old.get(m["id"]) != {k: v for k, v in m.items() if k != "tests"}}
            hand = [m for m in self.hand if m["id"] in keep]

        def touched(m):
            at = lines.get(self.path_of(m["file"]))
            return at == "all" or any(a <= m["lines"][1] and b >= m["lines"][0] for a, b in at or ())

        near = [m for m in self.generated if touched(m)]
        head = (self.git("rev-parse", "HEAD") or "").strip()
        drawn = {m["id"] for m in sorted(near, key=lambda m: hashlib.sha256(f"{head} {m['id']}".encode()).digest())[:GENERATED_MAX]}
        log(f"since {base[:12]}: {len(hand)} of {len(self.hand)} hand-written ({why}), {len(drawn)} of the {len(near)} "
            f"generated on changed lines")
        return hand + [m for m in near if m["id"] in drawn]

    def nightly(self, night: int, log=print) -> list[dict]:
        part = self.generated[night % self.nights::self.nights]
        log(f"night {night % self.nights + 1}/{self.nights}: {len(self.hand)} hand-written and {len(part)} of {len(self.generated)} generated")
        return self.hand + part

    # ---- running ----

    def tests(self, only: list[str] | None = None) -> tuple[int, str]:
        limit = self.limit()
        try:
            p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", *(only or self.data["tests"])],
                               cwd=self.root, capture_output=True, text=True, timeout=limit,
                               env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
        except subprocess.TimeoutExpired:
            return 124, "timeout: the suite hung under this mutant"
        return p.returncode, p.stdout + p.stderr

    def limit(self) -> int:
        most = max(TIMEOUT_FLOOR_S, int(os.environ.get("MUTATION_TIMEOUT_S") or 0))
        return most if self.control_s is None else min(most, max(TIMEOUT_FLOOR_S, int(HANG_FACTOR * self.control_s)))

    def control(self) -> tuple[int, str, dict | None]:
        """The run of the unmutated tree: (return code, output, the map of which tests reach which lines, or None)."""
        if not self.data.get("narrow"):
            return *self.tests(), None
        with tempfile.TemporaryDirectory() as tmp:
            rc, out, cmap, why = mutation_cov.control_run(self.root, self.src, self.data["tests"], self.limit(), tmp)
        if rc == 0 and cmap is None:
            print(f"every mutant runs the whole suite ({why})")
        return rc, out, cmap

    def reaching(self, m: dict, cmap: dict | None) -> list[str] | None:
        """The tests that reach every place the mutant changes, or None when one is not on the map."""
        places = []
        for file, (first, last) in [(m["file"], m["lines"])] if "lines" in m else [
                (e[2] if len(e) == 3 else m["file"], mutation_cov.locate((self.src / (e[2] if len(e) == 3 else m["file"])).read_text("utf-8"), e[0]))
                for e in m["edits"]]:
            look = mutation_cov.statement_lines((self.src / file).read_text("utf-8"), first, last)
            places.append((mutation_cov.rel_key(file), first, last, look))
        return mutation_cov.select_tests(cmap, places)[0]

    def judge(self, m: dict, cmap: dict | None) -> tuple[str, str]:
        """("killed" | "survived" | "no verdict", by what)."""
        own = m.get("tests")
        only = own or (self.reaching(m, cmap) if cmap else None)  # read before any edit is made
        advisory = cmap and "lines" in m
        if advisory and not only:
            return "survived", "no test is recorded to reach it"
        texts = self.texts(m)
        backups = {p: p.read_bytes() for p in texts}
        try:
            for path, text in texts.items():
                path.write_text(text, "utf-8")
            rc, out = self.tests(only)
            if rc == 0 and only and not own and not advisory:
                rc, out = self.tests()
        finally:
            for path, raw in backups.items():
                path.write_bytes(raw)
                if path.read_bytes() != raw:
                    raise SystemExit(f"{m['id']}: {path} was not restored")
        if rc == 0:
            return "survived", ""
        failed = [line.split(" - ")[0] for line in out.splitlines() if line.startswith("FAILED ")]
        if rc == 124 or not failed:
            return "no verdict", (out.strip().splitlines() or [""])[-1][:200] or f"exit code {rc}"
        return "killed", failed[0]

    def run(self, todo: list[dict]) -> int:
        if not todo:
            print("no mutant selected: nothing to run")
            return 0
        started = time.monotonic()
        rc, out, cmap = self.control()
        took = time.monotonic() - started
        if rc != 0:
            print("control run FAILED; no mutant was tried\n" + out[-3000:])
            return 2
        for own in {tuple(m["tests"]) for m in todo if "tests" in m} - {tuple(self.data["tests"])}:
            rc, out = self.tests(list(own))
            if rc != 0:
                print(f"control run FAILED on {' '.join(own)}; no mutant was tried\n" + out[-3000:])
                return 2
        self.control_s = took
        hand = {m["id"] for m in self.hand}
        survived, unnoticed, unclear = [], [], []
        for m in todo:
            verdict, by = self.judge(m, cmap)
            if verdict == "killed":
                print(f"killed   {m['id']}: {m['breaks']}\n         by {by}", flush=True)
            elif verdict == "no verdict":
                if m["id"] in hand:
                    unclear.append(m["id"])
                print(f"{m['id']}: NO VERDICT: {m['breaks']}\n         {by}", flush=True)
            elif m["id"] in hand:
                survived.append(m["id"])
                print(f"SURVIVED {m['id']}: {m['breaks']}", flush=True)
            else:
                unnoticed.append(m)
                print(f"unnoticed {m['id']}: {m['breaks']}{f' ({by})' if by else ''}", flush=True)
        self.control_s = None
        if self.tests()[0] != 0:
            print("control run FAILED after the mutants; the tree was restored, so the tests are not steady")
            return 2
        if unnoticed:
            print(f"advisory: {len(unnoticed)} generated mutant(s) went unnoticed: {' '.join(m['id'] for m in unnoticed)}")
        if unclear:
            print(f"no named failing test for: {' '.join(unclear)}")
        if survived:
            print(f"{len(survived)} mutant(s) survived: {' '.join(survived)}")
        if survived or unclear:
            return 1
        print(f"{len(todo)} mutants run, no hand-written one survived")
        return 0


class VitestComponent(Component):
    """A TypeScript component whose tests vitest runs."""

    def generate(self) -> list[dict]:
        p = subprocess.run(["node", "scripts/mutants_ts.mjs", str(self.src)], cwd=self.root, capture_output=True, text=True)
        if p.returncode != 0:
            raise DataError(f"{self.name}: no generated mutants; run npm ci there first\n{p.stderr.strip()[-500:]}")
        out, seen = [], {}
        for f in json.loads(p.stdout):
            base = f"{f['file']}{'#' if f['scope'] else ''}{f['scope']}:{f['op']}"
            seen[base] = seen.get(base, 0) + 1
            old = " ".join((self.src / f["file"]).read_bytes()[f["start"]:f["end"]].decode("utf-8").split())
            out.append({"id": f"{base}:{seen[base]}", "breaks": f"line {f['first']}: {old[:60]!r} becomes {f['new']!r}",
                        "file": f["file"], "lines": (f["first"], f["last"]), "splice": (f["start"], f["end"], f["new"])})
        return out

    def tests(self, only: list[str] | None = None) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            report = pathlib.Path(tmp) / "report.json"
            p = subprocess.Popen(["npx", "vitest", *(only or ["run", *self.data["tests"]]), "--bail=1", "--passWithNoTests",
                                  "--reporter=json", f"--outputFile={report}"], cwd=self.root, text=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True,
                                 env=dict(os.environ, CI="1"))
            try:
                err = p.communicate(timeout=self.limit())[1]
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)  # vitest's workers too
                p.communicate()
                return 124, "timeout: the suite hung under this mutant"
            try:
                files = json.loads(report.read_text("utf-8"))["testResults"]
            except (OSError, ValueError, KeyError):
                return p.returncode or 1, f"{err[-2000:]}\nno readable vitest report"
        failed = [f"FAILED {os.path.relpath(f['name'], self.root)} > {a['fullName']}"
                  for f in files for a in f["assertionResults"] if a["status"] == "failed"]
        return p.returncode, "\n".join([err[-2000:], *failed])

    def always(self, changed: dict) -> list[str]:
        # the tests lie beside the sources; a deleted one counts too
        return [f"{self.name}/scripts/mutants_ts.mjs", *(p for p in changed if p.startswith(f"{self.name}/") and re.search(r"\.test\.tsx?$", p))]

    def control(self) -> tuple[int, str, dict | None]:
        return *self.tests(), {"by": "import"} if self.data.get("narrow") else None

    def reaching(self, m: dict, cmap: dict | None) -> list[str] | None:
        files = {e[2] if len(e) == 3 else m["file"] for e in m.get("edits", [])} or {m["file"]}
        if any(not f.endswith((".ts", ".tsx")) for f in files):
            return None  # a style sheet or the service worker: tests read those from disk, so no import shows them
        return ["related", "--run", *(os.path.relpath(self.src / f, self.root) for f in sorted(files))]


class NodeComponent(Component):
    """JavaScript whose tests `node <file>` runs: a check file per group, and no generated mutants."""

    def generate(self) -> list[dict]:
        return []

    def check(self) -> list[str]:
        return super().check() + [f"{g['group']}: a group of this kind names its tests" for g in self.data["groups"] if not g.get("tests")]

    def run(self, todo: list[dict]) -> int:
        self.data["tests"] = sorted({t for m in todo for t in m["tests"]})  # the control runs cover what these mutants need
        return super().run(todo)

    def tests(self, only: list[str] | None = None) -> tuple[int, str]:
        for file in only or self.data["tests"]:
            rc, out = self.one(file)
            if rc != 0:
                return rc, out
        return 0, ""

    def one(self, file: str) -> tuple[int, str]:
        """Runs one test file up to its first failing test. Not through `node --test`: that reports a file that cannot be
        loaded as a failed test of the file's name, which is no kill."""
        env = {k: v for k, v in os.environ.items() if k != "NODE_TEST_CONTEXT"}
        p = subprocess.Popen(["node", "--test-reporter=tap", file], cwd=self.root, text=True, env=env, start_new_session=True,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        hung, out, failed = threading.Event(), [], None

        def stop():
            with contextlib.suppress(ProcessLookupError):
                os.killpg(p.pid, signal.SIGKILL)

        def give_up():
            hung.set()
            stop()

        timer = threading.Timer(self.limit(), give_up)
        timer.start()
        try:
            for line in p.stdout:
                out.append(line)
                if hit := re.match(r"\s*not ok \d+ - (.+)", line):
                    failed = hit[1].strip()
                    break
        finally:
            timer.cancel()
            if failed:
                stop()
            rc = p.wait()
            p.stdout.close()
        if failed:
            return 1, f"{''.join(out)[-2000:]}\nFAILED {file} > {failed}"
        if hung.is_set():
            return 124, "timeout: the suite hung under this mutant"
        return rc, "".join(out)[-3000:]


KINDS = {"vitest": VitestComponent, "node": NodeComponent}


def component(name: str, repo: pathlib.Path = REPO) -> Component:
    try:
        kind = json.loads((repo / name / "mutation.json").read_text("utf-8")).get("kind")
    except (OSError, ValueError) as e:
        raise DataError(f"{name}/mutation.json: {e}") from None
    return KINDS.get(kind, Component)(name, repo)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("component")
    ap.add_argument("ids", nargs="*")
    for flag in ("ci", "count", "list", "check"):
        ap.add_argument(f"--{flag}", action="store_true")
    a = ap.parse_args(argv)
    try:
        c = component(a.component, REPO)
        problems = c.check()
    except DataError as e:
        print(e)
        return 2
    if problems or a.check:
        print("\n".join([*problems, f"{a.component}: {len(c.hand)} hand-written, {len(c.generated)} generated, {len(problems)} problem(s)"]))
        return 1 if problems else 0
    base = (os.environ.get("MUTATION_BASE") or "").strip()
    if a.ids:
        todo = [m for m in c.hand + c.generated if m["id"] in a.ids]
        if missing := set(a.ids) - {m["id"] for m in todo}:
            print(f"no such mutant: {' '.join(sorted(missing))}")
            return 2
    elif base:
        todo = c.changed(base)
    else:
        todo = c.nightly(guarded_mutation.night_of(time.time())) if a.ci else c.hand + c.generated
    if shard := os.environ.get("MUTATION_SHARD"):
        todo, err = mutation_select.shard_of(todo, shard)
        if err:
            print(err)
            return 2
        print(f"shard {shard}: {len(todo)} mutants")
    if a.list:
        print("\n".join(f"{m['id']}: {m['breaks']}" for m in todo))
    elif a.count:
        mutation_select.report_count(len(todo))
    else:
        return c.run(todo)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
