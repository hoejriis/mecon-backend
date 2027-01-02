"""reader-core's sends on the core (contracts/reader-core/v1, "Sends"): one attempt and one job per caller and
``client_attempt_id``, the order of the refusals with nothing left behind, attempts read by their maker alone, the
channel conversation and the status moves. The published cases are replayed in
reader-backend/tests/test_core_interop.py."""
from __future__ import annotations

import json
import sqlite3

import pytest
from starlette.testclient import TestClient

from devices_helpers import account, assign, device, fleet, member, tx, unassign
from helpers import make_cfg
from identity_helpers import ORIGIN, BASE_URL, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.db import connect
from mecon_core.devices import store as dstore
from mecon_core.errors import CoreUnavailable
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.messaging import api as messaging_api
from mecon_core.service import Core
from mecon_core.tokens import store as tstore
from send_world import ports

CREATE = "/reader/send-attempts/create"
GET = "/reader/send-attempts/get"
NOT_FOUND = {"code": "not_found", "retryable": False}
CONFLICT = {"code": "conflict", "retryable": False}


def refusal(code: str) -> dict:
    return {"code": code, "retryable": False}


class World:
    """Fleets north (owner nora) and south. alice (an Instance Admin, so she can mint agent tokens) holds dev_a, bram
    dev_b. alice's identities: ``idn_alice`` sends, ``idn_rx`` only receives, ``idn_spare`` no Companion carries."""

    def __init__(self, rig, send_ports) -> None:
        self.rig, self.directory, self.packets = rig, send_ports.directory, send_ports.packets
        self.c = connect(rig.core.path("core"))
        self.now = int(rig.clock())
        self.id = {n: account(self.c, n, admin=n == "alice") for n in ("alice", "bram", "nora")}
        self.north = fleet(self.c, self.id["nora"], "north", self.now)
        self.south = fleet(self.c, self.id["nora"], "south", self.now)
        for n in ("alice", "bram"):
            member(self.c, self.north, self.id[n], now=self.now)
        self.dev = {k: device(self.c, self.north, label=k, now=self.now) for k in ("a", "b")}
        assign(self.c, self.dev["a"], self.id["alice"], self.now)
        assign(self.c, self.dev["b"], self.id["bram"], self.now)
        a, b = self.id["alice"], self.id["bram"]
        self.directory.identities = {
            "idn_alice": (a, self.dev["a"], True, "alice"), "idn_rx": (a, self.dev["a"], False, "rx"),
            "idn_spare": (a, None, False, "spare"), "idn_bram": (b, self.dev["b"], True, "bram")}
        self.directory.targets = {(n, kind, target): target for n in (a, b)
                                  for kind, target in (("contact", "bob"), ("channel", "public"), ("channel", "ops"))}
        self.directory.targets[(b, "contact", "erin")] = "erin"
        self.ref = {n: self.session(n) for n in self.id}

    def session(self, who: str) -> dict:
        s = tx(self.c, istore.create_session, self.id[who], self.now)
        return {"user_id": self.id[who], "session_ref": s.session_ref}

    def request(self, n: str = "1", *, identity: str = "idn_alice", kind: str = "contact", target: str = "bob",
                text: str = "hello", **extra) -> dict:
        return {"client_draft_id": f"drf_{n}", "client_attempt_id": f"cat_{n}", "identity_id": identity,
                "target": {"kind": kind, "id": target}, "content": {"kind": "text", "text": text}, **extra}

    def send(self, who: str = "alice", n: str = "1", *, caller: dict | None = None, **kw):
        return self.rig.post(CREATE, {"caller": caller or self.ref[who], "request": self.request(n, **kw)})

    def get(self, who: str, attempt_id: str):
        return self.rig.post(GET, {"caller": self.ref[who], "attempt_id": attempt_id})

    def recorded(self) -> tuple[int, int, int]:
        """(attempts, jobs, conversations) in the database."""
        return tuple(self.c.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
                     for t in ("messaging_send_attempts", "jobs_jobs", "messaging_conversations"))

    def token(self, *, areas=("send",), access="write", rate: int = 120, fleet_id: str | None = None) -> dict:
        spec = {"class": "agent", "label": "agent", "binding": {"areas": list(areas), "access": access},
                "rate_limit_per_min": rate, **({} if fleet_id is None else {"fleet_id": fleet_id})}
        row, _ = tx(self.c, tstore.mint, self.id["alice"], spec, self.now)
        return {"user_id": self.id["alice"], "session_ref": row.id}


