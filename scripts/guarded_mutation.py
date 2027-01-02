#!/usr/bin/env python3
"""The guarded mutants: what a nightly mutation run covers (the lists are .github/ci/guarded-mutation/<script>.yml, one
file per mutation script).

  guarded_mutation.py ids <script> [--sep S] [--rotate N [--night K]]
                                               the guarded ids of one script, for its nightly step (default separator a
                                               space); with --rotate N, plus every N-th of its other mutants, so N nights
                                               run each of them once (see rotation)
  guarded_mutation.py check [<script>...]      fails when an entry names a script, mutant id or path that no longer exists, a
                                               range has an endpoint that is not a mutant, a mutant is in two of guarded, unsure
                                               and not_guarded, or a mutant is in none and not in the baseline
  guarded_mutation.py summary                  per script: mutants, guarded, unsure, not_guarded, unclassified
  guarded_mutation.py baseline                 rewrites .github/ci/guarded-mutation-baseline.txt with every current mutant id

Standard library only, so a cheap job can run it with no install. The lists are read by a small parser for the
subset of YAML they use (block mappings, block lists of mappings, flow lists, double-quoted strings), because
PyYAML is not installed on every runner. `ids` also fails on a token that matches nothing, so a nightly run never
silently drops a group.

For kind python, `check` (like `ids`) imports the mutation script to read its MUTANTS list, so a script must keep its
main code under `if __name__ == "__main__":`.
"""
import importlib.util
import pathlib
import re
import sys
import time

REPO = pathlib.Path(__file__).resolve().parents[1]
LISTS = REPO / ".github" / "ci" / "guarded-mutation"  # one <script>.yml per mutation script (Issue #403)
OLD_LIST = REPO / ".github" / "ci" / "guarded-mutation.yml"  # the one file they replaced
BASELINE = REPO / ".github" / "ci" / "guarded-mutation-baseline.txt"
KEYS = ("guarded", "unsure", "not_guarded")


# ---- the reader of the list -------------------------------------------------------------------------------------

def _scalar(text):
    text = text.strip()
    if text.startswith("[") and text.endswith("]"):
        inner = text[1:-1].strip()
        return [_scalar(p) for p in inner.split(",")] if inner else []
    if len(text) >= 2 and text[0] == text[-1] == '"':
        return text[1:-1]
    return text


def _block(lines, i, indent):
    if lines[i][1].startswith("- "):
        out = []
        while i < len(lines) and lines[i][0] == indent and lines[i][1].startswith("- "):
            lines[i] = (indent + 2, lines[i][1][2:].strip())  # the item's first key sits at the item's inner indent
            item, i = _block(lines, i, indent + 2)
            out.append(item)
        return out, i
    out = {}
    while i < len(lines) and lines[i][0] == indent and not lines[i][1].startswith("- "):
        key, sep, rest = lines[i][1].partition(":")
        if not sep:
            raise ValueError(f"not a 'key: value' line: {lines[i][1]!r}")
        i += 1
        if rest.strip():
            out[key.strip()] = _scalar(rest)
        elif i < len(lines) and lines[i][0] > indent:
            out[key.strip()], i = _block(lines, i, lines[i][0])
        else:
            out[key.strip()] = ""
    return out, i


def parse(text):
    lines = []
    for raw in text.splitlines():
        if raw.strip() and not raw.lstrip().startswith("#"):
            lines.append((len(raw) - len(raw.lstrip(" ")), raw.strip()))
    node, i = _block(lines, 0, lines[0][0])
    if i != len(lines):
        raise ValueError(f"cannot read from line {lines[i][1]!r}")
    return node


# ---- the mutants of a script ------------------------------------------------------------------------------------

def mjs_ids(text):
    """The ids of the `const MUTANTS = [ ... ];` list, in order: the first field of each entry, in either kind of quotes.
    An `id:` inside an edit's text is not one. Every entry opens with a two-space indent and a brace; one that gives no id
    in this form is an error, so no mutant can drop out of the nightly unseen (331 of the Reader's had, Issue #337)."""
    block = re.search(r"^const MUTANTS = \[\n(.*?)^\];", text, re.M | re.S)
    if not block:
        raise ValueError("no 'const MUTANTS = [' list")
    ids = []
    for line in block[1].splitlines():
        if line.startswith("  {"):
            m = re.match(r"""  \{ id: (['"])([A-Za-z0-9_-]+)\1,""", line)
            if not m:
                raise ValueError(f"an entry that does not start with its id: {line.strip()[:60]!r}")
            ids.append(m[2])
    twice = sorted({i for i in ids if ids.count(i) > 1})
    if twice:
        raise ValueError(f"an id used twice: {' '.join(twice)}")
    return ids


