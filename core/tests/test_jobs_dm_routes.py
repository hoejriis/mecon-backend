"""The device-management operations that make and manage jobs (``jobs.dm``, ``jobs.dm_http``), against a real SQLite core
with every module at its head, a real job store and the real resolver: ``previewOperation`` and ``applyPreview`` of
``device.reboot`` (the one operation the dispatch catalogue lets this core carry), ``getJob``, ``listJobs`` and
``cancelJob``.

Each refusal of the contract's order is named here, with the state it must leave untouched. The contract's own cases
are replayed in ``test_devices_enrolment_cases.py``. Every account, key and id is made up.
"""
from __future__ import annotations

import json
import sqlite3

import pytest
from starlette.testclient import TestClient

from devices_helpers import T0, account, assign, device, enrolled, fleet, member, tx
from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.db import connect, transaction
from mecon_core.devices import api as devices_api
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import dm
from mecon_core.service import Core

DM = "/device-management"
CAPS = ["health.read", "reboot", "config.apply"]


class World:
    """One fleet, ``north``: its owner, a second owner, a member who holds nothing, a user assigned ``d1``, an account
    of no fleet. ``d1`` and ``d3`` (a Repeater) advertise a reboot, ``d2`` advertises nothing."""

    def __init__(self, rig: Rig) -> None:
        self.rig = rig
        self.c = connect(rig.core.path("core"))
        c = self.c
        with transaction(c):
            self.owner, self.owner2 = account(c, "owner"), account(c, "owner2")
            self.member, self.user = account(c, "member"), account(c, "user")
            self.outsider, self.other_owner = account(c, "outsider"), account(c, "otherowner")
        self.north = fleet(c, self.owner, "north", T0)
        member(c, self.north, self.owner2, "owner")
        member(c, self.north, self.member)
        member(c, self.north, self.user)
        self.south = fleet(c, self.other_owner, "south", T0)
        self.d1 = device(c, self.north, "companion", "one")
        self.d2 = device(c, self.north, "companion", "two")
        self.d3 = device(c, self.north, "repeater", "three")
        self.s1 = device(c, self.south, "companion", "south one")
        assign(c, self.d1, self.user)
        with transaction(c):
            enrolled(c, self.d1, CAPS, self.owner)
            enrolled(c, self.d3, ["reboot", "region.set"], self.owner)
            enrolled(c, self.s1, CAPS, self.other_owner)
            c.execute("DELETE FROM devices_audit")
        self.sessions: dict[str, dict] = {}

    def caller(self, who: str) -> dict:
        if who not in self.sessions:
            s = tx(self.c, istore.create_session, who, int(self.rig.clock()))
            self.sessions[who] = {"user_id": who, "session_ref": s.session_ref}
        return self.sessions[who]

    def post(self, who: str | None, path: str, **body):
        caller = {"user_id": "u-nobody", "session_ref": "sref_" + "0" * 32} if who is None else self.caller(who)
        r = self.rig.post(f"{DM}/{path}", {"caller": caller, **body})
        return r.status_code, r.json()

    def preview(self, who, device_id, operation="device.reboot", **more):
        return self.post(who, "previews/create", device_id=device_id, request={"operation": operation, **more})

    def apply(self, who, preview, key="k-1", token=True, **more):
        body = {"preview_id": preview["preview_id"], **more}
        if key is not None:
            body["idempotency_key"] = key
        if token is True:
            body["confirm_token"] = preview["confirm_token"]
        elif token is not False:
            body["confirm_token"] = token
        return self.post(who, "previews/apply", **body)

    def rows(self, sql: str, *args) -> list[tuple]:
        return self.c.execute(sql, args).fetchall()

    def audit(self) -> list[tuple]:
        return self.rows("SELECT actor, action, fleet_id, device_id, job_id FROM devices_audit ORDER BY seq")

    def jobs(self) -> list[tuple]:
        return self.rows("SELECT seq, caller, device, state, command FROM jobs_jobs ORDER BY seq")

    def previews(self) -> list[tuple]:
        return self.rows("SELECT seq, consumed FROM jobs_dm_previews ORDER BY seq")

    def made(self, who, device_id="d1", key="k-1"):
        """A preview and its apply, the answers of both."""
        dev = getattr(self, device_id)
        status, p = self.preview(who, dev)
        assert status == 200, p
        status, a = self.apply(who, p, key=key)
        assert status == 202, a
        return p, a


