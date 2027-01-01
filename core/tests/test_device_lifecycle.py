"""A Fleet Owner's removal, revocation and report of loss of a device (``jobs.dm``, ``devices.store.end_credentials``),
against a real SQLite core with every module at its head, the real job store and tokens and the real resolver.

The contract's own cases are replayed in ``test_device_lifecycle_cases.py``; here each rule is its own test, with the
state it must leave untouched: the preview and the apply (the confirmation, a stale or expired or used preview, the
right again at the apply), the cascade (the device's open jobs, tokens, assignment and broker login end, and its
state afterwards), the replay of a key (before the device is looked at), a change that fails half way (the audit
down, a failure after the jobs and tokens ended) and an Instance Admin, who acts on none of them.
Every account, key and id is made up.
"""
from __future__ import annotations

import json
import threading
import time

import pytest

import test_broker_ops as TBO
from devices_helpers import T0, account, enrolled, tx
from mecon_core.db import transaction
from mecon_core.devices import api as devices_api
from mecon_core.devices import broker_admin as BA
from mecon_core.devices import store as dstore
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import dm
from mecon_core.jobs.device_ports import DeviceVerifier
from mecon_core.tokens import api as tokens_api
from mecon_core.tokens import store as tokens_store
from test_devices_enrolment import MADE_UP
from test_jobs_dm_routes import CAPS, Rig, World, rig, w  # noqa: F401 (rig and w: fixtures)

OPS = {"remove": "device.remove", "revoke": "device.revoke", "lost": "device.report_lost"}
ACTIONS = {"remove": "device_removed", "revoke": "credentials_revoked", "lost": "device_reported_lost"}
DAY = 86400


def change(w: World, device_id: str, kind: str, who=None, key: str = "k-1"):
    """A preview and its apply: both answers."""
    who = who or w.owner
    status, p = w.preview(who, device_id, OPS[kind])
    assert status == 200, p
    status, a = w.apply(who, p, key=key)
    assert status == 202, a
    return p, a


def row(w: World, device_id: str):
    return w.rows("SELECT lifecycle, removed_at, revision FROM devices_devices WHERE device_id = ?", device_id)[0]


def live_assignee(w: World, device_id: str):
    return w.rows("SELECT account_id FROM devices_assignments WHERE device_id = ? AND ended_at IS NULL", device_id)


def lifecycle_audit(w: World):
    return w.rows("SELECT actor, action, fleet_id, device_id, account_id, preview_id FROM devices_audit "
                  "WHERE action IN ('device_removed', 'credentials_revoked', 'device_reported_lost') ORDER BY seq")


def mint(w: World, who: str, device_id: str, cls: str = "connector") -> int:
    with transaction(w.c):
        row_, _ = tokens_store.mint(w.c, who, {"class": cls, "label": "t", "binding": {"device_id": device_id},
                                               "expires_in_s": 90 * DAY if cls == "connector" else DAY}, T0)
    return row_.seq


def tokens(w: World) -> dict[int, tuple]:
    return {r[0]: r[1:] for r in w.rows("SELECT seq, revoked_at, revoked_reason FROM tokens_tokens ORDER BY seq")}


def make_sent(w: World, job_seq: int) -> None:
    """The job's request went to the device: an attempt with a delivery, the job dispatched."""
    with transaction(w.c):
        device = w.c.execute("SELECT device FROM jobs_jobs WHERE seq = ?", (job_seq,)).fetchone()[0]
        w.c.execute("INSERT INTO jobs_attempts (seq, job_seq, device, request_seq, job_number, bytes, deliveries, "
                    "dispositions, signed_at, first_delivery_at, last_delivery_at) VALUES (1, ?, ?, 1, 1, 'x', 1, ?, "
                    "?, ?, ?)", (job_seq, device, json.dumps({"signed": None, "transport_accepted": None,
                                                              "device_answered": None, "rf_transmitted": None,
                                                              "acked": None}), T0, T0, T0))
        w.c.execute("UPDATE jobs_jobs SET state = 'dispatched', need_attempt = 0 WHERE seq = ?", (job_seq,))


