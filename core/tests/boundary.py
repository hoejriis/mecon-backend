"""The module boundary rule (core/README.md, "Modules"), checked from the source by the boundary tests.

Inside ``mecon_core``, a module (``messaging``, ``identity``, ``devices``, ``observations``, ``federation``,
``operations``, ``tokens``, ``jobs``, ``coverage_sources``, ``custody``, ``leases``,
``diagnostics``) may import anything of its own, but of another module only
``mecon_core.<other>.api`` (and names in it). The framework outside the modules is held to the same rule. Importing a module's bare package (``from mecon_core
import messaging``) is a violation too: it would open its internals. Imports are read statically (``import`` and
``from ... import``, absolute or relative); a dynamic import (``importlib``) is not seen and is not used.

``sql_violations`` holds SQL to the same boundary: a module names another module's tables only through its views.
``route_violations`` and ``allowed_constructions`` hold every caller-scoped route to the capability resolver.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path

MODULE_NAMES = ("messaging", "identity", "devices", "observations", "federation", "operations", "tokens",
                "jobs", "coverage_sources", "custody", "leases", "diagnostics")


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


# -- SQL across modules -------------------------------------------------------------------------------------------------

_CREATE = re.compile(r"\bCREATE\s+(?:UNIQUE\s+)?(TABLE|VIEW|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)", re.I)
_WORD = re.compile(r"\b\w+\b")


def schema_objects(modules) -> dict[str, tuple[str, str]]:
    """``name -> (module, kind)`` of every table, view, index and trigger the modules' steps create."""
    out = {}
    for spec in modules:
        for step in spec.steps:
            for kind, name in _CREATE.findall(step.up):
                out[name] = (spec.name, kind.upper())
    return out


def _docstrings(tree: ast.AST) -> set[int]:
    ids = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value,
                                                                                                    str):
                ids.add(id(first.value))
    return ids


def sql_violations(src_root: Path, objects: dict[str, tuple[str, str]], package: str = "mecon_core",
                   modules=MODULE_NAMES) -> list[str]:
    """A string in the source (docstrings aside) that names another module's table, index or trigger: only its
    views (``<module>_v_*``) are its public SQL. The framework is held to the same rule. A module's migration steps
    are exempt: their keys, triggers and views are what ``depends_on`` declares."""
    out = []
    for py in sorted((src_root / package).rglob("*.py")):
        parts = py.relative_to(src_root).with_suffix("").parts
        own = parts[1] if len(parts) > 2 and parts[1] in modules else None
        if own is not None and parts[-1] == "migrations":
            continue
        tree = ast.parse(py.read_text("utf-8"), str(py))
        skip = _docstrings(tree)
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Constant) and isinstance(node.value, str)) or id(node) in skip:
                continue
            for word in set(_WORD.findall(node.value)):
                hit = objects.get(word)
                if hit is None or hit[0] == own or hit[1] == "VIEW":
                    continue
                out.append(f"{py.relative_to(src_root)}:{node.lineno}: names {word}, a {hit[1].lower()} of "
                           f"{hit[0]} ({own or 'the framework'} may read it only through {hit[0]}'s views)")
    return out


# -- routes -------------------------------------------------------------------------------------------------------------

# The routes that are not caller-scoped: health and the build, session lookup and its feed, and the sign-in and sign-out routes.
UNSCOPED_ROUTES = frozenset({"/healthz", "/readyz", "/version", "/reader/health", "/lookup", "/revocations", "/reader/login/start",
                             "/reader/login/poll", "/reader/login/approve", "/reader/login/confirm", "/reader/logout",
                             "/reader/endpoint-discovery/catalogue", "/reader/endpoint-discovery/identity",
                             "/reader/endpoint-discovery/exchange"})


def route_violations(app) -> list[str]:
    """Every route of ``app`` is a ``core_operation`` (it calls the resolver) or on the fixed unscoped list."""
    out = []
    for r in app.routes:
        path = getattr(r, "path", repr(r))
        endpoint = getattr(r, "endpoint", None)
        if path in UNSCOPED_ROUTES:
            if getattr(endpoint, "core_operation", None) is not None:
                out.append(f"{path}: an unscoped route declared as a core_operation")
            continue
        if getattr(endpoint, "core_operation", None) is None:
            out.append(f"{path}: not declared through access.core_operation")
    return out


def allowed_constructions(src_root: Path, package: str = "mecon_core") -> list[str]:
    """Calls of ``Allowed(...)`` outside ``mecon_core/access.py``: only the resolver makes one."""
    out = []
    for py in sorted((src_root / package).rglob("*.py")):
        if py.relative_to(src_root).as_posix() == f"{package}/access.py":
            continue
        for node in ast.walk(ast.parse(py.read_text("utf-8"), str(py))):
            if isinstance(node, ast.Call):
                f = node.func
                name = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else None
                if name == "Allowed":
                    out.append(f"{py.relative_to(src_root)}:{node.lineno}: constructs Allowed")
    return out