@pytest.fixture
def rig(tmp_path):
    clock = Clock(T0)
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)
    jobs = jobs_api.DeviceJobs("peer-a")
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, device_jobs=jobs)) as client:
        r = Rig(core, ident, client, token, clock, Recorder())
        r.jobs = jobs
        yield r
    core.close()


@pytest.fixture
def w(rig):
    world = World(rig)
    yield world
    world.c.close()


# -- previewOperation -------------------------------------------------------------------------------------------------

def test_a_reboot_is_previewed_with_its_consequence_and_writes_nothing(w):
    status, p = w.preview(w.owner, w.d1)
    assert status == 200
    assert set(p) == {"preview_id", "device_id", "operation", "device_rev", "expires_at", "requires_confirmation",
                      "confirm_token", "change"}
    assert p["preview_id"] == "prv-1" and p["device_id"] == w.d1 and p["operation"] == "device.reboot"
    assert p["expires_at"] == T0 + 300 and p["requires_confirmation"] is True
    assert p["change"] == {"consequence": "offline_until_return"}
    assert p["device_rev"] == w.rows("SELECT revision FROM devices_devices WHERE device_id = ?", w.d1)[0][0]
    assert p["confirm_token"].startswith("ct_") and len(p["confirm_token"]) == 35
    assert w.jobs() == [] and w.audit() == []  # a preview writes no job and no audit entry
    status, q = w.preview(w.owner, w.d1)
    assert q["preview_id"] == "prv-2" and q["confirm_token"] != p["confirm_token"]  # a token is its preview's own


def test_a_second_owner_of_the_fleet_previews_too(w):
    assert w.preview(w.owner2, w.d1)[0] == 200


@pytest.mark.parametrize("who, device_id, status, code", [
    ("member", "d1", 403, "forbidden"),         # a relation without the right
    ("user", "d1", 403, "forbidden"),           # the assigned user is no Fleet Owner
    ("outsider", "d1", 404, "not_found"),       # no relation is the answer for a device that does not exist
    ("other_owner", "d1", 404, "not_found"),    # the owner of another fleet
    (None, "d1", 401, "unauthenticated"),       # no session
])
def test_a_preview_is_refused_by_the_callers_right_on_the_device(w, who, device_id, status, code):
    actor = getattr(w, who) if who else None
    got, body = w.preview(actor, getattr(w, device_id))
    assert (got, body) == (status, {"code": code, "retryable": False})
    assert w.previews() == [] and w.jobs() == []


def test_a_device_that_does_not_exist_is_not_found(w):
    assert w.preview(w.owner, "dev_nope")[1]["code"] == "not_found"


@pytest.mark.parametrize("operation, extra, code", [
    ("device.vanish", {}, "invalid_value"),            # not an operation of the contract
    ("device.reboot", {"force": True}, "invalid_value"),  # nothing else is a member of a reboot's request
])
def test_a_preview_names_an_operation_of_the_contract_and_nothing_else(w, operation, extra, code):
    status, body = w.preview(w.owner, w.d1, operation, **extra)
    assert (status, body["code"]) == (422, code) and w.previews() == []


@pytest.mark.parametrize("operation", ["device.vanish", "system.offer.withdraw", None, 5, ["device.reboot"]])
def test_a_name_that_is_no_operation_is_told_so_before_the_callers_right_but_never_to_a_stranger(w, operation):
    assert [w.preview(who, w.d1, operation)[1]["code"] for who in (w.owner, w.member, w.outsider)] == [
        "invalid_value", "invalid_value", "not_found"]
    assert w.preview(w.member, w.d1)[1]["code"] == "forbidden" and w.previews() == []


