#!/usr/bin/env python3
"""Runs the mutants of one Python component (Issue #402): python scripts/mutation_run.py <component> [ids...] [options]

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
                      label) every hand-written mutant and the night's seventh of the generated ones, so that a job's size is known
  MUTATION_BASE=<c>   (a pull request or push) the hand-written mutants the change since <c> touches (scripts/mutation_select.py:
                      their lines, their own entries, the tests, fixtures and settings under `always`), and at most
                      GENERATED_MAX of the generated ones on changed lines, drawn by the head commit
  --count             prints how many would run, and runs none
  --list              prints their ids and descriptions
  --check             the data file is sound and every pattern occurs exactly once; needs no installed package

A control run of the unmutated tree comes first and must pass. A mutated file is restored, and compared, whatever happens.
MUTATION_TIMEOUT_S raises the limit of one run of the tests. mutation.json: `src` and `tests` (pytest arguments), `always`,
and `groups` of {group, reason, mutants}; a mutant is {id, breaks, file, edits: [[old, new] or [old, new, other file]]}.
"""
import argparse
import ast
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import guarded_mutation  # noqa: E402
import mutation_select  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[1]
NIGHTS = 7
GENERATED_MAX = 20
TIMEOUT_FLOOR_S = 120
REASON = re.compile(r"(security|auth|authority|destructive|irreversible|regression of Issue #\d+)\b.*: \S")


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
        self.hand = [m for g in self.data["groups"] for m in g["mutants"]]
        self.generated = generated(self.src)

    def texts(self, m: dict) -> dict[pathlib.Path, str]:
        """The changed files of a mutant, as they read with it."""
        if "text" in m:
            return {self.src / m["file"]: m["text"]}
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
            if not re.fullmatch(r"[a-z]+\d+", m["id"]) or m["id"] in seen:
                problems.append(f"{m['id']}: not a letter-and-number id, or used twice")
            seen.add(m["id"])
            try:
                self.texts(m)
            except (DataError, OSError) as e:
                problems.append(str(e))
        return problems

    # ---- what a change selects ----

    def spans(self, m: dict) -> list[tuple[str, str]]:
        return [((self.src / (e[2] if len(e) == 3 else m["file"])).relative_to(self.repo).as_posix(), e[0]) for e in m["edits"]]

    def git(self, *args: str) -> str | None:
        r = subprocess.run(["git", *args], cwd=self.repo, capture_output=True, text=True)
        return r.stdout if r.returncode == 0 else None

    def changed(self, base: str, log=print) -> list[dict]:
        base = mutation_select.merge_base(base, log)  # what the base branch gained meanwhile selects nothing (Issue #315)
        diff = self.git("diff", "--unified=0", "--no-renames", "--no-color", base, "HEAD")
        if diff is None:
            log(f"cannot diff against {base}: every hand-written mutant runs, and the night's share of the generated ones")
            return self.nightly(guarded_mutation.night_of(time.time()), log)
        lines = mutation_select.parse_diff(diff)
        always = [*self.data["always"], "scripts/mutation_run.py", "scripts/mutation_select.py"]

        def content(path):
            p = self.repo / path
            return p.read_text("utf-8") if p.is_file() else None

        hand, why = mutation_select.select_from(self.hand, lines, self.spans, content, always)
        entry = self.data_path.relative_to(self.repo).as_posix()
        if entry in lines and len(hand) < len(self.hand):
            before = json.loads(self.git("show", f"{base}:{entry}") or '{"groups": []}')
            old = {m["id"]: m for g in before["groups"] for m in g["mutants"]}
            keep = {m["id"] for m in hand} | {m["id"] for m in self.hand if old.get(m["id"]) != m}
            hand = [m for m in self.hand if m["id"] in keep]

        def touched(m):
            at = lines.get((self.src / m["file"]).relative_to(self.repo).as_posix())
            return at == "all" or any(a <= m["lines"][1] and b >= m["lines"][0] for a, b in at or ())

        near = [m for m in self.generated if touched(m)]
        head = (self.git("rev-parse", "HEAD") or "").strip()
        drawn = {m["id"] for m in sorted(near, key=lambda m: hashlib.sha256(f"{head} {m['id']}".encode()).digest())[:GENERATED_MAX]}
        log(f"since {base[:12]}: {len(hand)} of {len(self.hand)} hand-written ({why}), {len(drawn)} of the {len(near)} "
            f"generated on changed lines")
        return hand + [m for m in near if m["id"] in drawn]

    def nightly(self, night: int, log=print) -> list[dict]:
        part = self.generated[night % NIGHTS::NIGHTS]
        log(f"night {night % NIGHTS + 1}/{NIGHTS}: {len(self.hand)} hand-written and {len(part)} of {len(self.generated)} generated")
        return self.hand + part

    # ---- running ----

    def tests(self) -> tuple[int, str]:
        limit = max(TIMEOUT_FLOOR_S, int(os.environ.get("MUTATION_TIMEOUT_S") or 0))
        try:
            p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", *self.data["tests"]],
                               cwd=self.root, capture_output=True, text=True, timeout=limit,
                               env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
        except subprocess.TimeoutExpired:
            return 124, "FAILED (timeout: the suite hung under this mutant)"
        return p.returncode, p.stdout + p.stderr

    def survives(self, m: dict) -> tuple[bool, str]:
        texts = self.texts(m)
        backups = {p: p.read_bytes() for p in texts}
        try:
            for path, text in texts.items():
                path.write_text(text, "utf-8")
            rc, out = self.tests()
        finally:
            for path, raw in backups.items():
                path.write_bytes(raw)
                if path.read_bytes() != raw:
                    raise SystemExit(f"{m['id']}: {path} was not restored")
        failed = [line for line in out.splitlines() if line.startswith(("FAILED", "ERROR"))]
        return rc == 0, failed[0].split(" - ")[0] if failed else f"exit code {rc}"

    def run(self, todo: list[dict]) -> int:
        if not todo:
            print("no mutant selected: nothing to run")
            return 0
        rc, out = self.tests()
        if rc != 0:
            print("control run FAILED; no mutant was tried\n" + out[-3000:])
            return 2
        hand = {m["id"] for m in self.hand}
        survived, unnoticed = [], []
        for m in todo:
            lives, by = self.survives(m)
            if not lives:
                print(f"killed   {m['id']}: {m['breaks']}\n         by {by}", flush=True)
            elif m["id"] in hand:
                survived.append(m["id"])
                print(f"SURVIVED {m['id']}: {m['breaks']}", flush=True)
            else:
                unnoticed.append(m)
                print(f"unnoticed {m['id']}: {m['breaks']}", flush=True)
        if self.tests()[0] != 0:
            print("control run FAILED after the mutants; the tree was restored, so the tests are not steady")
            return 2
        if unnoticed:
            print(f"advisory: {len(unnoticed)} generated mutant(s) went unnoticed: {' '.join(m['id'] for m in unnoticed)}")
        if survived:
            print(f"{len(survived)} mutant(s) survived: {' '.join(survived)}")
            return 1
        print(f"{len(todo)} mutants run, no hand-written one survived")
        return 0


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("component")
    ap.add_argument("ids", nargs="*")
    for flag in ("ci", "count", "list", "check"):
        ap.add_argument(f"--{flag}", action="store_true")
    a = ap.parse_args(argv)
    try:
        c = Component(a.component)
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
    if a.list:
        print("\n".join(f"{m['id']}: {m['breaks']}" for m in todo))
    elif a.count:
        mutation_select.report_count(len(todo))
    else:
        return c.run(todo)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
