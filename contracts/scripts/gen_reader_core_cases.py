"""Writes reader-core/v1/cases/shared.json: the conformance cases that are the same on both hops (Issue #398).

A case that both hops have is written once, in reader-api/v1/cases. reader-core/v1/cases/shared.yaml names it (`cases`,
core case id: reader-api case id) and this module turns the browser's requests into the facade's, by these rules:

- `sign-in` becomes the two captures a caller is built from: `issue-session` (<client>_ref) and `user-id` (<client>_uid);
- a request carries `caller`, then its path and query parameters, the `Idempotency-Key` as `idempotency_key` where the
  core's request has it, and the body as `request`, as the operation's request schema is derived in gen_reader_core.py;
  `target_kind` and `target_id` become the core's `target`;
- a step of a client that never signed in is left out: the facade answers it, and the core never sees it;
- 401 becomes 403 `session_ended`; a body marked `invalid` is refused as `malformed_request`; a refusal has the schema
  the core's document declares for that operation and status. A `Retry-After` expectation is the facade's;
- a case under `valid_only` leaves out its requests that break the core's schema.

A step with no counterpart (another header, an observed push, a session action of the browser) makes the case one that
cannot be shared, and the generator says so. A hand-written core case that says the same as a reader-api case is refused.
gen_reader_core.py runs this module.
"""
from __future__ import annotations

import copy
import json
import pathlib

API_CASES = "reader-api/v1/cases"
CORE_CASES = "reader-core/v1/cases"
INDEX, OUTPUT = f"{CORE_CASES}/shared.yaml", f"{CORE_CASES}/shared.json"
NOT_CASES = ("worlds.json", "cases.schema.json")


class CaseError(Exception):
    """A case that cannot be shared, or an index that does not fit the cases."""


def read_cases(folder: pathlib.Path, skip: tuple[str, ...] = ()) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for path in sorted(folder.glob("*.json")):
        if path.name in NOT_CASES + skip:
            continue
        for case in json.loads(path.read_text(encoding="utf-8"))["cases"]:
            if case["id"] in out:
                raise CaseError(f"{path.name}: {case['id']} is given twice")
            out[case["id"]] = case
    return out


class Core:
    """What the rules ask of the core's contract: its worlds and actions, an operation's request members, its refusals."""

    def __init__(self, doc: dict, worlds: dict):
        self.doc, self.worlds, self.actions = doc, set(worlds["worlds"]), set(worlds["actions"])
        self.ops = {op["operationId"]: op for path in doc["paths"].values() for op in path.values()}

    def _of(self, node: dict) -> dict:
        while "$ref" in node:
            target = self.doc
            for part in node["$ref"].removeprefix("#/").split("/"):
                target = target[part]
            node = target
        return node

    def members(self, op_id: str) -> dict[str, dict]:
        body = self.ops[op_id].get("requestBody")
        properties = self._of(body["content"]["application/json"]["schema"])["properties"] if body else {}
        return {name: self._of(schema) for name, schema in properties.items()}

    def breaks_schema(self, request: dict) -> bool:
        """A request a case marks `invalid`, or one with a path or query parameter over the length the core allows. The
        reader-api cases mark only bodies; on the core's hop a parameter is part of the body."""
        members = self.members(request["operation"]) if request["operation"] in self.ops else {}
        given = request.get("path", {}) | request.get("query", {})
        return bool(request.get("invalid")) or any(
            isinstance(v, str) and len(v) > members.get(k, {}).get("maxLength", len(v)) for k, v in given.items())

    def refusal(self, op_id: str, status: int, where: str) -> str:
        answer = self.ops[op_id]["responses"].get(str(status))
        ref = answer and self._of(answer).get("content", {}).get("application/json", {}).get("schema", {}).get("$ref")
        if not ref:
            raise CaseError(f"{where}: the core's {op_id} declares no {status} with a schema")
        return ref.rsplit("/", 1)[-1]


def core_steps(case: dict, core: Core, valid_only: bool = False) -> list[dict]:
    """The steps of a reader-api case as the core sees them."""
    if case["world"] not in core.worlds:
        raise CaseError(f"{case['id']}: the core has no world {case['world']}")
    steps: list[dict] = []
    signed_in: set[str] = set()
    for n, step in enumerate(copy.deepcopy(case["steps"]), 1):
        where = f"{case['id']} step {n}"
        if step.get("action") == "sign-in":
            client, user = step["args"]["client"], step["args"]["user"]
            signed_in.add(client)
            steps += [{"action": "issue-session", "args": {"user": user}, "capture": f"{client}_ref"},
                      {"action": "user-id", "args": {"user": user}, "capture": f"{client}_uid"}]
            continue
        if "action" in step:
            if step["action"] not in core.actions or "client" in step.get("args", {}):
                raise CaseError(f"{where}: no counterpart for the action {step['action']}")
            steps.append(step)
            continue
        if "request" not in step:
            raise CaseError(f"{where}: neither an action nor a request")
        if step.get("as") not in signed_in or (valid_only and core.breaks_schema(step["request"])):
            continue
        steps.append(_request(step, core, where))
    return steps