@pytest.mark.parametrize("operation", ["firmware.update", "device.assign", "device.unassign", "config.apply"])
def test_an_operation_the_core_cannot_carry_is_refused_after_the_callers_right_and_nothing_is_kept(w, operation):
    assert w.preview(w.owner, w.d1, operation)[1] == {"code": "not_enabled", "retryable": False}
    assert w.preview(w.member, w.d1, operation)[1]["code"] == "forbidden"  # the right is decided first
    assert w.preview(w.outsider, w.d1, operation)[1]["code"] == "not_found"
    assert w.previews() == [] and w.jobs() == []


@pytest.mark.parametrize("device_id, operation, code", [
    ("d1", "region.set", "unsupported"), ("d1", "power.saving", "unsupported"),  # a Repeater's settings
    ("d3", "device.assign", "unsupported"), ("d3", "device.offer", "unsupported"),  # a Companion's assignment
    ("d3", "power.saving", "unsupported"),  # it did not advertise it
    ("d2", "config.apply", "unsupported"),  # advertised nothing
    ("d3", "region.set", "not_enabled"),  # a device that could take it, a core that does not carry it
])
def test_what_the_device_cannot_take_is_unsupported_whatever_the_core_carries(w, device_id, operation, code):
    assert w.preview(w.owner, getattr(w, device_id), operation)[1]["code"] == code
    assert w.previews() == []


def test_a_device_that_does_not_advertise_a_reboot_is_unsupported(w):
    assert w.preview(w.owner, w.d2) == (501, {"code": "unsupported", "retryable": False})  # advertised nothing
    assert w.previews() == []


def test_a_reboot_of_a_role_the_catalogue_does_not_list_is_unsupported(w):
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET role = 'room_server' WHERE device_id = ?", (w.d3,))
    assert w.preview(w.owner, w.d3)[1]["code"] == "unsupported"


def test_a_repeater_that_advertises_a_reboot_is_previewed(w):
    assert w.preview(w.owner, w.d3)[0] == 200


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_device_whose_credentials_ended_is_device_revoked_for_a_preview(w, lifecycle):
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (lifecycle, w.d1))
    assert w.preview(w.owner, w.d1) == (409, {"code": "device_revoked", "retryable": False})


def test_a_reboot_that_has_not_ended_keeps_another_from_being_previewed(w):
    w.made(w.owner)
    assert w.preview(w.owner, w.d1) == (409, {"code": "device_busy", "retryable": False})
    assert w.preview(w.owner, w.d3)[0] == 200  # another device is not busy
    with transaction(w.c):  # once it ended, the device is free again
        w.c.execute("UPDATE jobs_jobs SET state = 'cancelled', outcome_reason = 'caller_before_dispatch', "
                    "outcome_at = ? WHERE seq = 1", (T0,))
    assert w.preview(w.owner, w.d1)[0] == 200


# -- applyPreview -----------------------------------------------------------------------------------------------------

def test_an_apply_makes_one_job_in_the_store_one_audit_entry_and_raises_the_revision(w):
    status, p = w.preview(w.owner, w.d1)
    status, a = w.apply(w.owner, p)
    assert status == 202
    assert set(a) == {"preview_id", "device_rev", "audit_id", "job"} and a["preview_id"] == p["preview_id"]
    assert a["device_rev"] == p["device_rev"] + 1
    job = a["job"]
    assert job == {
        "id": job["id"], "operation": "device.reboot", "device_id": w.d1, "fleet_id": w.north, "state": "accepted",
        "created_at": T0, "updated_at": T0, "expires_at": T0 + 604800, "peer_id": "peer-a", "caller_id": w.owner,
        "outcome": None, "cancel_requested_at": None, "args": {}, "reboot": {"phase": "requested"}}
    assert job["id"].startswith("job-") and int(job["id"][4:]) > dm.JOB_BASE
    # the store's job is the caller's, for the device, with the catalogue's reboot
    [(seq, caller, dev, state, command)] = w.jobs()
    assert (caller, dev, state, json.loads(command)) == (w.owner, w.d1, "accepted", {"op": "device.reboot", "args": {}})
    assert w.audit() == [(w.owner, "reboot_requested", w.north, w.d1, job["id"])]
    assert a["audit_id"] == f"aud-{w.rows('SELECT max(seq) FROM devices_audit')[0][0]}"
    assert w.previews() == [(1, 1)]  # consumed
    assert w.rows("SELECT revision FROM devices_devices WHERE device_id = ?", w.d1)[0][0] == a["device_rev"]