# -- previewOperation -------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind, device_id, want", [
    ("revoke", "d1", lambda w: {"lifecycle_before": "active", "lifecycle_after": "revoked",
                                "assigned_user_before": w.user, "assigned_user_after": None,
                                "authorization_revoked_for": [w.user]}),
    ("lost", "d1", lambda w: {"lifecycle_before": "active", "lifecycle_after": "lost", "assigned_user_before": w.user,
                              "assigned_user_after": None, "authorization_revoked_for": [w.user]}),
    ("remove", "d1", lambda w: {"lifecycle_before": "active", "lifecycle_after": "revoked",
                                "assigned_user_before": w.user, "assigned_user_after": None,
                                "authorization_revoked_for": [w.user], "fleet_before": w.north, "fleet_after": None}),
    ("revoke", "d2", lambda w: {"lifecycle_before": "active", "lifecycle_after": "revoked",
                                "assigned_user_before": None, "assigned_user_after": None,
                                "authorization_revoked_for": []}),
])
def test_a_preview_names_the_states_before_and_after_and_the_assignee_and_writes_nothing_else(w, kind, device_id, want):
    status, p = w.preview(w.owner, getattr(w, device_id), OPS[kind])
    assert status == 200 and p["operation"] == OPS[kind] and p["requires_confirmation"] is True
    assert p["change"] == want(w)
    assert w.jobs() == [] and w.audit() == [] and row(w, getattr(w, device_id))[0] == "active"


@pytest.mark.parametrize("lifecycle, remove, revoke, lost", [
    ("active", 200, 200, 200), ("revoked", 200, 409, 200), ("lost", 200, 409, 409)])
def test_on_a_device_whose_credentials_ended_only_a_removal_and_a_report_of_loss_are_previewed(
        w, lifecycle, remove, revoke, lost):
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (lifecycle, w.d1))
    got = {k: w.preview(w.owner, w.d1, OPS[k]) for k in OPS}
    assert (got["remove"][0], got["revoke"][0], got["lost"][0]) == (remove, revoke, lost)
    for k in OPS:
        if got[k][0] == 409:
            assert got[k][1] == {"code": "device_revoked", "retryable": False}
    if lifecycle != "active":
        assert w.preview(w.owner, w.d1, "device.reboot")[1]["code"] == "device_revoked"  # anything else


def test_a_removal_of_a_revoked_or_lost_device_leaves_its_state_as_it_is(w):
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = 'lost' WHERE device_id = ?", (w.d1,))
        w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.d2,))
    assert w.preview(w.owner, w.d1, "device.remove")[1]["change"]["lifecycle_after"] == "lost"
    assert w.preview(w.owner, w.d2, "device.remove")[1]["change"]["lifecycle_after"] == "revoked"


def test_a_lifecycle_preview_takes_no_member_but_its_operation(w):
    status, body = w.preview(w.owner, w.d1, "device.revoke", force=True)
    assert (status, body["code"]) == (422, "invalid_value") and w.previews() == []


# -- applyPreview -----------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind, after", [("revoke", "revoked"), ("lost", "lost"), ("remove", "revoked")])
def test_an_apply_ends_the_credentials_in_one_step_and_makes_no_job(w, kind, after):
    before = row(w, w.d1)[2]
    p, a = change(w, w.d1, kind)
    assert set(a) == {"preview_id", "device_rev", "audit_id", "job"} and a["job"] is None
    assert a["preview_id"] == p["preview_id"]
    lifecycle, removed_at, rev = row(w, w.d1)
    assert (lifecycle, removed_at is None) == (after, kind != "remove")
    assert removed_at in (None, T0) and rev == before + 1 == a["device_rev"]  # raised once (by the assignment's end)
    assert live_assignee(w, w.d1) == []  # the assignee's authorization ended, by the owner
    assert w.rows("SELECT ended_by, end_reason FROM devices_assignments WHERE device_id = ?", w.d1) \
        == [(w.owner, "unassigned")]
    assert w.jobs() == [] and w.previews() == [(1, 1)]
    # the change's own entry: ids only, the assignee, the preview, with the assignment's end beside it
    assert lifecycle_audit(w) == [(w.owner, ACTIONS[kind], w.north, w.d1, w.user, "prv-1")]
    assert a["audit_id"] == f"aud-{w.rows('SELECT max(seq) FROM devices_audit')[0][0]}"
    assert [r[1] for r in w.audit()] == ["device_unassigned", ACTIONS[kind]]


def test_a_device_with_no_assignee_has_its_revision_raised_by_the_change_itself(w):
    before = row(w, w.d2)[2]
    _, a = change(w, w.d2, "revoke")
    assert row(w, w.d2)[2] == before + 1 == a["device_rev"]
    assert lifecycle_audit(w)[0][4] is None  # no assignee, no account in the entry