def _request(step: dict, core: Core, where: str) -> dict:
    if extra := set(step) - {"as", "request", "expect", "capture"}:
        raise CaseError(f"{where}: no counterpart for {', '.join(sorted(extra))}")
    asked, expect = step["request"], step["expect"]
    op_id = asked["operation"]
    if op_id not in core.ops:
        raise CaseError(f"{where}: the core has no {op_id}")
    if extra := set(asked) - {"operation", "path", "query", "headers", "body", "invalid"}:
        raise CaseError(f"{where}: no counterpart for the request's {', '.join(sorted(extra))}")
    headers = asked.get("headers", {})
    if extra := set(headers) - {"Idempotency-Key"}:
        raise CaseError(f"{where}: the header {', '.join(sorted(extra))} is the facade's")
    members = core.members(op_id)
    client = step["as"]
    body = {"caller": {"user_id": f"${{{client}_uid}}", "session_ref": f"${{{client}_ref}}"}}
    body |= asked.get("path", {}) | asked.get("query", {})
    if "target" in members:
        if not {"target_kind", "target_id"} <= set(body):
            raise CaseError(f"{where}: no counterpart for a target in part")
        body["target"] = {"kind": body.pop("target_kind"), "id": body.pop("target_id")}
    if "Idempotency-Key" in headers and "idempotency_key" in members:
        body["idempotency_key"] = headers["Idempotency-Key"]
    if "body" in asked:
        body["request"] = asked["body"]
    request = {"operation": op_id, "body": body}
    broken = core.breaks_schema(asked)
    if broken:
        request["invalid"] = True
    if expect["status"] == 401:
        expect |= {"status": 403, "body": {"/code": "session_ended"}}
    elif broken:
        expect["body"] = {"/code": "malformed_request", "/retryable": False}
    if expect["status"] >= 400:
        expect["schema"] = core.refusal(op_id, expect["status"], where)
    if set(expect.get("headers", {})) == {"Retry-After"}:
        del expect["headers"]
    out = {"request": request, "expect": expect}
    if step.get("capture"):
        out["capture"] = step["capture"]
    return out


def _alike(case: dict) -> str:
    """A case's world and steps with its callers' captures renamed, so two cases that say the same compare equal."""
    text = json.dumps([case["world"], case["steps"]], sort_keys=True)
    for step in case["steps"]:
        if step.get("action") in ("issue-session", "user-id"):
            name, new = step["capture"], f"{step['action']} {step['args']['user']}"
            text = text.replace(f"${{{name}}}", f"${{{new}}}").replace(f'"capture": "{name}"', f'"capture": "{new}"')
    return text


def render(api_cases: dict[str, dict], core_cases: dict[str, dict], index: dict, doc: dict, worlds: dict) -> str:
    """The text of shared.json. `core_cases` are the hand-written ones."""
    core = Core(doc, worlds)
    whole, valid_only = index.get("cases", {}), index.get("valid_only", {})
    if set(index) - {"cases", "valid_only"} or set(whole) & set(valid_only):
        raise CaseError("shared.yaml: an unknown list, or a case in both")
    index = whole | valid_only
    if len(set(index.values())) != len(index):
        raise CaseError("shared.yaml names a reader-api case twice")
    shared = []
    for core_id, api_id in index.items():
        if api_id not in api_cases:
            raise CaseError(f"shared.yaml: {core_id} names {api_id}, which reader-api does not have")
        if core_id in core_cases:
            raise CaseError(f"{core_id} is both hand-written and in shared.yaml")
        source = api_cases[api_id]
        shared.append({"id": core_id, "title": source["title"], "world": source["world"], "steps": core_steps(source, core, core_id in valid_only)})
    derived = {}
    for api_id, source in api_cases.items():
        try:
            for trimmed in (False, True):
                derived[_alike({"world": source["world"], "steps": core_steps(source, core, trimmed)})] = api_id
        except CaseError:
            continue  # no counterpart on the core's hop, so nothing can repeat it
    for core_id, case in core_cases.items():
        if api_id := derived.get(_alike(case)):
            raise CaseError(f"{core_id} repeats reader-api's {api_id}: name it in shared.yaml instead")
    major = doc["info"]["version"].split(".")[0]
    return json.dumps({"contract": f"mecon-reader-core/{major}", "synthetic": True, "group": "shared", "cases": shared},
                      indent=2, ensure_ascii=False) + "\n"


def generate(root: pathlib.Path, index: dict, doc: dict) -> str:
    return render(read_cases(root / API_CASES), read_cases(root / CORE_CASES, skip=(pathlib.Path(OUTPUT).name,)), index, doc,
                  json.loads((root / CORE_CASES / "worlds.json").read_text(encoding="utf-8")))
