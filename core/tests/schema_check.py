"""A small JSON Schema checker for the contracts' schemas (draft 2020-12, the subset they use): ``type``, ``const``,
``enum``, ``pattern``, ``minimum``, ``minLength``, ``items``, ``uniqueItems``, ``required``, ``properties``,
``additionalProperties: false``, ``oneOf``, ``anyOf``, ``allOf``, ``if``/``then`` and ``$ref`` (a fragment, or a file of
the same directory and a fragment). The core's runtime has no schema library, and the tests do not add one."""
from __future__ import annotations

import json
import pathlib
import re

DIR = pathlib.Path(__file__).resolve().parents[2] / "contracts/identity-custody/v1"


def load(name: str) -> dict:
    return json.loads((DIR / "schemas" / name).read_text("utf-8"))


def _ref(ref: str, doc: dict, base: str):
    file, _, frag = ref.partition("#")
    root = load(file) if file else doc
    node = root
    for part in [p for p in frag.split("/") if p]:
        node = node[part]
    return node, root, file or base


def valid(value, schema: dict, root: dict | None = None, base: str = "") -> bool:
    root = root if root is not None else schema
    if "$ref" in schema:
        node, r, b = _ref(schema["$ref"], root, base)
        return valid(value, node, r, b)
    if "const" in schema and value != schema["const"]:
        return False
    if "enum" in schema and value not in schema["enum"]:
        return False
    t = schema.get("type")
    if t == "object" and not isinstance(value, dict):
        return False
    if t == "array" and not isinstance(value, list):
        return False
    if t == "string" and not isinstance(value, str):
        return False
    if t == "integer" and (isinstance(value, bool) or not isinstance(value, int)):
        return False
    if t == "boolean" and not isinstance(value, bool):
        return False
    if t == "null" and value is not None:
        return False
    if isinstance(value, str):
        if "pattern" in schema and re.search(schema["pattern"], value) is None:
            return False
        if len(value) < schema.get("minLength", 0):
            return False
    if isinstance(value, int) and not isinstance(value, bool) and value < schema.get("minimum", value):
        return False
    if isinstance(value, list):
        if "items" in schema and not all(valid(v, schema["items"], root, base) for v in value):
            return False
        if schema.get("uniqueItems") and len({json.dumps(v, sort_keys=True) for v in value}) != len(value):
            return False
        if len(value) < schema.get("minItems", 0):
            return False
    if isinstance(value, dict):
        props = schema.get("properties", {})
        if any(k not in value for k in schema.get("required", [])):
            return False
        if schema.get("additionalProperties") is False and any(k not in props for k in value):
            return False
        for k, sub in props.items():
            if k in value and not valid(value[k], sub, root, base):
                return False
    if "oneOf" in schema and sum(valid(value, s, root, base) for s in schema["oneOf"]) != 1:
        return False
    if "anyOf" in schema and not any(valid(value, s, root, base) for s in schema["anyOf"]):
        return False
    for s in schema.get("allOf", []):
        if "if" in s:
            if valid(value, s["if"], root, base) and not valid(value, s["then"], root, base):
                return False
        elif not valid(value, s, root, base):
            return False
    return True
