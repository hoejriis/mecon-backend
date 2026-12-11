"""A small JSON Schema (draft 2020-12) checker for the keywords the job lifecycle and device dispatch schemas use.

The core has no JSON Schema dependency. This covers exactly what those schemas and the catalogue's argument schemas
need: ``type``, ``enum``, ``const``, ``pattern``, ``minLength``/``maxLength``, ``minimum``/``maximum``,
``required``, ``properties``, ``additionalProperties`` (a boolean or a schema), ``propertyNames``,
``minProperties``/``maxProperties``, ``items``, ``maxItems``, ``oneOf``, ``allOf``, ``not``, ``if``/``then``/
``else`` and ``$ref`` (to a registered ``$id``, with an optional ``#/$defs/<name>`` fragment, or a local
``#/$defs/<name>``). A keyword it does not know is an error, so a schema it cannot read is never passed silently.
"""
from __future__ import annotations

import re
from collections.abc import Mapping

_ANNOTATIONS = frozenset({"$schema", "$id", "$defs", "title", "description"})
_KNOWN = _ANNOTATIONS | frozenset({
    "type", "enum", "const", "pattern", "minLength", "maxLength", "minimum", "maximum", "required", "properties",
    "additionalProperties", "propertyNames", "minProperties", "maxProperties", "items", "maxItems", "oneOf", "allOf",
    "not", "if", "then", "else", "$ref"})


class SchemaError(ValueError):
    """The schema uses a keyword or a reference this checker cannot read."""


def _is_type(value: object, t: str) -> bool:
    if t == "null":
        return value is None
    if t == "boolean":
        return isinstance(value, bool)
    if t == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if t == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if t == "string":
        return isinstance(value, str)
    if t == "array":
        return isinstance(value, list)
    if t == "object":
        return isinstance(value, dict)
    raise SchemaError(f"unknown type {t!r}")


def _same(a: object, b: object) -> bool:
    """JSON equality: ``true`` is not ``1``."""
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    if isinstance(a, (dict, list)) or isinstance(b, (dict, list)):
        return False
    return a == b


class Checker:
    """Schemas registered by ``$id``; ``valid(schema_or_id, value)`` answers whether ``value`` fits."""

    def __init__(self, schemas: Mapping[str, dict] | None = None) -> None:
        self.by_id: dict[str, dict] = {}
        for s in (schemas or {}).values():
            self.add(s)

    def add(self, schema: dict) -> None:
        sid = schema.get("$id")
        if not isinstance(sid, str):
            raise SchemaError("a registered schema needs an $id")
        self.by_id[sid] = schema

    def valid(self, schema: dict | str, value: object) -> bool:
        root = self.by_id[schema] if isinstance(schema, str) else schema
        return self._ok(root, value, root)

    def _resolve(self, ref: str, root: dict) -> tuple[dict, dict]:
        base, _, frag = ref.partition("#")
        doc = root if base == "" else self.by_id.get(base)
        if doc is None:
            raise SchemaError(f"unknown $ref {ref!r}")
        if frag == "":
            return doc, doc
        m = re.fullmatch(r"/\$defs/([A-Za-z0-9_-]+)", frag)
        if m is None or m.group(1) not in doc.get("$defs", {}):
            raise SchemaError(f"unreadable $ref {ref!r}")
        return doc["$defs"][m.group(1)], doc

    def _ok(self, s: dict | bool, v: object, root: dict) -> bool:
        if s is True:
            return True
        if s is False:
            return False
        unknown = set(s) - _KNOWN
        if unknown:
            raise SchemaError(f"unknown keywords {sorted(unknown)}")
        if "$ref" in s:
            target, troot = self._resolve(s["$ref"], root)
            if not self._ok(target, v, troot):
                return False
        if "type" in s:
            types = s["type"] if isinstance(s["type"], list) else [s["type"]]
            if not any(_is_type(v, t) for t in types):
                return False
        if "enum" in s and not any(_same(v, e) for e in s["enum"]):
            return False
        if "const" in s and not _same(v, s["const"]):
            return False
        if isinstance(v, str):
            if "pattern" in s and re.search(s["pattern"], v) is None:
                return False
            if "minLength" in s and len(v) < s["minLength"]:
                return False
            if "maxLength" in s and len(v) > s["maxLength"]:
                return False
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            if "minimum" in s and v < s["minimum"]:
                return False
            if "maximum" in s and v > s["maximum"]:
                return False
        if isinstance(v, dict):
            if any(k not in v for k in s.get("required", [])):
                return False
            props = s.get("properties", {})
            for k, x in v.items():
                if k in props:
                    if not self._ok(props[k], x, root):
                        return False
                elif "additionalProperties" in s and not self._ok(s["additionalProperties"], x, root):
                    return False
                if "propertyNames" in s and not self._ok(s["propertyNames"], k, root):
                    return False
            if "minProperties" in s and len(v) < s["minProperties"]:
                return False
            if "maxProperties" in s and len(v) > s["maxProperties"]:
                return False
        if isinstance(v, list):
            if "maxItems" in s and len(v) > s["maxItems"]:
                return False
            if "items" in s and not all(self._ok(s["items"], x, root) for x in v):
                return False
        if "allOf" in s and not all(self._ok(x, v, root) for x in s["allOf"]):
            return False
        if "oneOf" in s and sum(1 for x in s["oneOf"] if self._ok(x, v, root)) != 1:
            return False
        if "not" in s and self._ok(s["not"], v, root):
            return False
        if "if" in s:
            branch = s.get("then", True) if self._ok(s["if"], v, root) else s.get("else", True)
            if not self._ok(branch, v, root):
                return False
        return True


def valid(schema: dict, value: object) -> bool:
    """``value`` fits a self-contained schema (local ``$ref`` only)."""
    return Checker().valid(schema, value)
