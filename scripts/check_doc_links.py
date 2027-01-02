#!/usr/bin/env python3
"""Check the relative links of the Markdown files: docs/ and every *.md in the repository.

A link is checked when it is relative (no scheme, not a mailto): its path must exist, resolved from the file that
holds it. With --anchors, a fragment on a Markdown target, or alone for the same file, must also match a heading there (the forge's slug rule: lower case, punctuation dropped, spaces to hyphens). Links inside code spans and
fenced blocks are ignored.

Two more rules cover absolute links, in every tracked Markdown file and *.service file, code blocks included:
documentation lives on the GitHub mirror, tracker and CI on the forge. A link to the forge host (git.deimos.dk) is
allowed only under /<owner>/<repo>/issues, /pulls, /actions or /releases; a link to
github.com/hoejriis/mecon-backend/blob|tree/main/<path> must name a path that exists in the tree (and, with
--anchors, a heading for a fragment on a Markdown file).

Three more rules keep numbers that go stale out of the prose, so they cannot creep back. An Issue or pull request
number (`#` and digits) may not appear in the text of a Markdown file, except a CHANGELOG: a document says the
behaviour, not the ticket. A contract draft number
(`draft.<n>`, as in `1.0.0-draft.4`) may appear in a Markdown file only under contracts/: elsewhere a document links
the contract and says draft or frozen. A date written as 2026-12-24 may not appear in a Markdown file under docs/,
except in a file that declares itself a historical record with a line starting `**Historical record.**` or in a
CHANGELOG; a release number and what a host serves are read from the releases page and the host, not kept in prose.
Standard library only. Exit 0 when nothing is broken,
1 otherwise.

    python3 scripts/check_doc_links.py [--anchors]
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
LINK = re.compile(r"(?<!\!)\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)|\!\[[^\]]*\]\(([^)\s]+)\)")
FORGE_HOST = "git.deimos.dk"
FORGE = re.compile(r"git\.deimos\.dk(/[^\s)>\]\"'`]*)?")
FORGE_ALLOWED = re.compile(r"^/[^/]+/[^/]+/(issues|pulls|actions|releases)(/|\?|#|$)")
SELF = re.compile(r"https?://github\.com/hoejriis/mecon-backend/(blob|tree)/main/([^\s)>\]\"'`]*)")
DRAFT_NUMBER = re.compile(r"\bdraft\.[0-9]", re.IGNORECASE)
ISO_DATE = re.compile(r"(?<![0-9])20[0-9][0-9]-[0-9][0-9]-[0-9][0-9](?![0-9])")
HISTORICAL = re.compile(r"^\*\*Historical record\.\*\*", re.MULTILINE)
TRACKER = re.compile(r"(?<![\w&/])#[0-9]{1,5}\b|\b(?:Issue|PR|pull request) [0-9]{1,5}\b")
HEADING = re.compile(r"^#{1,6}\s+(.*?)\s*#*\s*$")


def markdown_files() -> list[Path]:
    out = subprocess.run(["git", "ls-files", "*.md"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return [ROOT / p for p in out.splitlines() if (ROOT / p).is_file()]


def strip_code(text: str) -> list[tuple[int, str]]:
    lines, fenced = [], False
    for n, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if not fenced:
            lines.append((n, re.sub(r"`[^`]*`", "", line)))
    return lines


def slug(heading: str) -> str:
    h = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    h = re.sub(r"[`*_]", "", h).strip().lower()
    h = re.sub(r"[^\w\s-]", "", h)
    return re.sub(r"\s", "-", h)


_anchors: dict[Path, set[str]] = {}


def anchors_of(path: Path) -> set[str]:
    if path not in _anchors:
        found: set[str] = set()
        for _, line in strip_code(path.read_text(encoding="utf8")):
            m = HEADING.match(line)
            if m:
                found.add(slug(m.group(1)))
        _anchors[path] = found
    return _anchors[path]


def text_files() -> list[Path]:
    out = subprocess.run(["git", "ls-files", "*.md", "*.service"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return [ROOT / p for p in out.splitlines() if (ROOT / p).is_file()]


def absolute_problems(text: str, root: Path, check_anchors: bool = False) -> list[tuple[int, str]]:
    """Problems with the forge links and the links into this repository's GitHub mirror, as (line, message)."""
    found: list[tuple[int, str]] = []
    for n, line in enumerate(text.splitlines(), 1):
        for m in FORGE.finditer(line):
            path = (m.group(1) or "").rstrip(".,;:")
            if not FORGE_ALLOWED.match(path):
                found.append((n, f"forge link outside /issues, /pulls, /actions, /releases: {FORGE_HOST}{path}"))
        for m in SELF.finditer(line):
            kind, rest = m.group(1), m.group(2).rstrip(".,;:")
            path_part, _, frag = rest.partition("#")
            path_part = unquote(path_part.partition("?")[0]).rstrip("/")
            target = (root / path_part).resolve()
            if not target.is_relative_to(root.resolve()) or not target.exists():
                found.append((n, f"mirror link names a path not in the tree: {m.group(0)}"))
            elif kind == "blob" and target.is_dir() or kind == "tree" and target.is_file():
                found.append((n, f"mirror link uses {kind} for a {'folder' if target.is_dir() else 'file'}: {m.group(0)}"))
            elif check_anchors and frag and target.suffix == ".md" and slug(unquote(frag)) not in anchors_of(target):
                found.append((n, f"mirror link has no heading for #{frag} in {path_part}"))
    return found