@pytest.fixture
def w(tmp_path):
    clock = Clock()
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    mailer, send_ports = Recorder(), ports()
    ident = identity_api.Identity(core, cfg, mailer=mailer, clock=clock, sweep_s=3600)
    app = create_app(core, close_on_shutdown=False, identity=ident, sends=send_ports)
    with TestClient(app) as client:
        world = World(Rig(core, ident, client, token, clock, mailer), send_ports)
        yield world
        world.c.close()
    core.close()


def test_a_new_attempt_is_queued_reads_back_and_is_one_job(w):
    r = w.send()
    assert r.status_code == 201, r.text
    a = r.json()
    at = a["created_at"]
    assert a == {"id": a["id"], "client_attempt_id": "cat_1", "path": "backend", "identity_id": "idn_alice",
                 "status": "queued", "created_at": at, "updated_at": at,
                 "status_evidence": {"accepted_at": at, "first_transmitted_at": None, "transmissions": 0,
                                     "acked_at": None, "detail": None, "source": "device"}}
    g = w.get("alice", a["id"])
    assert (g.status_code, g.json()) == (200, a)
    [(caller, dev, key, command, state)] = w.c.execute(
        "SELECT caller, device, idempotency_key, command, state FROM jobs_jobs").fetchall()
    assert (caller, dev, key, state) == (w.id["alice"], w.dev["a"], a["id"], "accepted")
    assert json.loads(command) == {"op": "message.send",
                                   "args": {"kind": "direct", "target": "bob", "text": "hello"}}
    assert w.recorded() == (1, 1, 0)


def test_a_send_does_not_void_the_workers_leases(w):
    boot = lambda: w.c.execute("SELECT value FROM jobs_counters WHERE name = 'boot'").fetchone()[0]  # noqa: E731
    before = boot()
    assert w.send().status_code == 201
    assert boot() == before


def test_a_repeat_after_a_503_whose_send_was_committed_gets_that_attempt_and_no_second_job(w, monkeypatch):
    write, lost = w.rig.identity.write, []

    async def answer_lost(job):
        out = await write(job)
        if not lost:
            lost.append(out)
            raise CoreUnavailable("the answer was lost after the commit")
        return out
    monkeypatch.setattr(w.rig.identity, "write", answer_lost)
    first = w.send()
    assert first.status_code == 503 and w.recorded() == (1, 1, 0)
    for _ in range(2):
        again = w.send()
        assert (again.status_code, again.json()) == (200, lost[0][1])
    assert w.recorded() == (1, 1, 0) and len(w.packets.sends) == 1


def test_a_503_before_the_commit_leaves_nothing_and_the_repeat_sends_once(w, monkeypatch):
    command = w.packets.command

    def unavailable(conn, send):
        raise CoreUnavailable("no packet now")
    monkeypatch.setattr(w.packets, "command", unavailable)
    assert w.send(kind="channel", target="public").status_code == 503
    assert w.recorded() == (0, 0, 0)
    monkeypatch.setattr(w.packets, "command", command)
    assert w.send(kind="channel", target="public").status_code == 201
    assert w.recorded() == (1, 1, 1)


def test_a_job_the_store_refuses_rolls_the_whole_send_back(w, monkeypatch):
    monkeypatch.setattr(w.packets, "command", lambda conn, send: {"op": "no.such", "args": {}})
    r = w.send(kind="channel", target="public")
    assert (r.status_code, r.json()["code"]) == (503, "core_unavailable")
    assert w.recorded() == (0, 0, 0)


@pytest.mark.parametrize("change", [{"text": "other"}, {"target": "public", "kind": "channel"}, {"identity": "idn_rx"},
                                    {"client_draft_id": "drf_other"}], ids=["text", "target", "identity", "draft"])