def mutant_ids(entry):
    """The ids a script defines, read from the script itself (Python: its MUTANTS list; mjs: see mjs_ids)."""
    path = REPO / entry["path"]
    if entry.get("kind") == "mjs":
        return mjs_ids(path.read_text("utf-8"))
    name = entry["path"].replace("/", "_").replace(".", "_")
    sys.path.insert(0, str(REPO / "scripts"))
    sys.path.insert(0, str(path.parent))
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return [m[0] for m in getattr(module, entry.get("list", "MUTANTS"))]


def expand(tokens, ids):
    """(matched ids in the script's order, the tokens that matched nothing)."""
    wanted, bad = set(), []
    for t in tokens:
        if t.endswith("*"):
            hit = [i for i in ids if re.fullmatch(re.escape(t[:-1]) + r"\d+", i)]
        elif (r := re.fullmatch(r"([A-Za-z_]+)(\d+)-([A-Za-z_]+)(\d+)", t)) and r[1] == r[3]:
            lo, hi = int(r[2]), int(r[4])
            # both endpoints must be mutants, so a removed or renumbered end cannot leave the range covering others
            hit = [] if r[1] + r[2] not in ids or r[1] + r[4] not in ids else [i for i in ids if (m := re.fullmatch(re.escape(r[1]) + r"(\d+)", i)) and lo <= int(m[1]) <= hi]
        else:
            hit = [i for i in ids if i == t]
        if not hit:
            bad.append(t)
        wanted.update(hit)
    return [i for i in ids if i in wanted], bad


def load():
    """{script: its entry}, the script's name being the file's. The old single file must be gone: a branch that brings it
    back carries classifications nothing would read."""
    if OLD_LIST.exists():
        raise ValueError(f"{OLD_LIST.name} is no longer read: move its entries to {LISTS.name}/<script>.yml and delete it")
    out = {}
    for path in sorted(LISTS.glob("*.yml")):
        entry = parse(path.read_text("utf-8"))
        if not isinstance(entry, dict) or entry.pop("version", None) != "1":
            raise ValueError(f"{path.name} needs 'version: 1'")
        out[path.stem] = entry
    if not out:
        raise ValueError(f"no list in {LISTS}")
    return out


def groups_of(entry, key):
    return entry.get(key) or []


def baseline(name=None):
    """The ids recorded in the baseline file: {script: set(ids)} (one `script id` per line, # comments)."""
    out = {}
    if BASELINE.is_file():
        for line in BASELINE.read_text("utf-8").splitlines():
            if line.strip() and not line.startswith("#"):
                s, _, i = line.partition(" ")
                out.setdefault(s, set()).add(i.strip())
    return out


def classified(entry, ids):
    """{key: set of ids} for guarded, unsure and not_guarded."""
    return {k: {i for g in groups_of(entry, k) for i in expand(g.get("ids") or [], ids)[0]} for k in KEYS}


def check_entry(name, entry):
    """The problems with one script's entry (empty when it is sound)."""
    problems = []
    for field in ("component", "path", "kind", "guarded"):
        if not entry.get(field):
            problems.append(f"{name}: missing {field}")
    if problems:
        return problems
    if not (REPO / entry["path"]).is_file():
        return [f"{name}: the script {entry['path']} does not exist"]
    try:
        ids = mutant_ids(entry)
    except Exception as e:  # noqa: BLE001  (any failure to read the script is the finding)
        return [f"{name}: cannot read the mutants of {entry['path']}: {e}"]
    if not ids:
        return [f"{name}: {entry['path']} defines no mutants"]
    seen_groups = set()
    per_key = {}
    for key in KEYS:
        covered = set()
        for g in groups_of(entry, key):
            label = f"{name} {key} '{g.get('group', '?')}'"
            if not g.get("group") or not g.get("ids") or not g.get("reason"):
                problems.append(f"{label}: needs group, ids and reason")
                continue
            if g["group"] in seen_groups:
                problems.append(f"{label}: group name used twice")
            seen_groups.add(g["group"])
            hit, bad = expand(g["ids"], ids)
            problems += [f"{label}: '{t}' matches no mutant of {entry['path']}" for t in bad]
            covered.update(hit)
        per_key[key] = covered
    for a, b in (("guarded", "unsure"), ("guarded", "not_guarded"), ("unsure", "not_guarded")):
        both = sorted(per_key[a] & per_key[b], key=ids.index)
        if both:
            problems.append(f"{name}: in both {a} and {b}: {' '.join(both)}")
    known = baseline().get(name, set())
    loose = [i for i in ids if not any(i in per_key[k] for k in KEYS) and i not in known]
    if loose:
        problems.append(f"{name}: not classified (put in guarded, unsure or not_guarded): {' '.join(loose)}")
    return problems


def guarded_ids(name, entry):
    ids = mutant_ids(entry)
    out = set()
    for g in groups_of(entry, "guarded"):
        hit, bad = expand(g["ids"], ids)
        if bad:
            raise SystemExit(f"{name} '{g['group']}': no mutant for {' '.join(bad)}")
        out.update(hit)
    return [i for i in ids if i in out]


