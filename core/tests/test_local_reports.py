"""reader-core's local send reports (contracts/reader-core/v1, "Local send reports"): a record and never a send, one
key on one path, listed only when the send went out, and linked to what the core observed in either order of arrival
(``messaging.api.record_observed_outbound``). The published cases are replayed in
reader-backend/tests/test_core_interop.py."""
from __future__ import annotations

import json

import pytest

from devices_helpers import tx, unassign
from mecon_core.messaging import api as messaging_api
from mecon_core.messaging.http import iso
from test_sends import CONFLICT, NOT_FOUND, refusal, w  # noqa: F401

REPORT = "/reader/local-send-reports/create"
PATH_CONFLICT = {"code": "path_conflict", "retryable": False}
H1, H2 = "0123456789ABCDEF", "FEDCBA9876543210"


def body(world, n: str = "1", *, identity: str = "idn_alice", kind: str = "contact", target: str = "bob",
         text: str = "hi", status: str = "transmitted", path: str = "ble", at: int = 0, **extra) -> dict:
    return {"client_draft_id": f"drf_{n}", "client_attempt_id": f"cat_{n}", "identity_id": identity,
            "target": {"kind": kind, "id": target}, "content": {"kind": "text", "text": text}, "local_path": path,
            "status": status, "sent_at": iso(world.now + at), **extra}


def report(world, n: str = "1", who: str = "alice", **kw):
    return world.rig.post(REPORT, {"caller": world.ref[who], "report": body(world, n, **kw)})


def observe(world, *, text: str = "hi", at: int = 0, packet_hash: str | None = None, attempt_id: str | None = None,
            kind: str = "contact", target: str = "bob", identity: str = "idn_alice") -> str:
    return tx(world.c, messaging_api.record_observed_outbound, device_id=world.dev["a"], identity_id=identity,
              target_kind=kind, target_id=target, title=target, text=text, observed_at=world.now + at,
              packet_hash=packet_hash, attempt_id=attempt_id)


def messages(world) -> list[tuple]:
    return world.c.execute("SELECT message_id, source_path, text, attempt_id, packet_hash FROM messaging_messages "
                           "ORDER BY seq").fetchall()


def made(r) -> dict:
    assert r.status_code == 201, r.text
    return r.json()


def linked(world, record_id: str) -> tuple:
    return world.c.execute("SELECT message_id, matched FROM messaging_local_sends WHERE report_id = ?",
                           (record_id,)).fetchone()


def test_a_report_of_a_send_that_went_out_is_one_message_and_transmits_nothing(w):  # noqa: F811
    a = made(report(w, packet_hash=H1.lower()))
    at = a["created_at"]
    assert a == {"id": a["id"], "client_attempt_id": "cat_1", "path": "ble", "identity_id": "idn_alice",
                 "status": "transmitted", "matched": False, "message_id": a["message_id"], "backend_transmissions": 0,
                 "created_at": at, "updated_at": at}
    assert messages(w) == [(a["message_id"], "ble", "hi", a["id"], H1)]
    assert w.recorded() == (0, 0, 1) and w.packets.sends == []
    again = report(w, packet_hash=H1)  # the hash in either case is the same report
    assert (again.status_code, again.json()) == (200, a)
    assert len(messages(w)) == 1


def test_a_usb_report_is_listed_as_unknown(w):  # noqa: F811
    a = made(report(w, path="usb", status="acked"))
    assert a["path"] == "usb" and messages(w)[0][1] == "unknown"


def test_a_channel_is_never_acked(w):  # noqa: F811
    a = made(report(w, kind="channel", target="public", status="acked"))
    assert a["status"] == "transmitted" and a["message_id"]


@pytest.mark.parametrize("status", ["failed", "timed_out", "unknown"])
def test_a_report_of_a_send_that_did_not_certainly_go_out_adds_no_message(w, status):  # noqa: F811
    observed = observe(w)
    a = made(report(w, status=status))
    assert (a["status"], a["message_id"], a["matched"]) == (status, None, False)
    assert [m[0] for m in messages(w)] == [observed] and messages(w)[0][3] is None
    later = observe(w, text="hi", packet_hash=H1)
    assert linked(w, a["id"]) == (None, 0) and later != observed
    assert w.recorded()[:2] == (0, 0)


@pytest.mark.parametrize("change", [dict(text="other"), dict(status="failed"), dict(target="public", kind="channel"),
                                    dict(packet_hash=H1), dict(at=1), dict(path="usb")],
                         ids=["text", "status", "target", "hash", "sent_at", "path"])
def test_the_same_id_with_another_report_conflicts_and_adds_nothing(w, change):  # noqa: F811
    first = made(report(w))
    r = report(w, **change)
    assert (r.status_code, r.json()) == (409, CONFLICT)
    assert (report(w).json(), len(messages(w))) == (first, 1)