def test_the_same_id_with_another_request_conflicts_and_adds_nothing(w, change):
    made = w.send()
    assert made.status_code == 201
    r = w.send(**change)
    assert (r.status_code, r.json()) == (409, CONFLICT)
    assert w.recorded() == (1, 1, 0)
    again = w.send()
    assert (again.status_code, again.json()) == (200, made.json())


def test_a_second_identity_with_the_same_id_conflicts(w):
    w.directory.identities["idn_two"] = (w.id["alice"], w.dev["a"], True, "two")
    assert w.send().status_code == 201
    r = w.send(identity="idn_two")
    assert (r.status_code, r.json()) == (409, CONFLICT)


REFUSED = {
    "foreign identity": ({"identity": "idn_bram"}, 404, "not_found"),
    "missing identity": ({"identity": "idn_missing"}, 404, "not_found"),
    "another's contact": ({"target": "erin"}, 404, "not_found"),
    "missing channel": ({"kind": "channel", "target": "nope"}, 404, "not_found"),
    "receive only": ({"identity": "idn_rx"}, 403, "identity_receive_only"),
    "no Companion": ({"identity": "idn_spare"}, 403, "identity_device_absent"),
    "scope": ({"scope_id": "scp_1"}, 422, "scope_not_available"),
    "over budget": ({"text": "x" * 95}, 422, "over_budget"),
    "empty text": ({"text": ""}, 422, "invalid"),
    "lone surrogate": ({"text": "\ud800"}, 422, "invalid"),
    "target kind": ({"kind": "room"}, 422, "invalid"),
    "extra member": ({"extra": 1}, 422, "invalid"),
}


@pytest.mark.parametrize("name", REFUSED)
def test_a_refused_send_leaves_nothing(w, name):
    change, status, code = REFUSED[name]
    body = {"caller": w.ref["alice"], "request": w.request(**change)}
    for _ in range(2):
        # sent as bytes: a lone surrogate travels only escaped
        r = w.rig.client.post(CREATE, content=json.dumps(body).encode(), headers=w.rig.auth())
        assert (r.status_code, r.json()["code"]) == (status, code), r.text
    assert w.recorded() == (0, 0, 0) and w.packets.sends == []


@pytest.mark.parametrize("body", [{}, {"request": {}}, {"caller": {"user_id": "u", "session_ref": "s"}},
                                  {"caller": {"user_id": "u", "session_ref": "s"}, "request": []},
                                  {"caller": {"user_id": "u", "session_ref": "s"}, "request": {}, "extra": 1},
                                  {"caller": {"user_id": "u"}, "request": {}}])
def test_a_broken_envelope_is_malformed(w, body):
    r = w.rig.post(CREATE, body)
    assert (r.status_code, r.json()) == (422, {"code": "malformed_request", "retryable": False})
    assert w.recorded() == (0, 0, 0)


def test_the_order_of_the_refusals(w):
    long = "x" * 95
    steps = [({"identity": "idn_bram", "scope_id": "s", "text": long}, "not_found"),
             ({"identity": "idn_rx", "scope_id": "s", "text": long}, "identity_receive_only"),
             ({"identity": "idn_spare", "scope_id": "s", "text": long}, "identity_device_absent"),
             ({"scope_id": "s", "text": long}, "scope_not_available"),
             ({"text": long}, "over_budget")]
    for change, code in steps:
        assert w.send(**change).json()["code"] == code, change
    w.directory.enabled = False
    assert w.send(identity="idn_bram").json()["code"] == "not_found"
    assert w.send(target="erin").json()["code"] == "not_found"
    for identity in ("idn_alice", "idn_rx", "idn_spare"):
        r = w.send(identity=identity, scope_id="s", text=long)
        assert (r.status_code, r.json()) == (403, refusal("sending_disabled"))
    assert w.recorded() == (0, 0, 0)


CHANGED = {
    "sending off": (lambda w: setattr(w.directory, "enabled", False), "sending_disabled"),
    "device unassigned": (lambda w: unassign(w.c, w.dev["a"], w.now), "identity_device_absent"),
    "device revoked": (lambda w: tx(w.c, dstore.import_revoke, w.dev["a"]), "identity_device_absent"),
    "receive only": (lambda w: w.directory.identities.update(idn_alice=(w.id["alice"], w.dev["a"], False, "alice")),
                     "identity_receive_only"),
    "identity gone": (lambda w: w.directory.identities.pop("idn_alice"), "not_found"),
    "target gone": (lambda w: w.directory.targets.pop((w.id["alice"], "contact", "bob")), "not_found"),
}