def test_a_lost_report_of_a_revoked_device_and_the_removal_of_a_lost_one_follow_each_other(w):
    change(w, w.d2, "revoke", key="k-1")
    change(w, w.d2, "lost", key="k-2")
    assert row(w, w.d2)[0] == "lost"
    change(w, w.d2, "remove", key="k-3")
    assert row(w, w.d2)[:2] == ("lost", T0)  # still lost, and in no fleet
    assert [r[1] for r in lifecycle_audit(w)] == ["credentials_revoked", "device_reported_lost", "device_removed"]


def test_an_apply_is_refused_in_the_order_of_the_contract_and_changes_nothing(w):
    _, p = w.preview(w.owner, w.d1, OPS["revoke"])
    _, q = w.preview(w.owner, w.d1, OPS["revoke"])
    assert w.apply(w.owner, p, token=False) == (428, {"code": "confirmation_required", "retryable": False})
    assert w.apply(w.owner, p, token=q["confirm_token"])[1]["code"] == "confirmation_invalid"
    assert w.apply(w.owner, p, token="ct_" + "0" * 32)[1]["code"] == "confirmation_invalid"
    assert w.apply(w.owner, p, key=None)[1]["code"] == "bad_request"
    assert w.apply(w.owner2, p)[1]["code"] == "preview_not_found"  # a preview is its maker's
    assert w.apply(w.user, p)[1]["code"] == "preview_not_found"
    assert row(w, w.d1)[0] == "active" and live_assignee(w, w.d1) == [(w.user,)] and w.audit() == []
    assert w.apply(w.owner, p)[0] == 202  # the refusals used nothing up
    assert w.apply(w.owner, q, key="k-2")[1]["code"] == "device_revoked"  # not "stale", not "consumed": the device


def test_a_preview_expires_and_goes_stale_and_is_used_once(w):
    _, p = w.preview(w.owner, w.d1, OPS["revoke"])
    _, stale = w.preview(w.owner, w.d1, OPS["remove"])
    w.rig.clock.advance(299)
    assert w.apply(w.owner, p, key="early")[0] == 202
    assert w.apply(w.owner, p, key="k-2")[1]["code"] == "device_revoked"  # a new key on the revoked device
    _, late = w.preview(w.owner, w.d2, OPS["revoke"])
    w.rig.clock.advance(300)
    assert w.apply(w.owner, late, key="k-3") == (409, {"code": "preview_expired", "retryable": False})
    assert row(w, w.d2)[0] == "active"
    # a change of the device since the preview (the revocation above raised its revision) makes it stale
    w.rig.clock.advance(-300)
    assert w.apply(w.owner, stale, key="k-4")[1]["code"] == "stale_preview"
    assert row(w, w.d1)[1] is None  # not removed


def test_a_preview_of_a_device_that_changed_since_is_stale_for_each_of_the_three(w):
    for kind, device_id in (("revoke", w.d2), ("lost", w.d2), ("remove", w.d2)):
        _, p = w.preview(w.owner, device_id, OPS[kind])
        dstore.bump_revision(w.c, device_id, T0)
        w.c.commit()
        assert w.apply(w.owner, p, key=f"k-{kind}")[1]["code"] == "stale_preview"
    assert row(w, w.d2)[0] == "active" and w.audit() == []


def test_an_apply_checks_the_callers_right_again_as_it_is_now(w):
    _, p = w.preview(w.owner2, w.d1, OPS["remove"])
    with transaction(w.c):
        w.c.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE fleet_id = ? AND account_id = ?",
                    (w.north, w.owner2))
    assert w.apply(w.owner2, p)[1]["code"] == "forbidden"
    assert row(w, w.d1)[:2] == ("active", None) and w.audit() == []


# -- the cascade ------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind", ["revoke", "lost", "remove"])
def test_a_job_nothing_was_sent_for_is_refused_at_once_and_audited_once_and_frees_the_device(w, kind):
    _, made = w.made(w.owner)  # a reboot, accepted, nothing sent
    job = made["job"]["id"]
    assert w.preview(w.owner, w.d1, "device.reboot")[1]["code"] == "device_busy"
    change(w, w.d1, kind, key="k-2")
    assert w.rows("SELECT state, outcome_reason FROM jobs_jobs") == [("refused", "nothing_ran")]
    assert [r[1:] for r in w.audit() if r[1] == "job_refused"] == [("job_refused", w.north, w.d1, job)]
    assert w.rows("SELECT audited FROM jobs_dm_jobs") == [(1,)]
    # the sweep that reads the job has nothing left to audit
    if kind != "remove":
        assert w.post(w.owner, "jobs/read", job_id=job)[1]["state"] == "refused"
    w.post(w.owner, "jobs/list")
    assert len([r for r in w.audit() if r[1] == "job_refused"]) == 1