# ---- the nightly rotation through the mutants outside the guarded list (Issue #337) ------------------------------

NIGHT_OFFSET_S = 12 * 3600  # a night runs from 12:00 to 12:00 UTC, so every job of one nightly gets the same slice


def night_of(now):
    """The number of the night that `now` (seconds since the epoch, UTC) belongs to. The nightlies start at 22:05-23:50 UTC
    and a queued shard may start hours later; counting nights from noon keeps all of them on one number."""
    return int((now - NIGHT_OFFSET_S) // 86400)


def rotation(ordered, guarded, nights, night):
    """(ids to run, the slice i of `nights`, the slice's ids, the number of mutants outside the guarded list): the
    guarded ids plus every `nights`-th of the others from slice i = night % nights + 1, in list order, so `nights`
    consecutive nights run each mutant outside the guarded list exactly once, and so do `nights` alternate nights while
    `nights` is odd (a set runs every second night, docs/CI.md)."""
    i = night % nights + 1
    rest = [x for x in ordered if x not in guarded]
    part = set(rest[i - 1::nights])
    return [x for x in ordered if x in guarded or x in part], i, [x for x in rest if x in part], len(rest)


def main(argv):
    scripts = load()
    cmd = argv[0] if argv else ""
    rest = argv[1:]
    if cmd == "ids":
        sep = " "
        if "--sep" in rest:
            k = rest.index("--sep")
            sep = rest[k + 1]
            rest = rest[:k] + rest[k + 2:]
        nights = night = None
        try:
            if "--rotate" in rest:
                k = rest.index("--rotate")
                nights = int(rest[k + 1])
                rest = rest[:k] + rest[k + 2:]
            if "--night" in rest:
                k = rest.index("--night")
                night = int(rest[k + 1])
                rest = rest[:k] + rest[k + 2:]
        except (IndexError, ValueError):
            nights = 0
        if len(rest) != 1 or rest[0] not in scripts or (nights is not None and nights < 1) or (night is not None and nights is None):
            print(f"usage: guarded_mutation.py ids <{'|'.join(scripts)}> [--sep S] [--rotate N [--night K]]")
            return 2
        problems = check_entry(rest[0], scripts[rest[0]])
        if problems:
            print("\n".join(problems))
            return 1
        ids = guarded_ids(rest[0], scripts[rest[0]])
        if nights is not None:
            ids, i, part, outside = rotation(mutant_ids(scripts[rest[0]]), set(ids), nights,
                                             night_of(time.time()) if night is None else night)
            # stderr, so the step's $(...) keeps only the ids; the job log shows which slice ran
            print(f"nightly rotation {i}/{nights} of {rest[0]}: {len(part)} of the {outside} mutants outside the guarded "
                  f"list run with the {len(ids) - len(part)} guarded ({' '.join(part) or 'none'})", file=sys.stderr)
        print(sep.join(ids))
        return 0
    if cmd == "check":
        names = rest or list(scripts)
        unknown = [n for n in names if n not in scripts]
        if unknown:
            print(f"not in the list: {' '.join(unknown)}")
            return 2
        problems = [p for n in names for p in check_entry(n, scripts[n])]
        for p in problems:
            print(p)
        print(f"guarded-mutation check: {len(names)} script(s), {len(problems)} problem(s)")
        return 1 if problems else 0
    if cmd == "summary":
        total = [0] * 5
        print(f"{'script':18} {'mutants':>8} {'guarded':>8} {'unsure':>7} {'not_g':>6} {'unclass':>8}")
        for n, e in scripts.items():
            ids = mutant_ids(e)
            c = classified(e, ids)
            row = [len(ids), len(c["guarded"]), len(c["unsure"]), len(c["not_guarded"]),
                   len([i for i in ids if not any(i in c[k] for k in KEYS)])]
            print(f"{n:18} " + " ".join(f"{v:{w}}" for v, w in zip(row, (8, 8, 7, 6, 8))))
            total = [a + b for a, b in zip(total, row)]
        print(f"{'total':18} " + " ".join(f"{v:{w}}" for v, w in zip(total, (8, 8, 7, 6, 8))))
        return 0
    if cmd == "baseline":
        out = ["# Mutant ids that existed when this file was generated (guarded_mutation.py baseline). `check` accepts an",
               "# unclassified id only if it is listed here; a new mutant is classified in its own PR, not added here.",
               "# One `script id` per line."]
        for n, e in scripts.items():
            out += [f"{n} {i}" for i in mutant_ids(e)]
        BASELINE.write_text("\n".join(out) + "\n", "utf-8")
        print(f"wrote {len(out) - 3} ids to {BASELINE.relative_to(REPO)}")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