@pytest.mark.parametrize("name", CHANGED)
def test_a_held_attempt_is_answered_whatever_changed_since(w, name):
    change, code = CHANGED[name]
    made = w.send()
    assert made.status_code == 201
    change(w)
    again, other, new = w.send(), w.send(text="other"), w.send("alice", "2")
    assert (again.status_code, again.json()) == (200, made.json())
    assert (other.status_code, other.json()) == (409, CONFLICT)
    assert new.json() == refusal(code)
    assert w.recorded() == (1, 1, 0) and len(w.packets.sends) == 1


def test_a_held_attempt_is_answered_before_the_scope_and_the_budget(w):
    assert w.send().status_code == 201
    for change in ({"scope_id": "scp_1"}, {"text": "x" * 95}):
        r = w.send(**change)
        assert (r.status_code, r.json()) == (409, CONFLICT)


def test_a_fleet_bound_token_gets_the_accounts_held_attempt(w):
    made = w.send()
    r = w.send(caller=w.token(fleet_id=w.south))
    assert (r.status_code, r.json()) == (200, made.json())


def test_the_budget_counts_utf8_bytes_and_the_channel_label(w):
    r = w.send(text="é" * 48)
    assert (r.status_code, r.json()["used_bytes"], r.json()["budget"]["max_bytes"]) == (422, 96, 94)
    r = w.send(kind="channel", target="public", text="x" * 88)
    assert r.json()["budget"]["overhead"]["sender_label_bytes"] == 7 and r.json()["budget"]["max_bytes"] == 87
    assert w.send("alice", "2", text="é" * 47).status_code == 201
    assert w.send("alice", "3", kind="channel", target="public", text="x" * 87).status_code == 201


def test_a_revoked_device_carries_nothing(w):
    tx(w.c, dstore.import_revoke, w.dev["a"])
    r = w.send()
    assert (r.status_code, r.json()) == (403, refusal("identity_device_absent"))
    assert w.recorded() == (0, 0, 0)


def test_an_ended_session_sends_and_reads_nothing(w):
    attempt_id = w.send().json()["id"]
    s = w.c.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ?",
                    (w.ref["alice"]["session_ref"],)).fetchone()[0]
    tx(w.c, istore.end_session, s, "revoked", w.now)
    for r in (w.send("alice", "2"), w.send(), w.get("alice", attempt_id)):
        assert (r.status_code, r.json()["code"]) == (403, "session_ended")
    assert w.recorded() == (1, 1, 0)


def test_attempt_ids_are_the_callers_own(w):
    mine = w.send("alice", "1").json()
    theirs = w.send("bram", "1", identity="idn_bram")
    assert theirs.status_code == 201 and theirs.json()["id"] != mine["id"]
    for who, attempt_id in (("bram", mine["id"]), ("alice", theirs.json()["id"]), ("nora", mine["id"]),
                            ("alice", "att_missing")):
        r = w.get(who, attempt_id)
        assert (r.status_code, r.json()) == (404, NOT_FOUND), who
    assert w.get("bram", theirs.json()["id"]).status_code == 200
    assert w.recorded() == (2, 2, 0)


def test_a_device_taken_away_takes_its_attempts_from_both_holders(w):
    attempt_id = w.send().json()["id"]
    unassign(w.c, w.dev["a"], w.now)
    assert w.get("alice", attempt_id).status_code == 404
    r = w.send("alice", "2")
    assert (r.status_code, r.json()) == (403, refusal("identity_device_absent"))
    unassign(w.c, w.dev["b"], w.now)
    assign(w.c, w.dev["a"], w.id["bram"], w.now)
    assert w.get("bram", attempt_id).status_code == 404
    assert w.recorded() == (1, 1, 0)