def test_a_job_already_sent_is_left_to_end_unknown_and_a_cancel_of_it_is_device_revoked(w):
    _, made = w.made(w.owner)
    make_sent(w, 1)
    change(w, w.d1, "revoke", key="k-2")
    assert w.rows("SELECT state FROM jobs_jobs") == [("dispatched",)]
    assert w.post(w.owner, "jobs/cancel", job_id=made["job"]["id"])[1]["code"] == "device_revoked"
    w.rig.clock.advance(3600)  # the abandon deadline of a sent job
    assert w.post(w.owner, "jobs/read", job_id=made["job"]["id"])[1]["state"] == "unknown"


def test_the_jobs_of_other_devices_and_of_other_callers_are_not_touched_and_a_job_of_another_caller_ends(w):
    w.made(w.owner, "d3", key="k-d3")
    _, other = w.preview(w.owner2, w.d1)
    status, a = w.apply(w.owner2, other, key="k-o2")
    assert status == 202
    change(w, w.d1, "revoke", key="k-2")
    states = dict(w.rows("SELECT device, state FROM jobs_jobs"))
    assert states == {w.d3: "accepted", w.d1: "refused"}  # whoever made the job


@pytest.mark.parametrize("kind, reason", [("revoke", "enrolment_revoked"), ("lost", "enrolment_revoked"),
                                          ("remove", "device_retired")])
def test_every_token_of_the_device_ends_and_no_other_does(w, kind, reason):
    by_owner, by_user, other = mint(w, w.owner, w.d1), mint(w, w.user, w.d1, "bridge"), mint(w, w.owner, w.d3)
    bridge = mint(w, w.owner, w.d1, "bridge")
    change(w, w.d1, kind)
    got = tokens(w)
    assert got[by_owner] == got[by_user] == got[bridge] == (T0, reason)
    assert got[other] == (None, None)
    entries = w.rows("SELECT token_seq, action, reason FROM tokens_audit WHERE action = 'token_revoked' "
                     "ORDER BY token_seq")
    assert entries == [(by_owner, "token_revoked", reason), (by_user, "token_revoked", reason),
                       (bridge, "token_revoked", reason)]


def test_the_broker_login_is_marked_for_removal_and_a_device_without_one_gets_none(w):
    with transaction(w.c):
        dstore.record_broker_login(w.c, w.d1, "login-a", "created", T0)
        dstore.record_broker_login(w.c, w.d3, "login-c", "created", T0)
    change(w, w.d1, "revoke")
    assert w.rows("SELECT device_id, state FROM devices_broker_logins ORDER BY device_id") \
        == sorted([(w.d1, "removal_pending"), (w.d3, "created")])
    change(w, w.d2, "remove", key="k-2")  # no login on record: none is made
    assert w.rows("SELECT count(*) FROM devices_broker_logins WHERE device_id = ?", w.d2) == [(0,)]
    with transaction(w.c):
        dstore.record_broker_login(w.c, w.d3, "login-c", "removed", T0)
    change(w, w.d3, "revoke", key="k-3")
    assert w.rows("SELECT state FROM devices_broker_logins WHERE device_id = ?", w.d3) == [("removed",)]  # as it was


def test_nothing_a_device_whose_credentials_ended_says_is_opened(w):
    with transaction(w.c):
        enrolled(w.c, w.d2, CAPS, w.owner, uid="ab" * 16, node_key=MADE_UP.public)
    ok = {"v": 1, "id": "rq-4", "status": "ok", "result": {"state": "applied"}, "op": "device.reboot", "job_id": 7,
          "usig_boot": 3, "usig_seq": 10}
    verifier = DeviceVerifier(lambda fn: fn(w.c))
    assert verifier.open(w.d2, MADE_UP.result(ok).encode())["state"] == "applied"
    assert w.d2 in devices_api.topic_ids(w.c)
    change(w, w.d2, "revoke")
    assert verifier.open(w.d2, MADE_UP.result(ok).encode()) is None
    assert w.d2 not in devices_api.topic_ids(w.c)