def number_problems(text: str, rel: str) -> list[tuple[int, str]]:
    """Draft numbers outside contracts/, dates in docs/ and tracker numbers, for the Markdown file at repository-relative path `rel`."""
    parts = rel.split("/")
    found: list[tuple[int, str]] = []
    if not rel.endswith(".md"):
        return found
    check_drafts = parts[0] != "contracts"
    check_dates = parts[0] == "docs" and not parts[-1].upper().startswith("CHANGELOG") and not HISTORICAL.search(text)
    if not parts[-1].upper().startswith("CHANGELOG"):
        for n, line in strip_code(text):
            if TRACKER.search(re.sub(r"\]\([^)]*\)", "]", line)):
                found.append((n, "tracker number in prose: say the behaviour it explains"))
    for n, line in enumerate(text.splitlines(), 1):
        if check_drafts and DRAFT_NUMBER.search(line):
            found.append((n, "contract draft number outside contracts/: link the contract and say draft or frozen"))
        if check_dates and ISO_DATE.search(line):
            found.append((n, "date in docs/: it goes stale; link the releases page, or mark the file as a historical record"))
    return found


def main(argv: list[str]) -> int:
    check_anchors = "--anchors" in argv
    broken: list[str] = []
    checked = 0
    for md in markdown_files():
        for n, line in strip_code(md.read_text(encoding="utf8")):
            for m in LINK.finditer(line):
                target = m.group(1) or m.group(2)
                if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target) or target.startswith("//"):
                    continue
                path_part, _, frag = target.partition("#")
                resolved = (md.parent / unquote(path_part)).resolve() if path_part else md.resolve()
                checked += 1
                rel = md.relative_to(ROOT)
                if not resolved.exists():
                    broken.append(f"{rel}:{n}: missing target {target}")
                elif check_anchors and frag and resolved.suffix == ".md" and slug(unquote(frag)) not in anchors_of(resolved):
                    broken.append(f"{rel}:{n}: no heading for #{frag} in {resolved.relative_to(ROOT)}")
    absolute = 0
    for f in text_files():
        for n, msg in absolute_problems(f.read_text(encoding="utf8"), ROOT, check_anchors):
            broken.append(f"{f.relative_to(ROOT)}:{n}: {msg}")
            absolute += 1
    numbers = 0
    for md in markdown_files():
        for n, msg in number_problems(md.read_text(encoding="utf8"), md.relative_to(ROOT).as_posix()):
            broken.append(f"{md.relative_to(ROOT)}:{n}: {msg}")
            numbers += 1
    print(f"{checked} relative links checked, {len(broken)} broken ({absolute} absolute-link problems, {numbers} number problems)")
    for b in broken:
        print(b)
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