def test_the_job_is_the_job_the_broker_worker_delivers(w):
    """The store's open job list is what the worker reads: the apply's job is in it, for this device."""
    w.made(w.owner)
    store = jobs_api.open_store(w.c, signer=object(), clock=w.rig.clock)
    assert store.open_jobs() == [("job_1", w.d1)]


def test_a_reboot_job_lives_seven_days(w):
    _, a = w.made(w.owner)
    assert a["job"]["expires_at"] - a["job"]["created_at"] == 604800


def test_an_apply_needs_a_key(w):
    _, p = w.preview(w.owner, w.d1)
    assert w.apply(w.owner, p, key=None) == (400, {"code": "bad_request", "retryable": False})
    assert w.previews() == [(1, 0)] and w.jobs() == []


def test_a_preview_is_its_makers_only_and_any_other_is_preview_not_found(w):
    _, p = w.preview(w.owner, w.d1)
    for who in (w.owner2, w.member, w.outsider):
        assert w.apply(who, p) == (404, {"code": "preview_not_found", "retryable": False})
    assert w.post(w.owner, "previews/apply", preview_id="prv-99", idempotency_key="k",
                  confirm_token=p["confirm_token"])[1]["code"] == "preview_not_found"
    assert w.post(w.owner, "previews/apply", preview_id="not-a-preview", idempotency_key="k")[1]["code"] \
        == "preview_not_found"
    assert w.apply(None, p)[1]["code"] == "unauthenticated"
    assert w.jobs() == [] and w.previews() == [(1, 0)]


def test_an_apply_checks_the_callers_right_again_as_it_is_now(w):
    _, p = w.preview(w.owner2, w.d1)
    with transaction(w.c):  # the second owner is no owner any more (a member stays of the fleet)
        w.c.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE fleet_id = ? AND account_id = ?",
                    (w.north, w.owner2))
    assert w.apply(w.owner2, p)[1]["code"] == "forbidden"
    with transaction(w.c):
        w.c.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?", (w.north, w.owner2))
    assert w.apply(w.owner2, p)[1]["code"] == "not_found"
    assert w.jobs() == [] and w.audit() == []


def test_an_apply_checks_the_device_as_it_is_now_before_the_preview(w):
    _, p = w.preview(w.owner, w.d1)
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.d1,))
    assert w.apply(w.owner, p) == (409, {"code": "device_revoked", "retryable": False})
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = 'active' WHERE device_id = ?", (w.d1,))
        w.c.execute("DELETE FROM devices_enrolments WHERE device_id = ?", (w.d1,))  # it no longer advertises a reboot
    assert w.apply(w.owner, p)[1]["code"] == "unsupported"  # told that, never that the preview is stale
    assert w.jobs() == [] and w.previews() == [(1, 0)]


def test_a_confirmation_is_needed_and_is_the_previews_own(w):
    _, p = w.preview(w.owner, w.d1)
    _, q = w.preview(w.owner, w.d1)
    assert w.apply(w.owner, p, token=False) == (428, {"code": "confirmation_required", "retryable": False})
    assert w.apply(w.owner, p, token=q["confirm_token"])[1]["code"] == "confirmation_invalid"  # another preview's
    assert w.apply(w.owner, p, token="ct_" + "0" * 32)[1]["code"] == "confirmation_invalid"
    assert w.apply(w.owner, p, token="")[1]["code"] == "confirmation_invalid"
    assert w.jobs() == [] and w.audit() == []
    assert w.apply(w.owner, p)[0] == 202  # the refusals used nothing up


def test_a_preview_is_used_once_with_one_job(w):
    p, a = w.made(w.owner)
    assert w.apply(w.owner, p, key="k-2") == (409, {"code": "preview_consumed", "retryable": False})
    assert len(w.jobs()) == 1 and len(w.audit()) == 1