# -- a removed device ---------------------------------------------------------------------------------------------------

def test_a_removed_device_is_in_no_fleet_and_in_no_answer(w):
    change(w, w.d1, "remove")
    for who in (w.owner, w.owner2, w.user, w.member, w.outsider):
        assert w.post(who, "devices/read", device_id=w.d1)[1]["code"] == "not_found", who
    page = w.post(w.owner, "fleets/devices", fleet_id=w.north)[1]
    assert [i["device_id"] for i in page["items"]] == sorted([w.d2, w.d3])
    assert w.post(w.owner, "fleets/list")[1]["items"][0]["device_count"] == 2
    caps = w.post(w.owner, "capabilities")[1]["devices"]
    assert [d["device_id"] for d in caps] == sorted([w.d2, w.d3])
    assert w.post(w.user, "capabilities")[1]["devices"] == []  # the assignee is told of nothing
    for op in ("device.reboot", "device.remove", "device.revoke", "device.report_lost"):
        assert w.preview(w.owner, w.d1, op) == (404, {"code": "not_found", "retryable": False})
    assert devices_api.device_record(w.c, w.d1) is None and devices_api.device_facts(w.c, w.d1, T0) is None
    assert w.d1 not in devices_api.fleet_devices(w.c, w.north)
    # its record and its history stay: the audit with the fleet it left, and the identity, so its key is never enrolled again
    assert row(w, w.d1)[1] == T0
    assert w.rows("SELECT count(*) FROM devices_identities WHERE device_id = ?", w.d1) == [(1,)]
    assert w.rows("SELECT fleet_id FROM devices_audit WHERE action = 'device_removed'") == [(w.north,)]


def test_a_page_of_the_inventory_is_full_though_a_device_of_the_fleet_was_removed(w):
    """The removed device is left out in the query that pages, not afterwards: no page is short of its limit."""
    first = sorted([w.d1, w.d2, w.d3])[0]
    change(w, first, "remove")
    page = w.post(w.owner, "fleets/devices", fleet_id=w.north, limit=2)[1]
    assert [i["device_id"] for i in page["items"]] == sorted([w.d1, w.d2, w.d3])[1:] and page["next_cursor"] is None
    page = w.post(w.owner, "fleets/devices", fleet_id=w.north, limit=1)[1]
    assert len(page["items"]) == 1 and page["next_cursor"] == page["items"][0]["device_id"]


@pytest.mark.parametrize("before, change_, code", [
    ("revoked", "revoke", "device_revoked"), ("lost", "revoke", "device_revoked"), ("lost", "lost", "device_revoked"),
])
def test_the_device_modules_own_change_refuses_what_the_lifecycle_does_not_allow(w, before, change_, code):
    """Below the routes: the devices module checks the lifecycle itself, and changes nothing when it refuses."""
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (before, w.d2))
    rev = row(w, w.d2)
    with pytest.raises(dstore.DevicesRefused) as e:
        tx(w.c, dstore.end_credentials, w.d2, change_, T0, w.owner)
    assert e.value.code == code and row(w, w.d2) == rev and w.audit() == []


def test_the_device_modules_own_change_refuses_a_removed_device_and_an_unknown_change(w):
    tx(w.c, dstore.end_credentials, w.d2, "remove", T0, w.owner)
    for change_ in ("remove", "revoke", "lost"):
        with pytest.raises(dstore.DevicesRefused) as e:
            tx(w.c, dstore.end_credentials, w.d2, change_, T0, w.owner)
        assert e.value.code == "not_found"
    with pytest.raises(ValueError):
        tx(w.c, dstore.end_credentials, w.d3, "retire", T0, w.owner)
    assert [r[1] for r in lifecycle_audit(w)] == ["device_removed"]


def test_a_removed_device_is_not_given_a_live_status_and_reaches_no_one(w):
    change(w, w.d1, "remove")
    with pytest.raises(dstore.DevicesRefused):
        tx(w.c, dstore.record_presence, w.d1, True, "device", "b1", T0)
    with pytest.raises(dstore.DevicesRefused) as e:
        tx(w.c, dstore.assign, w.d1, w.user, T0)
    assert e.value.code in ("device_revoked", "user_not_in_fleet")  # never an assignment again


