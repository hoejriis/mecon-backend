#!/usr/bin/env python3
"""Check the relative links of the Markdown files: docs/ and every *.md in the repository.

A link is checked when it is relative (no scheme, not a mailto, not only a fragment): its path must exist,
resolved from the file that holds it. With --anchors, a fragment on a Markdown target must also match a heading
there (the forge's slug rule: lower case, punctuation dropped, spaces to hyphens). Links inside code spans and
fenced blocks are ignored. Standard library only. Exit 0 when nothing is broken, 1 otherwise.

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


def main(argv: list[str]) -> int:
    check_anchors = "--anchors" in argv
    broken: list[str] = []
    checked = 0
    for md in markdown_files():
        for n, line in strip_code(md.read_text(encoding="utf8")):
            for m in LINK.finditer(line):
                target = m.group(1) or m.group(2)
                if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target) or target.startswith(("#", "//")):
                    continue
                path_part, _, frag = target.partition("#")
                resolved = (md.parent / unquote(path_part)).resolve()
                checked += 1
                rel = md.relative_to(ROOT)
                if not resolved.exists():
                    broken.append(f"{rel}:{n}: missing target {target}")
                elif check_anchors and frag and resolved.suffix == ".md" and slug(unquote(frag)) not in anchors_of(resolved):
                    broken.append(f"{rel}:{n}: no heading for #{frag} in {resolved.relative_to(ROOT)}")
    print(f"{checked} relative links checked, {len(broken)} broken")
    for b in broken:
        print(b)
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