def test_a_preview_expires_at_its_time_and_not_before(w):
    _, p = w.preview(w.owner, w.d1)
    w.rig.clock.advance(299)
    assert w.apply(w.owner, p, key="early")[0] == 202
    _, q = w.preview(w.owner, w.d3)
    w.rig.clock.advance(300)  # now == expires_at
    assert w.apply(w.owner, q) == (409, {"code": "preview_expired", "retryable": False})
    assert len(w.jobs()) == 1


def test_a_device_that_changed_since_the_preview_makes_it_stale(w):
    _, p = w.preview(w.owner, w.d3)
    with transaction(w.c):  # an assignment raises the device's revision
        w.c.execute("UPDATE devices_devices SET revision = revision + 1 WHERE device_id = ?", (w.d3,))
    assert w.apply(w.owner, p) == (409, {"code": "stale_preview", "retryable": False})
    assert w.jobs() == []


def test_a_reboot_of_the_device_makes_every_other_preview_of_it_stale(w):
    _, p = w.preview(w.owner, w.d1)
    _, q = w.preview(w.owner, w.d1)
    assert w.apply(w.owner, p)[0] == 202
    assert w.apply(w.owner, q, key="k-2")[1]["code"] == "stale_preview"
    assert len(w.jobs()) == 1


def test_the_order_of_an_apply_expired_before_stale_before_the_confirmation(w):
    _, p = w.preview(w.owner, w.d3)
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET revision = revision + 1 WHERE device_id = ?", (w.d3,))
    assert w.apply(w.owner, p, token=False)[1]["code"] == "stale_preview"  # stale before the missing confirmation
    w.rig.clock.advance(300)
    assert w.apply(w.owner, p, token=False)[1]["code"] == "preview_expired"  # expired before stale
    bad = "ct_" + "0" * 32  # a wrong confirmation is judged last: every other refusal of the preview comes first
    assert w.apply(w.owner, p, token=bad)[1]["code"] == "preview_expired"
    done, _ = w.made(w.owner, "d1", key="k-done")
    assert w.apply(w.owner, done, key="k-other", token=bad)[1]["code"] == "preview_consumed"
    _, q = w.preview(w.owner, w.d3)
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET revision = revision + 1 WHERE device_id = ?", (w.d3,))
    assert w.apply(w.owner, q, token=bad)[1]["code"] == "stale_preview"


def test_an_audit_that_cannot_be_written_refuses_the_change_with_nothing_made(w):
    _, p = w.preview(w.owner, w.d1)
    with transaction(w.c):
        w.c.execute("CREATE TRIGGER test_audit_down BEFORE INSERT ON devices_audit BEGIN "
                    "SELECT RAISE(ABORT, 'audit down'); END")
    assert w.apply(w.owner, p) == (503, {"code": "unavailable", "retryable": True})
    assert w.jobs() == [] and w.previews() == [(1, 0)]
    assert w.preview(w.owner, w.d1)[0] == 200  # a preview needs no audit
    with transaction(w.c):
        w.c.execute("DROP TRIGGER test_audit_down")
    assert w.apply(w.owner, p)[0] == 202  # when it is back the same request is accepted


# -- idempotency ------------------------------------------------------------------------------------------------------

def test_the_same_key_and_preview_answer_the_first_job_and_do_nothing_again(w):
    p, a = w.made(w.owner)
    again = w.apply(w.owner, p)
    assert again == (200, a)  # the first answer, byte for byte
    w.rig.clock.advance(60)
    assert w.apply(w.owner, p) == (200, a)  # even later, even past the preview's expiry
    w.rig.clock.advance(400)
    assert w.apply(w.owner, p, token=False) == (200, a)  # a replay needs no confirmation again
    assert len(w.jobs()) == 1 and len(w.audit()) == 1


def test_the_same_key_for_another_preview_is_a_conflict_and_makes_nothing(w):
    p, a = w.made(w.owner)
    _, q = w.preview(w.owner, w.d3)
    assert w.apply(w.owner, q) == (409, {"code": "idempotency_conflict", "retryable": False})
    assert len(w.jobs()) == 1 and w.previews() == [(1, 1), (2, 0)]
    assert w.apply(w.owner, q, key="k-2")[0] == 202  # a new key is a new request