def test_a_revoked_device_stays_in_its_fleet_and_is_read_as_revoked(w):
    tx(w.c, dstore.record_presence, w.d1, True, "device", "b1", T0)
    assert w.post(w.owner, "devices/read", device_id=w.d1)[1]["online"] is True
    change(w, w.d1, "revoke")
    assert tx(w.c, dstore.record_presence, w.d1, True, "device", "b2", T0 + 1) == "ignored"  # nothing it says is kept
    assert w.rows("SELECT broker, live_at FROM devices_presence WHERE device_id = ?", w.d1) == [("b1", T0)]
    status, d = w.post(w.owner, "devices/read", device_id=w.d1)
    assert status == 200 and d["lifecycle"] == "revoked" and d["assigned_user_id"] is None and d["online"] is False
    assert w.post(w.user, "devices/read", device_id=w.d1)[1]["code"] == "forbidden"  # a member of the fleet, no more
    assert w.d1 in [i["device_id"] for i in w.post(w.owner, "fleets/devices", fleet_id=w.north)[1]["items"]]
    assert w.preview(w.owner, w.d1, "device.reboot")[1]["code"] == "device_revoked"
    caps = w.post(w.owner, "capabilities", device_id=w.d1)[1]["devices"][0]["operations"]
    avail = {o["operation"]: o["availability"] for o in caps}
    assert avail["device.remove"] == avail["device.report_lost"] == "available"
    assert avail["device.revoke"] == avail["device.reboot"] == "unsupported"


@pytest.mark.parametrize("kind", list(OPS))
def test_a_token_of_the_device_no_longer_opens_its_hold(w, kind):
    with transaction(w.c):
        made, secret = tokens_store.mint(w.c, w.owner, {"class": "connector", "label": "t",
                                                        "binding": {"device_id": w.d1}, "expires_in_s": 90 * DAY}, T0)
    token_id = tokens_api.verify_hold_token(w.c, secret, T0).token_id
    assert tokens_api.device_token_live(w.c, token_id, w.d1, T0) is True
    change(w, w.d1, kind)
    assert tokens_api.verify_hold_token(w.c, secret, T0) is None
    assert tokens_api.device_token_live(w.c, token_id, w.d1, T0) is False


# -- the broker login, once the change has committed --------------------------------------------------------------------

@pytest.fixture
def bw(tmp_path):
    """A world whose core administers a (fake) broker, ``d1``'s login created there. The periodic retry has run its
    one round before the test starts and not again, so a login that goes is removed by the apply."""
    core, ident, en, create_app, TestClient = TBO.start_with(tmp_path, None)
    en.broker_enrolment = BA.DeviceEnrolment(BA.DynsecAdmin(TBO.FakeDynsec(), writer=True), lambda *_: "made-up-pass")
    app = create_app(core, close_on_shutdown=False, identity=ident, enrolments=en, device_jobs=jobs_api.DeviceJobs("p"))
    with TestClient(app) as client:
        token = (tmp_path / "service-token").read_text().strip()
        world = World(Rig(core, ident, client, token, ident.clock, None))
        world.hook, world.dynsec = en.broker_enrolment, en.broker_enrolment.admin.transport
        world.uid, key = world.rows("SELECT device_uid, node_key FROM devices_identities WHERE device_id = ?",
                                    world.d1)[0]
        world.login = world.hook.login_of(key)
        assert world.hook.enrolled(world.uid, key) and world.login in world.dynsec.clients
        tx(world.c, dstore.record_broker_login, world.d1, world.login, "created", T0)
        yield world
        world.c.close()
    core.close()


def login_state(w: World) -> str:
    return w.rows("SELECT state FROM devices_broker_logins WHERE device_id = ?", w.d1)[0][0]

def settles(w: World, state: str) -> None:
    end = time.monotonic() + 10
    while login_state(w) != state and time.monotonic() < end:
        time.sleep(0.02)
    assert login_state(w) == state


@pytest.mark.parametrize("kind", list(OPS))
def test_the_broker_login_is_deleted_once_the_change_has_committed(bw, kind):
    _, p = bw.preview(bw.owner, bw.d1, OPS[kind])
    assert bw.login in bw.dynsec.clients  # a preview removes nothing
    assert bw.apply(bw.owner, p, token=False)[0] == 428 and login_state(bw) == "created"  # nor does a refusal
    assert bw.apply(bw.owner, p)[0] == 202
    settles(bw, "removed")
    assert bw.login not in bw.dynsec.clients and BA.role_name(bw.uid) not in bw.dynsec.roles
    removed = [r for r in bw.audit() if r[1] == "broker_login_removed"]
    assert [(r[0], r[3]) for r in removed] == [(bw.owner, bw.d1)]
    sent = len(bw.dynsec.payloads)
    assert bw.apply(bw.owner, p)[0] == 200  # a replay asks the broker nothing
    time.sleep(0.1)
    assert len(bw.dynsec.payloads) == sent


