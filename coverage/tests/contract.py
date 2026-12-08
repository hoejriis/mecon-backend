"""Replays the cases of contracts/coverage-ingestion/v1 against the real app, the way the contract's own validator
(contracts/validate-coverage-ingestion.mjs) replays them against its reference model: every request body checked
against its schema (or, marked ``schema_invalid``, checked to fail it), every answer against status, error code,
``retryable``, ``Retry-After``, counts, results and response fixture byte for byte, every stored record against
``Observation``.

Each peer has its own SQLite file; each Deployment its own clock, directory of sources and admission bound.
"""
from __future__ import annotations

import copy
import json
import pathlib
from dataclasses import dataclass, field

import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012
from starlette.testclient import TestClient

from mecon_coverage.app import PREFIX, Admission, create_app
from mecon_coverage.authority import MemoryAuthority
from mecon_coverage.canon import dumps
from mecon_coverage.access import may_create_credential, read_records
from mecon_coverage.federation import pull
from mecon_coverage.store import Store

CONTRACT = pathlib.Path(__file__).resolve().parents[2] / "contracts" / "coverage-ingestion" / "v1"

# The steps this slice serves. A case using any other step belongs to a later slice (see the pinned list in
# test_contract_cases.py).
SUPPORTED_STEPS = {"native_upload", "adapter_upload", "assert_records", "revoke", "consent", "contact", "storage",
                   "overload", "advance", "catch_up", "sync", "compact", "delete_record", "delete_source",
                   "retire_on_peer", "assert_converged", "mint", "read"}
OPS = {"native_upload": ("uploadObservations", "/observations", "NativeUploadRequest"),
       "adapter_upload": ("forwardMeshMapperBatch", "/forward/meshmapper", "MeshMapperRequest")}


def read_json(rel: str):
    return json.loads((CONTRACT / rel).read_text("utf-8"))


def load_cases() -> list[dict]:
    out = []
    for f in sorted(p for p in (CONTRACT / "cases").glob("*.json") if p.name not in ("cases.schema.json", "world.json")):
        out += json.loads(f.read_text("utf-8"))["cases"]
    return out


def runnable(case: dict) -> bool:
    return all(s["do"] in SUPPORTED_STEPS for s in case["steps"])


class Schemas:
    def __init__(self) -> None:
        doc = yaml.safe_load((CONTRACT / "openapi.yaml").read_text("utf-8"))
        self.doc = doc
        res = Resource.from_contents({"components": doc["components"]}, default_specification=DRAFT202012)
        self.registry = Registry().with_resource("openapi", res)
        self.statuses = {}
        for item in doc["paths"].values():
            for op in item.values():
                self.statuses[op["operationId"]] = {int(s) for s in op["responses"]}
        self._v = {}

    def validator(self, name: str) -> Draft202012Validator:
        if name not in self._v:
            self._v[name] = Draft202012Validator({"$ref": f"openapi#/components/schemas/{name}"}, registry=self.registry,
                                                 format_checker=Draft202012Validator.FORMAT_CHECKER)
        return self._v[name]

    def ok(self, name: str, value) -> bool:
        return self.validator(name).is_valid(value)

    def errors(self, name: str, value) -> str:
        return "; ".join(e.message for e in self.validator(name).iter_errors(value))


def subset(want, have) -> bool:
    """The validator's ``subset``: objects by key, arrays by length and element, scalars by ``===``."""
    if want is None or not isinstance(want, (dict, list)):
        if isinstance(want, bool) or isinstance(have, bool):
            return want is have
        if isinstance(want, (int, float)) and isinstance(have, (int, float)):
            return want == have
        return type(want) is type(have) and want == have
    if isinstance(want, list):
        return isinstance(have, list) and len(have) == len(want) and all(subset(w, h) for w, h in zip(want, have))
    return isinstance(have, dict) and all(k in have and subset(v, have[k]) for k, v in want.items())