def test_a_new_key_on_a_used_preview_is_preview_consumed(w):
    p, a = w.made(w.owner)
    assert w.apply(w.owner, p, key="k-new")[1]["code"] == "preview_consumed"


def test_a_key_is_one_callers_own(w):
    p, a = w.made(w.owner, key="shared")
    _, q = w.preview(w.owner2, w.d3)
    status, b = w.apply(w.owner2, q, key="shared")
    assert status == 202 and b["job"]["id"] != a["job"]["id"]  # another owner's "shared" is not this owner's
    assert w.apply(w.owner, p, key="shared") == (200, a)


# -- getJob, listJobs ---------------------------------------------------------------------------------------------------

def test_a_caller_reads_lists_and_cancels_only_the_jobs_they_made(w):
    _, a1 = w.made(w.owner, "d1", "k-1")
    _, p = w.preview(w.owner2, w.d3)
    _, a2 = w.apply(w.owner2, p, key="k-1")
    j1, j2 = a1["job"]["id"], a2["job"]["id"]
    assert w.post(w.owner, "jobs/read", job_id=j1) == (200, a1["job"])
    for other in (w.owner2, w.member, w.outsider, w.user):
        assert w.post(other, "jobs/read", job_id=j1)[1]["code"] == "not_found"
        assert w.post(other, "jobs/cancel", job_id=j1)[1]["code"] == "not_found"
    assert w.post(w.owner, "jobs/read", job_id=j2)[1]["code"] == "not_found"
    for bad in ("job-99", f"job-{dm.JOB_BASE + 99}", "job-0", "job_1", "1", "job-" + "9" * 40):
        assert w.post(w.owner, "jobs/read", job_id=bad) == (404, {"code": "not_found", "retryable": False}), bad
    assert w.post(w.owner, "jobs/list") == (200, {"jobs": [a1["job"]]})
    assert w.post(w.owner2, "jobs/list") == (200, {"jobs": [a2["job"]]})
    assert w.post(w.outsider, "jobs/list") == (200, {"jobs": []})  # nobody else's job is listed
    assert w.post(w.owner, "jobs/list", device_id=w.d1) == (200, {"jobs": [a1["job"]]})
    assert w.post(w.owner, "jobs/list", device_id=w.d3) == (200, {"jobs": []})
    assert w.post(None, "jobs/read", job_id=j1)[0] == 401 and w.post(None, "jobs/list")[0] == 401


def test_a_job_is_listed_in_the_order_it_was_made(w):
    ids = []
    for i, dev in enumerate((w.d1, w.d3)):
        w.rig.clock.advance(1)
        _, p = w.preview(w.owner, dev)
        ids.append(w.apply(w.owner, p, key=f"k-{i}")[1]["job"]["id"])
    assert [j["id"] for j in w.post(w.owner, "jobs/list")[1]["jobs"]] == ids


def test_a_job_that_stayed_accepted_for_its_lifetime_is_expired_and_audited_once(w):
    _, a = w.made(w.owner)
    w.rig.clock.advance(604800)
    status, job = w.post(w.owner, "jobs/read", job_id=a["job"]["id"])
    assert status == 200 and job["state"] == "expired" and job["outcome"] == {
        "reason": "expiry", "device_status": None, "at": T0 + 604800}
    assert job["reboot"] == {"phase": "not_confirmed"}
    w.post(w.owner, "jobs/read", job_id=a["job"]["id"])
    w.post(w.owner, "jobs/list")
    assert [r[1:] for r in w.audit()][1:] == [("job_expired", w.north, w.d1, a["job"]["id"])]  # once
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])[1]["code"] == "not_cancellable"


def test_the_result_of_a_job_is_withheld_once_the_creator_is_no_owner_of_the_fleet(w):
    _, a = w.made(w.owner2, "d1")
    with transaction(w.c):
        w.c.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE fleet_id = ? AND account_id = ?",
                    (w.north, w.owner2))
    status, job = w.post(w.owner2, "jobs/read", job_id=a["job"]["id"])
    assert status == 200 and job["result_withheld"] is True and "reboot" not in job  # still theirs to read
    assert job["id"] == a["job"]["id"] and job["state"] == "accepted"