def test_a_broker_that_is_down_neither_holds_up_nor_undoes_the_change(bw):
    asked, up = threading.Event(), threading.Event()

    def down(payload, correlation):
        asked.set()
        up.wait(10)
        raise BA.BrokerAdminError("timeout")
    bw.dynsec.request = down
    change(bw, bw.d1, "revoke")  # answered while the broker request is still open
    assert asked.wait(10) and not up.is_set()
    up.set()
    time.sleep(0.1)
    assert login_state(bw) == "removal_pending" and row(bw, bw.d1)[0] == "revoked"


def test_a_core_that_is_not_the_broker_writer_leaves_the_login_pending(bw, caplog):
    bw.hook.admin.writer = False
    sent = len(bw.dynsec.payloads)
    change(bw, bw.d1, "revoke")
    end = time.monotonic() + 10
    while "stays removal_pending" not in caplog.text and time.monotonic() < end:
        time.sleep(0.02)
    assert "not_admin_writer" in caplog.text and login_state(bw) == "removal_pending"
    assert len(bw.dynsec.payloads) == sent


# -- the replay of a key ------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind", ["revoke", "lost", "remove"])
def test_a_replay_is_the_first_answer_even_after_the_change_ended_what_the_later_checks_look_at(w, kind):
    p, a = change(w, w.d1, kind)
    for _ in range(2):
        assert w.apply(w.owner, p) == (200, a)  # the same bytes, from the device that is gone from every answer
        w.rig.clock.advance(400)
    assert w.apply(w.owner, p, token=False) == (200, a)  # a replay needs no confirmation again
    assert len(lifecycle_audit(w)) == 1 and w.previews() == [(1, 1)]
    # a new key on the used preview is told about the device, never that the preview is used
    code = {"remove": "not_found", "revoke": "device_revoked", "lost": "device_revoked"}[kind]
    assert w.apply(w.owner, p, key="k-new")[1]["code"] == code


def test_a_key_already_used_for_another_preview_is_a_conflict_even_for_a_removed_device(w):
    _, other = w.preview(w.owner, w.d1, "device.reboot")
    p, a = change(w, w.d1, "remove", key="k-1")
    assert w.apply(w.owner, other, key="k-1") == (409, {"code": "idempotency_conflict", "retryable": False})
    assert w.apply(w.owner, other, key="k-9")[1]["code"] == "not_found"  # a new key: the device is in no answer
    assert w.jobs() == []


def test_a_key_is_one_callers_own_for_the_three_changes(w):
    p, a = change(w, w.d1, "revoke", key="shared")
    _, q = w.preview(w.owner2, w.d2, OPS["revoke"])
    status, b = w.apply(w.owner2, q, key="shared")
    assert status == 202 and b["audit_id"] != a["audit_id"]
    assert w.apply(w.owner, p, key="shared") == (200, a)


# -- a change that fails half way ----------------------------------------------------------------------------------------