def has_key_deep(v, key: str) -> bool:
    if isinstance(v, list):
        return any(has_key_deep(x, key) for x in v)
    if isinstance(v, dict):
        return key in v or any(has_key_deep(x, key) for x in v.values())
    return False


def hex32(n: int) -> str:
    return format(n, "032x")


def generate(g: dict) -> list[dict]:
    items = []
    for i in range(g["count"]):
        t = g.get("captured_at", 1768762000) + i
        if g.get("template") == "native_rx":
            items.append({"observation_id": f"n_{hex32(g.get('id_base', 1000) + i)}", "kind": "rx", "captured_at": t,
                          "position": {"lat": 11.1 + i * 1e-5, "lon": 21.1},
                          "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5}]})
        else:
            items.append({"type": "RX", "lat": 11.1 + i * 1e-5, "lon": 21.1, "noisefloor": -100,
                          "heard_repeats": "4E(5.00)", "timestamp": t, "external_antenna": False, "power": "0.3w"})
    return items


@dataclass
class Dep:
    id: str
    now: int
    retention_days: int
    sources: dict
    admission: Admission = field(default_factory=Admission)


class World:
    """The case's world: fresh Deployments, peers and stores from cases/world.json."""

    def __init__(self, tmp: pathlib.Path):
        w = copy.deepcopy(read_json("cases/world.json"))
        self.registry: dict[str, dict] = {}
        self.deps: dict[str, Dep] = {}
        self.peers: dict[str, tuple[Dep, Store, TestClient]] = {}
        for d in w["deployments"]:
            dep = Dep(id=d["id"], now=d["now"], retention_days=d["retention_days"],
                      sources={s["source_id"]: dict(s) for s in d.get("sources", [])})
            self.deps[dep.id] = dep
            for c in d.get("credentials", []):
                self.registry[c["handle"]] = {**c, "deployment_id": c.get("deployment_id", dep.id)}
            auth = MemoryAuthority(dep.id, self.registry, dep.sources)
            for name in d["peers"]:
                store = Store(str(tmp / f"{name}.sqlite3"), clock=lambda dep=dep: dep.now, retention_days=dep.retention_days)
                client = TestClient(create_app(store, auth, dep.admission))
                self.peers[name] = (dep, store, client)

    def close(self) -> None:
        for _, store, client in self.peers.values():
            client.close()
            store.close()


def run_case(case: dict, tmp: pathlib.Path, schemas: Schemas) -> list[str]:
    """Runs one case; returns its failures (empty when it passes)."""
    fails: list[str] = []
    world = World(tmp)
    prev_cursor = [None]
    try:
        for i, step in enumerate(case["steps"]):
            at = f"{case['id']} step {i + 1} ({step['do']})"

            def sfail(m: str) -> None:
                fails.append(f"{at}: {m}")

            do = step["do"]
            if do in OPS:
                _upload(step, world, schemas, sfail)
            elif do == "catch_up":
                after = prev_cursor[0] if step.get("after") == "$previous" else step.get("after")
                _catch_up(step, world, schemas, sfail, after, prev_cursor)
            elif do == "sync":
                _sync(step, world, sfail)
            elif do == "compact":
                store = world.peers[step["peer"]][1]
                with store.transaction() as tx:
                    tx.compact()
            elif do == "delete_record":
                store = world.peers[step["peer"]][1]
                with store.transaction() as tx:
                    tx.tombstone(step["observation_id"])
            elif do == "retire_on_peer":
                store = world.peers[step["peer"]][1]
                with store.transaction() as tx:
                    tx.retire(step["source"])
            elif do == "delete_source":
                dep, store, _ = world.peers[step["peer"]]
                dep.sources[step["source"]]["retired"] = True
                with store.transaction() as tx:
                    tx.retire(step["source"])
            elif do == "assert_converged":
                ds = [world.peers[n][1].state_digest() for n in step["peers"]]
                same = all(d == ds[0] for d in ds)
                if step.get("same") is False and same:
                    sfail("peers agree, expected them to differ")
                if step.get("same") is not False and not same:
                    sfail(f"peers differ: {', '.join(step['peers'])}")
            elif do == "revoke":
                world.registry[step["credential"]]["revoked"] = True
            elif do == "consent":
                for dep in world.deps.values():
                    sr = dep.sources.get(step["source"])
                    if sr is None:
                        continue
                    if step["state"] == "granted":
                        sr["consent_record"] = {"source_id": sr["source_id"], "granted_by": step.get("granted_by", "holder"),
                                                "granted_at": dep.now,
                                                "notice_version": step.get("notice_version", "coverage-consent-1"),
                                                "scope": "deployment_storage"}
                    elif step["state"] == "withdrawn":
                        sr["consent_record"] = {**sr.get("consent_record", {}), "withdrawn_at": dep.now}
                    else:
                        sr.pop("consent_record", None)
                    if "consent_record" in sr and not schemas.ok("ConsentRecord", sr["consent_record"]):
                        sfail(f"consent record: {schemas.errors('ConsentRecord', sr['consent_record'])}")
            elif do == "contact":
                for dep in world.deps.values():
                    if step["source"] in dep.sources:
                        dep.sources[step["source"]]["contact_opt_in"] = step["on"]
            elif do == "storage":
                world.peers[step["peer"]][1].faults.begin = not step["up"]
            elif do == "overload":
                world.deps[step["deployment"]].admission.forced = step["on"]
            elif do == "advance":
                for dep in world.deps.values():
                    dep.now += step["seconds"]
                for _, store, _ in world.peers.values():
                    with store.transaction() as tx:
                        tx.prune()
            elif do == "mint":
                src = next((x for d in read_json("cases/world.json")["deployments"] for x in d["sources"]
                            if x["source_id"] == step["source"]), None)
                if src is None:
                    sfail(f"source {step['source']} is not in the world")
                elif may_create_credential(step["actor"], src) is not step["allowed"]:
                    sfail(f"{step['actor']} on {step['source']}: allowed is {not step['allowed']}, expected {step['allowed']}")
            elif do == "read":
                dep, store, _ = world.peers[step["peer"]]
                recs = read_records(store, dep.sources.get, step["reader"])
                if "count" in step and len(recs) != step["count"]:
                    sfail(f"{len(recs)} records read, expected {step['count']}")
                for inc in step.get("include", []):
                    if not any(subset(inc, r) for r in recs):
                        sfail(f"no record read matches {inc}")
                for exc in step.get("exclude", []):
                    if any(subset(exc, r) for r in recs):
                        sfail(f"a record read matches {exc}")
                for k in step.get("absent_keys", []):
                    if has_key_deep(recs, k):
                        sfail(f"a record read carries {k}")
                if "order" in step and (len(recs) != len(step["order"])
                                        or not all(subset(o, r) for o, r in zip(step["order"], recs))):
                    sfail(f"the records come in this order: {[(r['captured_at'], r['position']['lat']) for r in recs]}")
            elif do == "assert_records":
                _assert_records(step, world, schemas, sfail)
            else:
                sfail("step not served by this slice")
    finally:
        world.close()
    return fails


def _upload(step: dict, world: World, schemas: Schemas, sfail) -> None:
    op, path, req_schema = OPS[step["do"]]
    body = step.get("body")
    if "from_fixture" in step:
        body = read_json(f"fixtures/{step['from_fixture']}")
    if "generate" in step:
        body = {"observations": generate(step["generate"])} if step["do"] == "native_upload" else {"data": generate(step["generate"])}
    valid = schemas.ok(req_schema, body)
    if step.get("schema_invalid") and valid:
        sfail("marked schema_invalid, and the schema accepts it")
    if not step.get("schema_invalid") and not valid:
        sfail(f"body does not match the schema: {schemas.errors(req_schema, body)}")
    wire = dumps(body).encode("utf-8")
    if step.get("bytes", 0) > len(wire):
        wire += b" " * (step["bytes"] - len(wire))  # the declared size on the wire
    headers = {"content-type": "application/json"}
    cred = step.get("credential")
    if cred is not None:
        if step["do"] == "adapter_upload":
            headers["x-api-key"] = cred
        else:
            headers["authorization"] = f"Bearer {cred}"
    client = world.peers[step["peer"]][2]
    r = client.post(PREFIX + path, content=wire, headers=headers)
    e = step["expect"]
    if r.status_code not in schemas.statuses[op]:
        sfail(f"status {r.status_code} is not declared for {op}")
    if r.status_code != e["status"]:
        sfail(f"status {r.status_code}, expected {e['status']}: {r.text[:300]}")
    got = r.json()
    retry_after = r.headers.get("retry-after")
    if r.status_code != 200:
        if not schemas.ok("Error", got):
            sfail(f"error body: {schemas.errors('Error', got)}")
        if e.get("code") != got.get("code"):
            sfail(f"error {got.get('code')}, expected {e.get('code')}")
        if "retryable" in e and e["retryable"] is not got.get("retryable"):
            sfail(f"retryable {got.get('retryable')}, expected {e['retryable']}")
        if "retry_after_s" in e and (retry_after is None or int(retry_after) != e["retry_after_s"]):
            sfail(f"Retry-After {retry_after}, expected {e['retry_after_s']}")
        if retry_after is not None and not got.get("retryable"):
            sfail("Retry-After on an answer that is not retryable")
        return
    if e.get("code"):
        sfail(f"expected error {e['code']}, got {r.status_code}")
    if retry_after is not None:
        sfail("Retry-After on a 200")
    if not schemas.ok("UploadResult", got):
        sfail(f"answer does not match UploadResult: {schemas.errors('UploadResult', got)}")
    if "durable" in e and got.get("durable") is not e["durable"]:
        sfail("durable")
    for k, v in (e.get("counts") or {}).items():
        if got.get(k) != v:
            sfail(f"{k} is {got.get(k)}, expected {v}")
    if got["accepted"] + got["duplicate"] + got["rejected"] + got["ignored"] != len(got["results"]):
        sfail("counts do not add up to the results")
    for want in e.get("results", []):
        have = got["results"][want["index"]] if want["index"] < len(got["results"]) else None
        if have is None or not subset(want, have):
            sfail(f"result {want['index']} is {have}, expected {want}")
    if "body_fixture" in e:
        expected = dumps(read_json(f"fixtures/{e['body_fixture']}"))
        if r.text != expected:
            sfail(f"fixtures/{e['body_fixture']} is not the body:\n  got  {r.text}\n  want {expected}")


def _assert_records(step: dict, world: World, schemas: Schemas, sfail) -> None:
    _, store, _ = world.peers[step["peer"]]
    recs = store.eligible_records()
    if "count" in step and len(recs) != step["count"]:
        sfail(f"{step['peer']} holds {len(recs)} eligible records, expected {step['count']}")
    for rec in recs:
        if not schemas.ok("Observation", rec):
            sfail(f"a stored record does not match Observation: {schemas.errors('Observation', rec)}")
    for inc in step.get("include", []):
        if not any(subset(inc, r) for r in recs):
            sfail(f"no record matches {inc}")
    for exc in step.get("exclude", []):
        if any(subset(exc, r) for r in recs):
            sfail(f"a record matches {exc}")
    for k in step.get("absent_keys", []):
        if has_key_deep(recs, k):
            sfail(f"a stored record carries {k}")
    if "ids" in step and [r["observation_id"] for r in recs] != sorted(step["ids"]):
        sfail(f"ids {[r['observation_id'] for r in recs]}")
    if "sources" in step and sorted({r["source_id"] for r in recs}) != sorted(step["sources"]):
        sfail("stored under another source")
    if "count_all" in step and store.count_all() != step["count_all"]:
        sfail(f"{step['peer']} holds {store.count_all()} records in all, expected {step['count_all']}")
    if "tombstones" in step and store.tombstone_count() != step["tombstones"]:
        sfail(f"{step['peer']} keeps {store.tombstone_count()} tombstones, expected {step['tombstones']}")
    if "retired" in step and store.retired_count() != step["retired"]:
        sfail(f"{step['peer']} keeps {store.retired_count()} retirements, expected {step['retired']}")


def _get_page(client, credential, after, limit):
    params = {"limit": str(limit)}
    if after is not None:
        params["after"] = after
    headers = {"authorization": f"Bearer {credential}"} if credential is not None else {}
    return client.get(PREFIX + "/federation/events", params=params, headers=headers)


def _catch_up(step: dict, world: World, schemas: Schemas, sfail, after, prev_cursor) -> None:
    op = "catchUpCoverageEvents"
    r = _get_page(world.peers[step["peer"]][2], step.get("credential"), after, step.get("limit", 100))
    got = r.json()
    if r.status_code == 200:
        prev_cursor[0] = got.get("next_cursor")
    e = step["expect"]
    if r.status_code not in schemas.statuses[op]:
        sfail(f"status {r.status_code} is not declared for {op}")
    if r.status_code != e["status"]:
        sfail(f"status {r.status_code}, expected {e['status']}: {r.text[:300]}")
    if r.status_code != 200:
        if not schemas.ok("Error", got):
            sfail(f"error body: {schemas.errors('Error', got)}")
        if e.get("code") != got.get("code"):
            sfail(f"error {got.get('code')}, expected {e.get('code')}")
        if "retryable" in e and e["retryable"] is not got.get("retryable"):
            sfail(f"retryable {got.get('retryable')}, expected {e['retryable']}")
        return
    if e.get("code"):
        sfail(f"expected error {e['code']}, got 200")
    if not schemas.ok("CatchUpPage", got):
        sfail(f"answer does not match CatchUpPage: {schemas.errors('CatchUpPage', got)}")
    types = [x["type"] for x in got["events"]]
    if "event_types" in e and types != e["event_types"]:
        sfail(f"event types {types}")
    if "event_count" in e and len(got["events"]) != e["event_count"]:
        sfail(f"{len(got['events'])} events, expected {e['event_count']}")
    if "has_more" in e and got["has_more"] is not e["has_more"]:
        sfail(f"has_more {got['has_more']}")
    if "body_fixture" in e:
        expected = dumps(read_json(f"fixtures/{e['body_fixture']}"))
        if r.text != expected:
            sfail(f"fixtures/{e['body_fixture']} is not the body:\n  got  {r.text}\n  want {expected}")


def _sync(step: dict, world: World, sfail) -> None:
    source_client = world.peers[step["from"]][2]
    target = world.peers[step["to"]][1]

    def fetch(cursor, limit):
        r = _get_page(source_client, step.get("credential"), cursor, limit)
        return r.status_code, r.json()

    r = pull(target, fetch, step["from"], limit=step.get("limit", 100), max_pages=step.get("max_pages"))
    e = step["expect"]
    if "pages" in e and r["pages"] != e["pages"]:
        sfail(f"{r['pages']} pages, expected {e['pages']}")
    if "done" in e and bool(r.get("done")) is not e["done"]:
        sfail(f"done {r.get('done')}, expected {e['done']}")
    if "status" in e and r.get("status") != e["status"]:
        sfail(f"status {r.get('status')}, expected {e['status']}")
    if "code" in e and (r.get("error") or {}).get("code") != e["code"]:
        sfail(f"code {(r.get('error') or {}).get('code')}, expected {e['code']}")