def test_a_job_the_device_answered_shows_the_phase_the_core_can_vouch_for(w):
    _, a = w.made(w.owner)
    jid = a["job"]["id"]

    def state(s: str, reason: str | None = None) -> dict:
        with transaction(w.c):
            w.c.execute("PRAGMA foreign_keys = ON")
            w.c.execute("DROP TRIGGER IF EXISTS jobs_state_moves_by_the_table")
            w.c.execute("DROP TRIGGER IF EXISTS jobs_terminal_is_final")
            w.c.execute("UPDATE jobs_jobs SET state = ?, outcome_reason = ?, outcome_at = ? WHERE seq = 1",
                        (s, reason, T0 if reason else None))
        return w.post(w.owner, "jobs/read", job_id=jid)[1]

    assert state("dispatched")["reboot"] == {"phase": "requested"}
    assert state("running")["reboot"] == {"phase": "rebooting"}
    # no hello and no boot counter is read yet: a device's final answer never says the device came back
    assert state("succeeded", "device_final")["reboot"] == {"phase": "rebooting"}
    for s, r in (("failed", "device_final"), ("unknown", "abandon_deadline"), ("refused", "nothing_ran")):
        assert state(s, r)["reboot"] == {"phase": "not_confirmed"}, s


# -- cancelJob ------------------------------------------------------------------------------------------------------------

def test_a_job_not_yet_dispatched_is_cancelled_at_once_and_audited(w):
    _, a = w.made(w.owner)
    status, job = w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])
    assert status == 200 and job["state"] == "cancelled" and job["cancel_requested_at"] is None
    assert job["outcome"] == {"reason": "caller_before_dispatch", "device_status": None, "at": T0}
    assert job["reboot"] == {"phase": "not_confirmed"}
    assert w.audit()[-1] == (w.owner, "job_cancelled", w.north, w.d1, a["job"]["id"])
    assert w.jobs()[0][3] == "cancelled"  # the store's own job, so the worker never delivers it
    assert jobs_api.open_store(w.c, signer=object(), clock=w.rig.clock).open_jobs() == []
    assert w.post(w.owner, "jobs/read", job_id=a["job"]["id"])[1]["state"] == "cancelled"


def test_a_second_cancel_and_a_cancel_of_an_ended_job_are_not_cancellable(w):
    _, a = w.made(w.owner)
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])[0] == 200
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"]) == (409, {"code": "not_cancellable",
                                                                          "retryable": False})
    assert len([r for r in w.audit() if r[1] == "job_cancelled"]) == 1


def test_a_reboot_that_was_sent_cannot_be_called_back(w):
    """After dispatch only an update that has not begun to write can be cancelled: a reboot is not, and no
    ``job.cancel`` is signed for it."""
    _, a = w.made(w.owner)
    with transaction(w.c):
        w.c.execute("UPDATE jobs_jobs SET state = 'dispatched' WHERE seq = 1")
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])[1]["code"] == "not_cancellable"
    assert w.rows("SELECT state, cancel_requested_at FROM jobs_jobs") == [("dispatched", None)]
    assert w.rows("SELECT count(*) FROM jobs_controls") == [(0,)]


def test_nothing_is_sent_to_a_revoked_device_not_even_a_cancel(w):
    _, a = w.made(w.owner)
    with transaction(w.c):
        w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.d1,))
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"]) == (409, {"code": "device_revoked",
                                                                           "retryable": False})
    assert w.jobs()[0][3] == "accepted"


def test_a_cancel_whose_audit_cannot_be_written_changes_nothing(w):
    _, a = w.made(w.owner)
    with transaction(w.c):
        w.c.execute("CREATE TRIGGER test_audit_down BEFORE INSERT ON devices_audit BEGIN "
                    "SELECT RAISE(ABORT, 'audit down'); END")
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])[1]["code"] == "unavailable"
    assert w.jobs()[0][3] == "accepted"


def test_only_the_creator_cancels_a_job(w):
    _, a = w.made(w.owner)
    for who in (w.owner2, w.member, w.user, w.outsider):
        assert w.post(who, "jobs/cancel", job_id=a["job"]["id"])[1]["code"] == "not_found"
    assert w.jobs()[0][3] == "accepted"


