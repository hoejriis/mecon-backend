"""The README's route table ("Routes") against the app: every route the core can serve is in it, with the operation,
the contract and the config table that serves it, and nothing else is."""
from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from devices_helpers import account
from helpers import make_cfg
from identity_helpers import rig, token_file  # noqa: F401  (the fixture)
from mecon_core.app import create_app
from mecon_core.config import FleetReceiversConfig
from mecon_core.db import connect, transaction
from mecon_core.devices import api as devices_api
from mecon_core.identity import store as istore
from mecon_core.jobs import api as jobs_api
from mecon_core.logring import Ring
from mecon_core.service import Core
from send_world import ports

ROOT = Path(__file__).resolve().parents[2]
ROW = re.compile(r"\| `(GET|POST|WS) (/\S+)` \| (?:`(\w+)`|-) \| (?:internal|\[[\w-]+\]\(\.\./(contracts/\S+)\)) \| (.+?) \|")
# The admin-api operation the core names apart from reader-core's: the table gives the contract's own name.
CONTRACT_NAME = {"readInstanceEvents": "readEvents"}
NOT_IN_A_CONTRACT = {"readCustodyStatus"}


def table() -> dict[tuple[str, str], tuple[str | None, str | None, str]]:
    section = (ROOT / "core/README.md").read_text("utf-8").split("\n## Routes\n")[1].split("\n## ")[0]
    lines = [x for x in section.splitlines() if x.startswith("| `")]
    rows = [ROW.fullmatch(x) for x in lines]
    assert all(rows), [x for x, m in zip(lines, rows) if m is None]
    out = {(m[1], m[2]): (m[3], m[4], m[5].strip("`")) for m in rows}
    assert len(out) == len(lines), "a route stands twice in the table"
    return out


def served(app) -> dict[tuple[str, str], str | None]:
    """Each route of ``app``: its operation, or None for a route that is no ``core_operation``."""
    out = {}
    for r in app.routes:
        op = getattr(r.endpoint, "core_operation", None)
        for method in set(getattr(r, "methods", None) or {"WS"}) - {"HEAD"}:
            out[method, r.path] = op and op[0]
    return out


@pytest.fixture
def apps(rig, tmp_path):  # noqa: F811
    """The routes of a core with no optional table, of one with ``[identity]``, and what each other part adds to it."""
    def app(**kw):
        return served(create_app(rig.core, close_on_shutdown=False, **{"identity": rig.identity, **kw}))
    base = app()
    enrolments = devices_api.Enrolments("peer-test", {})
    parts = {"[enrolment]": {"enrolments": enrolments}, "[device_jobs]": {"device_jobs": jobs_api.DeviceJobs("p")},
             "[custody]": {"custody": SimpleNamespace()}, "[broker]": {"broker": SimpleNamespace(hold=SimpleNamespace())},
             "nothing yet": {"sends": ports()}}
    added = {name: {k: v for k, v in app(**kw).items() if k not in base} for name, kw in parts.items()}
    (tmp_path / "plain").mkdir()
    plain = Core(make_cfg(tmp_path / "plain")).open()
    always = served(create_app(plain, close_on_shutdown=False))
    plain.close()
    (tmp_path / "receivers").mkdir()
    path, _ = token_file(tmp_path / "receivers")
    cfg = make_cfg(tmp_path / "receivers")
    object.__setattr__(cfg, "fleet_receivers", FleetReceiversConfig(token_file=path, owner_account_id="acc_" + "0" * 32))
    core = Core(cfg).open()
    added["[fleet_receivers]"] = {k: v for k, v in served(create_app(core, close_on_shutdown=False)).items()
                                  if k not in always}
    core.close()
    base.update(app(ring=Ring(10)))  # ``serve`` always passes its log ring
    return always, base, added


def test_the_table_holds_every_route_and_names_what_serves_it(apps):
    always, base, added = apps
    rows = table()
    assert set(rows) == set(base) | {k for part in added.values() for k in part}
    assert {k for k, r in rows.items() if r[2] == "always"} == set(always)
    for name, part in added.items():
        assert part and {k for k, r in rows.items() if r[2] == name} == set(part), name


def test_each_operation_is_the_apps_and_stands_in_its_contract(apps):
    _, base, added = apps
    routes = {**base, **{k: v for part in added.values() for k, v in part.items()}}
    for key, (op, contract, _) in table().items():
        if contract is not None:
            assert (ROOT / contract).is_file(), key
        if op is not None:
            assert re.search(rf"operationId: {op}\b", (ROOT / contract).with_name("openapi.yaml").read_text("utf-8")), key
        name = routes[key]
        if name is not None and name not in NOT_IN_A_CONTRACT:
            assert op == CONTRACT_NAME.get(name, name), key


def test_a_route_marked_with_a_table_the_core_does_not_have_answers_404(rig):  # noqa: F811
    """The routes that exist without their table: each refuses a live caller with 404 on a core with ``[identity]``."""
    rows = {k: r[2] for k, r in table().items()
            if r[2] in ("[coverage_sources]", "[assignment_offers]", "[leases]", "[endpoints]")}
    assert len(set(rows.values())) == 4
    conn = connect(rig.core.path("core"))
    with transaction(conn):
        who = account(conn, "someone")
        ref = istore.create_session(conn, who, int(rig.clock())).session_ref
    conn.close()
    caller = {"caller": {"user_id": who, "session_ref": ref}}
    extra = {"/coverage-sources/get": {"source_id": "s"}, "/coverage-sources/consent": {"source_id": "s"},
             "/coverage-sources/withdraw": {"source_id": "s"}, "/coverage-sources/rotate": {"source_id": "s"},
             "/coverage-sources/revoke": {"source_id": "s", "credential_id": "c"},
             "/reader/assignment-offers/decline": {"offer_id": "o", "idempotency_key": "k"},
             "/reader/endpoint-discovery/grant": {"audience_instance_id": "inst-a"}}
    plain = {"/reader/endpoint-discovery/catalogue", "/reader/endpoint-discovery/identity"}
    headers = {"Authorization": f"Bearer {rig.token}"}
    for (method, path), name in rows.items():
        if path == "/reader/endpoint-discovery/exchange":  # needs a well-formed grant: test_endpoint_exchange.py
            continue
        body = {} if path in plain else {**caller, **extra.get(path, {})}
        r = rig.client.request(method, path, json=body, headers=headers)
        assert r.status_code == 404 and r.json()["code"] == "not_found", (path, name, r.status_code, r.text)