@pytest.mark.parametrize("fails", [
    "BEFORE INSERT ON devices_audit",  # the audit is down: the first entry written is the job's, or the assignment's
    "BEFORE INSERT ON devices_audit WHEN NEW.action IN ('credentials_revoked', 'device_reported_lost', 'device_removed')",
    "BEFORE INSERT ON tokens_audit",   # the tokens' own audit, after the job ended
    "BEFORE UPDATE OF consumed ON jobs_dm_previews",  # the very last step
])
@pytest.mark.parametrize("kind", ["revoke", "remove"])
def test_a_failure_after_part_of_the_cascade_keeps_none_of_it_and_a_repeat_is_safe(w, kind, fails):
    _, made = w.made(w.owner)  # an open job
    with transaction(w.c):
        dstore.record_broker_login(w.c, w.d1, "login-a", "created", T0)
    seqs = [mint(w, w.owner, w.d1), mint(w, w.user, w.d1, "bridge")]
    rev = row(w, w.d1)[2]
    _, p = w.preview(w.owner, w.d1, OPS[kind])
    with transaction(w.c):
        w.c.execute(f"CREATE TRIGGER test_fails {fails} BEGIN SELECT RAISE(ABORT, 'down'); END")
    status, body = w.apply(w.owner, p, key="k-2")
    assert (status, body["code"]) == (503, "unavailable") and body["retryable"] is True
    assert row(w, w.d1) == ("active", None, rev) and live_assignee(w, w.d1) == [(w.user,)]
    assert w.rows("SELECT state FROM jobs_jobs") == [("accepted",)]
    assert all(tokens(w)[s] == (None, None) for s in seqs)
    assert w.rows("SELECT state FROM devices_broker_logins") == [("created",)]
    assert w.rows("SELECT consumed FROM jobs_dm_previews WHERE seq = 2") == [(0,)]
    assert w.rows("SELECT count(*) FROM jobs_dm_applies WHERE idem_key = 'k-2'") == [(0,)]
    assert not [r for r in w.audit() if r[1] in ("job_refused", ACTIONS[kind], "device_unassigned")]
    with transaction(w.c):
        w.c.execute("DROP TRIGGER test_fails")
    status, a = w.apply(w.owner, p, key="k-2")  # the same request, now
    assert status == 202 and a["job"] is None
    assert w.apply(w.owner, p, key="k-2") == (200, a)  # and once only
    assert len(lifecycle_audit(w)) == 1 and w.rows("SELECT state FROM jobs_jobs") == [("refused",)]
    assert all(tokens(w)[s][0] == T0 for s in seqs)
    assert w.rows("SELECT state FROM devices_broker_logins") == [("removal_pending",)]


def test_the_audit_down_changes_nothing_for_a_device_with_nothing_else_to_end(w):
    _, p = w.preview(w.owner, w.d2, OPS["lost"])
    with transaction(w.c):
        w.c.execute("CREATE TRIGGER test_audit_down BEFORE INSERT ON devices_audit BEGIN "
                    "SELECT RAISE(ABORT, 'audit down'); END")
    assert w.apply(w.owner, p) == (503, {"code": "unavailable", "retryable": True})
    assert row(w, w.d2) == ("active", None, row(w, w.d2)[2]) and w.previews() == [(1, 0)]
    assert w.preview(w.owner, w.d2, OPS["lost"])[0] == 200  # a preview needs no audit
    with transaction(w.c):
        w.c.execute("DROP TRIGGER test_audit_down")
    assert w.apply(w.owner, p)[0] == 202 and row(w, w.d2)[0] == "lost"


# -- an Instance Admin, and who else ---------------------------------------------------------------------------------------

def test_an_instance_admin_and_everyone_who_is_no_owner_of_the_fleet_act_on_none_of_the_three(w):
    with transaction(w.c):
        admin = account(w.c, "root", admin=True)
    _, p = w.preview(w.owner, w.d1, OPS["remove"])
    for op in OPS.values():
        assert w.preview(admin, w.d1, op) == (403, {"code": "forbidden", "retryable": False})
        assert w.preview(w.member, w.d1, op)[1]["code"] == "forbidden"
        assert w.preview(w.user, w.d1, op)[1]["code"] == "forbidden"  # the Device User too
        assert w.preview(w.other_owner, w.d1, op)[1]["code"] == "not_found"
        assert w.preview(w.outsider, w.d1, op)[1]["code"] == "not_found"
        assert w.preview(None, w.d1, op)[0] == 401
    assert w.apply(admin, p)[1]["code"] == "preview_not_found"  # a preview is its maker's
    assert w.previews() == [(1, 0)] and row(w, w.d1)[:2] == ("active", None)


def test_an_instance_admin_who_owns_the_fleet_acts_as_its_owner_not_as_an_admin(w):
    with transaction(w.c):
        admin = account(w.c, "root", admin=True)
        dstore.grant_role(w.c, w.north, admin, "owner", T0)
    assert w.preview(admin, w.d2, OPS["revoke"])[0] == 200  # the right is the fleet's owner's


def test_every_other_fleet_owner_acts_equally(w):
    change(w, w.d1, "revoke", who=w.owner2)
    assert lifecycle_audit(w)[0][0] == w.owner2


def test_the_operation_catalogue_serves_the_three_and_their_availability_follows(w):
    from mecon_core import access
    assert all(access.CAPABILITIES[o].served for o in OPS.values())
    assert set(OPS.values()) <= set(dm.NO_JOB) and dm.CARRIED == ("device.reboot",)