def test_a_key_is_the_callers_own(w):  # noqa: F811
    mine = made(report(w))
    theirs = made(report(w, who="bram", identity="idn_bram"))
    assert mine["id"] != theirs["id"]


@pytest.mark.parametrize("move", [(), ("transmitted",), ("duty_held",), ("failed",), ("unknown",)],
                         ids=["queued", "transmitted", "relayed and held", "failed", "unknown"])
def test_a_report_for_a_key_that_holds_a_backend_attempt_is_path_conflict(w, move):  # noqa: F811
    attempt_id = w.send().json()["id"]
    for s in move:  # a relayed send is a Backend attempt, whatever carries it
        assert tx(w.c, messaging_api.record_send_status, attempt_id, s, w.now, detail="duty_cycle_hold: r")
    before = messages(w)
    r = report(w)
    assert (r.status_code, r.json()) == (409, PATH_CONFLICT)
    assert messages(w) == before and w.c.execute("SELECT count(*) FROM messaging_local_sends").fetchone() == (0,)


@pytest.mark.parametrize("status", ["transmitted", "failed"])
def test_a_send_for_a_key_that_holds_a_report_is_path_conflict(w, status):  # noqa: F811
    made(report(w, status=status))
    r = w.send()
    assert (r.status_code, r.json()) == (409, PATH_CONFLICT)
    assert w.recorded()[:2] == (0, 0) and w.packets.sends == []


@pytest.mark.parametrize("change,answer", [
    (dict(identity="idn_bram"), (404, NOT_FOUND)), (dict(identity="idn_missing"), (404, NOT_FOUND)),
    (dict(target="erin"), (404, NOT_FOUND)), (dict(identity="idn_rx"), (403, refusal("identity_receive_only"))),
    (dict(identity="idn_spare"), (403, refusal("identity_device_absent")))],
    ids=["foreign identity", "missing identity", "another's contact", "receive only", "no Companion"])
def test_a_refused_report_records_nothing(w, change, answer):  # noqa: F811
    r = report(w, **change)
    assert (r.status_code, r.json()) == answer
    assert messages(w) == [] and w.c.execute("SELECT count(*) FROM messaging_local_sends").fetchone() == (0,)


def test_the_key_is_looked_up_before_the_identity_refusals(w):  # noqa: F811
    first = made(report(w))
    unassign(w.c, w.dev["a"], w.now)
    again = report(w)
    assert (again.status_code, again.json()) == (200, first)
    assert report(w, "2").json() == refusal("identity_device_absent")
    assert report(w, identity="idn_rx").json() == CONFLICT
    assert report(w, identity="idn_bram").json() == NOT_FOUND


def test_sending_switched_off_does_not_refuse_a_report(w):  # noqa: F811
    w.directory.enabled = False
    made(report(w))


def test_an_agent_token_needs_write_access_and_its_fleet(w):  # noqa: F811
    for caller in (w.token(access="read"), w.token(areas=("messaging",)), w.token(fleet_id=w.south)):
        r = w.rig.post(REPORT, {"caller": caller, "report": body(w)})
        assert (r.status_code, r.json()) == (404, NOT_FOUND)
    assert messages(w) == []


BAD = {"hash": dict(packet_hash="not-a-hash"), "short hash": dict(packet_hash="0" * 15),
       "null hash": dict(packet_hash=None), "path": dict(local_path="nfc"), "status": dict(status="queued"),
       "empty text": dict(content={"kind": "text", "text": ""}), "extra": dict(extra=1),
       "no offset": dict(sent_at="2030-01-01T00:00:00"), "date only": dict(sent_at="2030-01-01"),
       "month": dict(sent_at="2030-13-01T00:00:00Z"), "number": dict(sent_at=1),
       "scope": dict(scope_id="")}


@pytest.mark.parametrize("name", BAD)
def test_a_report_that_breaks_the_schema_is_invalid(w, name):  # noqa: F811
    r = w.rig.post(REPORT, {"caller": w.ref["alice"], "report": {**body(w), **BAD[name]}})
    assert (r.status_code, r.json()) == (422, refusal("invalid"))
    assert messages(w) == []


@pytest.mark.parametrize("envelope", [{}, {"report": []}, {"report": {}, "extra": 1}])
def test_a_broken_report_envelope_is_malformed(w, envelope):  # noqa: F811
    r = w.rig.post(REPORT, {"caller": w.ref["alice"], **envelope})
    assert (r.status_code, r.json()) == (422, refusal("malformed_request"))


def test_a_long_report_is_not_refused(w):  # noqa: F811
    made(report(w, text="x" * 1000, scope_id="scp_any"))


def test_a_device_clock_ahead_does_not_date_the_message_ahead(w):  # noqa: F811
    made(report(w, at=10_000))
    assert w.c.execute("SELECT observed_at FROM messaging_messages").fetchone() == (w.now,)


