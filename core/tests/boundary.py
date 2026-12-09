"""The module boundary rule (core/README.md, "Modules"), checked from the source by ``test_boundary.py``.

Inside ``mecon_core``, a module (``messaging``, ``identity``, ``devices``, ``observations``, ``federation``,
``operations``) may import anything of its own, but of another module only ``mecon_core.<other>.api`` (and names in
it). The framework outside the modules is held to the same rule. Importing a module's bare package (``from mecon_core
import messaging``) is a violation too: it would open its internals. Imports are read statically (``import`` and
``from ... import``, absolute or relative); a dynamic import (``importlib``) is not seen and is not used.
"""
from __future__ import annotations

import ast
from pathlib import Path

MODULE_NAMES = ("messaging", "identity", "devices", "observations", "federation", "operations")


def _resolve(module: str | None, level: int, package: tuple[str, ...]) -> str:
    if level == 0:
        return module or ""
    base = package[: len(package) - (level - 1)] if level > 1 else package
    return ".".join(base + ((module,) if module else ()))


def violations(src_root: Path, package: str = "mecon_core", modules=MODULE_NAMES) -> list[str]:
    out = []
    for py in sorted((src_root / package).rglob("*.py")):
        parts = py.relative_to(src_root).with_suffix("").parts
        pkg = parts[:-1]  # the package a relative import is resolved against
        own = parts[1] if len(parts) > 2 and parts[1] in modules else None
        tree = ast.parse(py.read_text("utf-8"), str(py))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                base = _resolve(node.module, node.level, pkg)
                names = [f"{base}.{a.name}" for a in node.names]
            else:
                continue
            for name in names:
                p = name.split(".")
                if len(p) < 2 or p[0] != package or p[1] not in modules or p[1] == own:
                    continue
                if len(p) < 3 or p[2] != "api":
                    where = f"{py.relative_to(src_root)}:{node.lineno}"
                    out.append(f"{where}: imports {name} ({own or 'the framework'} may use only {package}.{p[1]}.api)")
    return out