def test_an_agent_token_needs_the_send_area_write_access_and_its_fleet(w):
    for caller in (w.token(areas=("messaging",)), w.token(access="read"), w.token(fleet_id=w.south)):
        r = w.send(caller=caller)
        assert (r.status_code, r.json()) == (404, NOT_FOUND)
    r = w.send(identity="idn_spare", caller=w.token(fleet_id=w.south))
    assert (r.status_code, r.json()) == (404, NOT_FOUND)
    assert w.recorded() == (0, 0, 0)
    made = w.send(caller=w.token(fleet_id=w.north))
    assert made.status_code == 201
    outside = w.rig.post(GET, {"caller": w.token(access="read", fleet_id=w.south), "attempt_id": made.json()["id"]})
    assert (outside.status_code, outside.json()) == (404, NOT_FOUND)


def test_a_token_over_its_rate_is_told_when_to_retry_and_leaves_nothing(w):
    caller = w.token(rate=1)
    assert w.send(caller=caller).status_code == 201
    r = w.send("alice", "2", caller=caller)
    assert (r.status_code, r.json()["code"]) == (429, "rate_limited")
    assert int(r.headers["retry-after"]) >= 1 and w.recorded() == (1, 1, 0)


def test_a_channel_has_one_conversation_however_often_it_is_sent_to(w):
    assert w.send("alice", "1", kind="channel", target="public").status_code == 201
    assert w.send("alice", "1", kind="channel", target="public").status_code == 200
    assert w.send("alice", "2", kind="channel", target="public", text="again").status_code == 201
    assert w.recorded() == (2, 2, 1)
    assert w.send("alice", "3", kind="channel", target="ops").status_code == 201
    assert w.recorded() == (3, 3, 2)
    seen, cursor = [], None
    for _ in range(3):  # two empty conversations of the same second: a page each, none skipped
        body = {"caller": w.ref["alice"], "limit": 1, **({} if cursor is None else {"cursor": cursor})}
        page = w.rig.post("/reader/conversations/list", body).json()
        seen += [(c["target"]["id"], c["title"], c["unread_count"]) for c in page["items"]]
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert sorted(seen) == [("ops", "ops", 0), ("public", "public", 0)]
    tx(w.c, messaging_api.record_message, device_id=w.dev["a"], identity_id="idn_alice", target_kind="channel",
       target_id="public", title="public", direction="inbound", source_path="backend", text="hi", observed_at=w.now)
    assert w.recorded() == (3, 3, 2)


def test_the_status_moves_only_along_the_state_machine(w):
    contact = w.send("alice", "1").json()["id"]
    channel = w.send("alice", "2", kind="channel", target="public").json()["id"]

    def move(attempt_id, status, **kw):
        return tx(w.c, messaging_api.record_send_status, attempt_id, status, w.now + 5, **kw)

    assert not move("att_missing", "failed")
    assert not move(channel, "acked") and not move(contact, "queued")
    assert move(contact, "duty_held", detail="duty_cycle_hold: r")
    assert move(contact, "transmitted") and move(contact, "timed_out") and move(contact, "acked")
    for status in ("queued", "transmitted", "timed_out", "failed", "unknown", "acked"):
        assert not move(contact, status), status
    a = w.get("alice", contact).json()
    assert (a["status"], a["status_evidence"]["transmissions"], a["status_evidence"]["detail"]) == ("acked", 1, None)
    assert a["status_evidence"]["first_transmitted_at"] and a["status_evidence"]["acked_at"]
    assert a["updated_at"] != a["created_at"]
    assert move(channel, "failed") and not move(channel, "transmitted")


@pytest.mark.parametrize("sql", [
    "UPDATE messaging_send_attempts SET status = 'queued'", "UPDATE messaging_send_attempts SET request = '{}'",
    "UPDATE messaging_send_attempts SET holder_id = 'acc_x'"], ids=["status back", "request", "holder"])
def test_the_schema_holds_the_state_machine_and_the_fixed_columns(w, sql):
    attempt_id = w.send().json()["id"]
    assert tx(w.c, messaging_api.record_send_status, attempt_id, "failed", w.now)
    with pytest.raises(sqlite3.IntegrityError):
        w.c.execute(sql)


def test_without_the_ports_the_routes_are_not_served(tmp_path):
    core = Core(make_cfg(tmp_path)).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder())
    try:
        with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
            for p in (CREATE, GET):
                assert client.post(p, json={}, headers={"Authorization": f"Bearer {token}"}).status_code == 404
    finally:
        core.close()