# -- the link to an observed message, in both orders ------------------------------------------------------------------

@pytest.mark.parametrize("hashes", [(H1, H1), (None, H1), (None, None)], ids=["hash", "no hash in report", "neither"])
def test_observed_first_the_report_is_linked_and_history_gains_nothing(w, hashes):  # noqa: F811
    reported, observed_hash = hashes
    observed = observe(w, packet_hash=observed_hash)
    a = made(report(w, **({} if reported is None else {"packet_hash": reported})))
    assert (a["matched"], a["message_id"]) == (True, observed)
    assert messages(w) == [(observed, "backend", "hi", a["id"], observed_hash)]


@pytest.mark.parametrize("hashes", [(H1, H1), (None, H1), (None, None)], ids=["hash", "no hash in report", "neither"])
def test_reported_first_the_observation_is_linked_and_history_gains_nothing(w, hashes):  # noqa: F811
    reported, observed_hash = hashes
    a = made(report(w, **({} if reported is None else {"packet_hash": reported})))
    assert a["matched"] is False
    assert observe(w, at=30, packet_hash=observed_hash) == a["message_id"]
    assert linked(w, a["id"]) == (a["message_id"], 1)
    assert messages(w) == [(a["message_id"], "ble", "hi", a["id"], observed_hash)]
    again = report(w, **({} if reported is None else {"packet_hash": reported})).json()
    assert (again["matched"], again["message_id"]) == (True, a["message_id"])
    if observed_hash is not None:  # a later echo is the same message
        assert observe(w, at=40, packet_hash=observed_hash.lower()) == a["message_id"] and len(messages(w)) == 1


@pytest.mark.parametrize("reported,observed", [(H1, H2), (H1, None)], ids=["another hash", "none observed"])
def test_a_report_with_a_hash_is_never_linked_by_its_text(w, reported, observed):  # noqa: F811
    first = observe(w, packet_hash=observed)
    a = made(report(w, packet_hash=reported))
    assert a["matched"] is False and a["message_id"] != first
    b = made(report(w, "2", text="other", packet_hash="AAAAAAAAAAAAAAAA"))
    assert observe(w, text="other", packet_hash=observed) != b["message_id"]
    assert linked(w, b["id"])[1] == 0


@pytest.mark.parametrize("apart,links", [(60, True), (-60, True), (61, False), (-61, False)])
def test_without_a_hash_the_window_is_sixty_seconds(w, apart, links):  # noqa: F811
    first = observe(w)
    assert (made(report(w, at=apart))["message_id"] == first) is links
    b = made(report(w, "2", text="b"))
    assert (observe(w, text="b", at=apart) == b["message_id"]) is links


def test_without_a_hash_another_text_or_conversation_is_not_linked(w):  # noqa: F811
    others = [observe(w, text="ho"), observe(w, kind="channel", target="public"), observe(w, identity="idn_rx")]
    assert made(report(w))["message_id"] not in others
    b = made(report(w, "2", text="b"))
    for seen in (dict(text="ho"), dict(text="b", kind="channel", target="public")):
        assert observe(w, **seen) != b["message_id"]
    assert linked(w, b["id"])[1] == 0


def test_the_oldest_unlinked_is_taken_first_and_each_only_once(w):  # noqa: F811
    old, new = observe(w, at=-20), observe(w, at=-10)
    assert [made(report(w, n))["message_id"] for n in "12"] == [old, new]
    third = made(report(w, "3"))
    assert third["message_id"] not in (old, new) and len(messages(w)) == 3


def test_the_oldest_waiting_report_takes_the_observation_first(w):  # noqa: F811
    late, early = made(report(w, "1", at=-5)), made(report(w, "2", at=-20))
    assert [observe(w), observe(w)] == [early["message_id"], late["message_id"]]
    assert len(messages(w)) == 2
    assert observe(w) not in (early["message_id"], late["message_id"])


def test_an_observed_backend_attempt_takes_no_report(w):  # noqa: F811
    a = made(report(w))
    assert observe(w, attempt_id="att_1", packet_hash=H1) != a["message_id"]
    assert linked(w, a["id"])[1] == 0
    assert observe(w, attempt_id="att_1") and len(messages(w)) == 2
    b = made(report(w, "2"))
    assert b["message_id"] != messages(w)[1][0]


def test_a_second_report_of_one_packet_adds_no_message_and_is_no_match(w):  # noqa: F811
    first = made(report(w, "1", packet_hash=H1))
    second = made(report(w, "2", packet_hash=H1))
    assert (second["message_id"], second["matched"]) == (first["message_id"], False)
    assert messages(w) == [(first["message_id"], "ble", "hi", first["id"], H1)]


def test_an_observation_for_a_device_no_one_holds_records_nothing(w):  # noqa: F811
    unassign(w.c, w.dev["a"], w.now)
    assert observe(w) is None and messages(w) == []