# -- the delivery sees the caller's right again -----------------------------------------------------------------------

def test_a_job_whose_owner_lost_the_right_is_refused_before_anything_is_sent_and_audited(w):
    _, a = w.made(w.owner2, "d1")
    with transaction(w.c):
        w.c.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE fleet_id = ? AND account_id = ?",
                    (w.north, w.owner2))
    store = jobs_api.open_store(w.c, signer=_Signer(), clock=w.rig.clock)
    assert store.claim("worker", "job_1").response["outcome"] == "claimed"
    store.deliver("worker", "job_1")
    status, job = w.post(w.owner2, "jobs/read", job_id=a["job"]["id"])
    assert (job["state"], job["outcome"]["reason"]) == ("refused", "authority")
    assert w.audit()[-1] == (w.peer, "job_refused", w.north, w.d1, a["job"]["id"])


class _Signer:
    def sign(self, device, request_id, job_number, command):
        return f"signed:{request_id}"


World.peer = "peer-a"


# -- an enrolment's job answers the same routes ------------------------------------------------------------------------

def test_a_job_that_is_not_this_cores_to_make_is_not_found_without_enrolments(w):
    assert w.post(w.owner, "jobs/read", job_id="job-1")[1]["code"] == "not_found"
    assert w.post(w.owner, "jobs/cancel", job_id="job-1")[1]["code"] == "not_found"


# -- the resolver's rows and the routes ----------------------------------------------------------------------------------

def test_the_routes_are_core_operations_of_the_resolvers_rows(rig):
    routes = {r.path: r.endpoint.core_operation for r in rig.client.app.routes if "/device-management/" in r.path}
    assert routes == {f"{DM}/previews/create": ("previewOperation", "device.change"),
                      f"{DM}/previews/apply": ("applyPreview", "device.change"),
                      f"{DM}/jobs/read": ("getJob", "jobs.read"), f"{DM}/jobs/list": ("listJobs", "jobs.read"),
                      f"{DM}/jobs/cancel": ("cancelJob", "jobs.cancel"),
                      f"{DM}/devices/read": ("getDevice", "device.read"),
                      f"{DM}/fleets/devices": ("listFleetDevices", "fleet.inventory"),
                      f"{DM}/offers/list": ("listDeviceAssignmentOffers", "offers.list"),
                      f"{DM}/fleets/list": ("listFleets", "fleets.list"),
                      f"{DM}/fleets/accounts": ("listFleetAccounts", "fleet.accounts"),
                      f"{DM}/capabilities": ("getCapabilities", "device.read")}


def test_a_request_without_the_service_token_or_with_a_malformed_body_is_refused_before_anything(rig, w):
    r = rig.client.post(f"{DM}/jobs/list", json={"caller": w.caller(w.owner)})
    assert r.status_code == 401
    for body in ({}, {"caller": w.caller(w.owner), "extra": 1}, {"caller": w.caller(w.owner), "device_id": 5}):
        assert rig.post(f"{DM}/jobs/list", body).status_code == 422
    assert rig.post(f"{DM}/previews/create", {"caller": w.caller(w.owner), "device_id": w.d1}).status_code == 422
    assert rig.post(f"{DM}/previews/apply", {"caller": w.caller(w.owner), "preview_id": "prv-1",
                                              "confirm_token": 5}).status_code == 422


def test_the_job_tables_hold_their_rules_below_the_code(w):
    p, a = w.made(w.owner)
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])[0] == 200  # its audit mark is set
    for sql in ("UPDATE jobs_dm_previews SET consumed = 0", "UPDATE jobs_dm_previews SET token = 'ct_' || hex(randomblob(16))",
                "UPDATE jobs_dm_previews SET device_id = 'x'", "UPDATE jobs_dm_applies SET body = '{}'",
                "UPDATE jobs_dm_jobs SET operation = 'device.assign'", "UPDATE jobs_dm_jobs SET audited = 0"):
        with pytest.raises(sqlite3.IntegrityError):
            with transaction(w.c):
                w.c.execute(sql)
