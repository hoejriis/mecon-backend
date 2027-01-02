"""Write-only values leave the store when their job closes (``jobs.scrub``, contracts/device-management/v1).

Each terminal path of the job store is driven with a job that carries a write-only argument (the reboot, made to take
a write-only ``note`` and a plain ``tag``, as in ``test_jobs_dm_args.py``), and a dump of the whole database is searched
for the value: while the job is open it is in the job's own columns and nowhere else; once the job is terminal it is
nowhere. The plain argument stays, the first answer of an apply is still replayed, and a database written before the
rule is cleaned when its store is opened. Every value is made up.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3

import pytest

from mecon_core import backup as B
from mecon_core import migrations as M
from mecon_core.db import connect, transaction
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import dm, dm_args, scrub, store
from mecon_core.jobs.catalogue import OPS
from mecon_core.jobs.device_ports import DeviceAuthority
from mecon_core.jobs.dm_args import PLAIN, WRITE_ONLY

from test_jobs_dm_routes import rig, w  # noqa: F401  (pytest fixtures)

SECRET = "hunter2-wo-value-81"
NOTE = "plain-note-value"
OWN = ("jobs_jobs", "jobs_dm_jobs", "jobs_attempts")  # the tables an open job's values are kept in


@pytest.fixture
def carried(monkeypatch):
    monkeypatch.setitem(dm_args.ARGUMENTS, "device.reboot", {"note": WRITE_ONLY, "tag": PLAIN})
    entry = dict(OPS["device.reboot"], args={"type": "object", "additionalProperties": False, "required": [],
                                              "properties": {"note": {"type": "string"}, "tag": {"type": "string"}}})
    monkeypatch.setitem(OPS, "device.reboot", entry)


class Gate:
    """The store's authority port: the device's real facts, and a switch for the right."""

    def __init__(self, c, clock) -> None:
        self.real, self.on = DeviceAuthority(c, clock), True

    def role(self, device):
        return self.real.role(device)

    def allowed(self, caller, device):
        return self.on and self.real.allowed(caller, device)


class Signer:
    """Signed bytes that carry the command, as the real ones do."""

    def sign(self, device, request_id, job_number, command):
        return f"signed:{request_id}:{json.dumps(command, sort_keys=True)}"


class Lane:
    """The delivering store (the broker worker's) on the world's file, and the steps of a delivery."""

    def __init__(self, w) -> None:
        self.w = w
        self.gate = Gate(w.c, w.rig.clock)
        self.store = jobs_api.JobStore(w.c, clock=w.rig.clock, authority=self.gate, signer=Signer())

    def ship(self, jid: str) -> None:
        assert self.store.claim("worker_1", jid).response["outcome"] == "claimed"
        assert self.store.deliver("worker_1", jid).response["outcome"] == "delivered"
        assert self.store.transport_ack(jid, "att_1").response["outcome"] == "recorded"

    def answer(self, rq: int, number: int, **r) -> None:
        got = self.store.device_answer({"signed_by": self.w.d1, "request_id": f"rq-{rq}", "job_number": number, **r})
        assert got.response["outcome"] == "applied", got.response


def dump(c) -> str:
    return "\n".join(c.iterdump())


def made(w):
    status, p = w.preview(w.owner, w.d1, tag=NOTE, note=SECRET)
    assert status == 200, p
    status, a = w.apply(w.owner, p, key="k-wo")
    assert status == 202, a
    return p, a, f"job_{int(a['job']['id'].split('-')[1]) - dm.JOB_BASE}"


def state(w, jid: str) -> str:
    return w.rows("SELECT state FROM jobs_jobs WHERE seq = ?", int(jid.split("_")[1]))[0][0]


# ---- each terminal path -----------------------------------------------------------------------------------------------

def _cancelled_before_dispatch(w, lane, a, jid):
    assert w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])[0] == 200


def _expired(w, lane, a, jid):
    w.rig.clock.advance(dm.JOB_TTL_S)
    assert w.post(w.owner, "jobs/read", job_id=a["job"]["id"])[1]["state"] == "expired"


def _refused_authority(w, lane, a, jid):
    lane.gate.on = False
    assert lane.store.claim("worker_1", jid).response["outcome"] == "claimed"
    assert lane.store.deliver("worker_1", jid).response["outcome"] == "refused"


def _succeeded(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="ok", state="accepted", boot=4)
    w.rig.clock.advance(15)
    assert lane.store.ask_hello(jid).response["outcome"] == "asked"  # a reboot succeeds by the device's return only
    got = lane.store.device_answer({"signed_by": w.d1, "request_id": "rq-2", "job_number": None, "status": "ok",
                                    "hello": True, "boot": 5})
    assert got.response["outcome"] == "returned"


def _failed(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="failed")


def _refused_nothing_ran(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="invalid")


def _unknown_reported(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="ok", state="unknown")


def _unknown_lost(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="failed", error="unknown-job")


def _unknown_abandoned(w, lane, a, jid):
    lane.ship(jid)
    w.rig.clock.advance(3600)
    lane.store.tick()


def _refused_waiting_for_a_new_attempt(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="refused", error="replay", mark=5)  # nothing ran: a new attempt is awaited
    assert state(w, jid) == "dispatched"
    w.rig.clock.advance(dm.JOB_TTL_S)
    lane.store.tick()


def _cancelled_by_the_device(w, lane, a, jid):
    lane.ship(jid)
    lane.answer(1, 1, status="ok", state="accepted")
    assert lane.store.cancel(w.owner, jid).response["outcome"] == "cancel_requested"
    lane.answer(1, 1, status="ok", state="cancelled")  # a reboot has no job.cancel to send: the device reports it


PATHS = [
    ("cancelled", _cancelled_before_dispatch), ("expired", _expired), ("refused", _refused_authority),
    ("succeeded", _succeeded), ("failed", _failed), ("refused", _refused_nothing_ran),
    ("unknown", _unknown_reported), ("unknown", _unknown_lost), ("unknown", _unknown_abandoned),
    ("refused", _refused_waiting_for_a_new_attempt), ("cancelled", _cancelled_by_the_device)]


@pytest.mark.parametrize("final, drive", PATHS, ids=[d.__name__.lstrip("_") for _, d in PATHS])
def test_a_job_that_ends_this_way_keeps_no_write_only_value_anywhere(w, carried, final, drive, caplog):
    caplog.set_level(logging.DEBUG)
    p, a, jid = made(w)
    lane = Lane(w)
    seq = int(jid.split("_")[1])
    # open: the job holds the value (it is to be delivered), in its own columns
    assert SECRET in w.rows("SELECT command FROM jobs_jobs WHERE seq = ?", seq)[0][0]
    assert SECRET in w.rows("SELECT args FROM jobs_dm_jobs WHERE job_seq = ?", seq)[0][0]
    drive(w, lane, a, jid)
    assert state(w, jid) == final
    # closed: nowhere in the whole database, nowhere in the answers, nowhere in the log
    assert SECRET not in dump(w.c)
    assert SECRET not in caplog.text
    # what stays: the plain argument, the first answer, the numbers of the attempts
    assert NOTE in dump(w.c)
    assert json.loads(w.rows("SELECT command FROM jobs_jobs WHERE seq = ?", seq)[0][0]) == {
        "op": "device.reboot", "args": {"tag": NOTE}}
    assert json.loads(w.rows("SELECT args FROM jobs_dm_jobs WHERE job_seq = ?", seq)[0][0]) == {"tag": NOTE}
    assert json.loads(w.rows("SELECT request_body FROM jobs_jobs WHERE seq = ?", seq)[0][0])["command"] == {
        "op": "device.reboot", "args": {"tag": NOTE}}
    assert {r[0] for r in w.rows("SELECT bytes FROM jobs_attempts WHERE job_seq = ?", seq)} <= {scrub.REDACTED}
    status, again = w.apply(w.owner, p, key="k-wo")
    assert (status, again) == (200, a) and SECRET not in json.dumps(again)
    status, read = w.post(w.owner, "jobs/read", job_id=a["job"]["id"])
    assert status == 200 and read["args"] == {"tag": NOTE} and SECRET not in json.dumps(read)
    view = lane.store.views()[0]
    assert SECRET not in json.dumps(view, default=str)
    assert all(x["bytes"] is None for x in view["attempts"])


def test_an_open_job_holds_its_value_for_delivery_and_in_no_other_table(w, carried):
    p, a, jid = made(w)
    lane = Lane(w)
    lane.ship(jid)
    assert state(w, jid) == "dispatched"
    for table in (r[0] for r in w.rows("SELECT name FROM sqlite_master WHERE type = 'table'")):
        text = json.dumps(w.rows(f"SELECT * FROM {table}"), default=str)
        assert (SECRET in text) == (table in OWN), table  # the job's, its arguments' and its attempts' rows only
    assert SECRET in w.rows("SELECT bytes FROM jobs_attempts")[0][0]  # the bytes that are delivered
    with transaction(w.c):  # the scrub itself leaves an open job alone, whoever asks
        assert scrub.scrub_job(w.c, int(jid.split("_")[1])) is False
        assert scrub.scrub_closed(w.c, int(w.rig.clock())) == 1  # the consumed preview, which holds no value; no job
    assert SECRET in w.rows("SELECT bytes FROM jobs_attempts")[0][0] and SECRET in dump(w.c)
    assert w.rows("SELECT args FROM jobs_dm_previews")[0][0] == json.dumps({"tag": NOTE}, separators=(",", ":"))
    # a read and a replay of the open job show nothing
    assert SECRET not in json.dumps([w.apply(w.owner, p, key="k-wo"), w.post(w.owner, "jobs/read", job_id=a["job"]["id"]),
                                     w.post(w.owner, "jobs/list"), lane.store.views()], default=str)


def test_an_open_job_is_not_touched_by_the_end_of_another(w, carried):
    _, a, jid = made(w)
    status, p2 = w.preview(w.owner, w.d3, tag=NOTE, note=SECRET + "-2")  # a repeater: its own job
    status, a2 = w.apply(w.owner, p2, key="k-2")
    assert status == 202
    assert w.post(w.owner, "jobs/cancel", job_id=a2["job"]["id"])[0] == 200  # the second ends at once
    dumped = dump(w.c)
    assert SECRET + "-2" not in dumped
    assert SECRET in w.rows("SELECT command FROM jobs_jobs WHERE seq = 1")[0][0]  # the first is open and keeps it
    assert state(w, jid) == "accepted"


# ---- a preview ------------------------------------------------------------------------------------------------------------

def test_a_preview_keeps_its_value_until_it_expires_or_is_consumed(w, carried):
    status, p = w.preview(w.owner, w.d1, tag=NOTE, note=SECRET)
    assert status == 200 and SECRET in dump(w.c)  # an apply is still to come
    w.rig.clock.advance(299)
    w.post(w.owner, "jobs/list")
    assert SECRET in dump(w.c)
    w.rig.clock.advance(1)  # now == expires_at
    w.post(w.owner, "jobs/list")
    assert SECRET not in dump(w.c)
    assert w.rows("SELECT args, scrubbed FROM jobs_dm_previews") == [('{"tag":"%s"}' % NOTE, 1)]
    assert w.apply(w.owner, p) == (409, {"code": "preview_expired", "retryable": False})


def test_an_applied_preview_keeps_nothing_while_its_job_is_open(w, carried):
    _, a, jid = made(w)
    assert state(w, jid) == "accepted"
    assert SECRET not in w.rows("SELECT args FROM jobs_dm_previews")[0][0]
    assert w.rows("SELECT consumed, scrubbed FROM jobs_dm_previews") == [(1, 1)]
    assert SECRET in w.rows("SELECT args FROM jobs_dm_jobs")[0][0]


def test_a_plain_only_job_and_its_preview_are_left_as_they_are(w):
    status, p = w.preview(w.owner, w.d1)
    status, a = w.apply(w.owner, p)
    w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])
    assert w.rows("SELECT command, args FROM jobs_jobs j JOIN jobs_dm_jobs d ON d.job_seq = j.seq") == [
        ('{"args":{},"op":"device.reboot"}', "{}")]


def test_nothing_persisted_holds_a_value_the_audit_the_applies_and_the_log_included(w, carried, caplog):
    caplog.set_level(logging.DEBUG)
    p, a, jid = made(w)
    w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])
    for table in ("devices_audit", "jobs_dm_applies", "jobs_events", "jobs_controls", "jobs_requests"):
        assert SECRET not in json.dumps(w.rows(f"SELECT * FROM {table}"), default=str), table
    assert SECRET not in caplog.text and SECRET not in dump(w.c)


# ---- the backup ------------------------------------------------------------------------------------------------------------

def _backup_dump(w, tmp_path) -> str:
    path = w.rig.core.path("core")
    out = B.backup({"core": path}, str(tmp_path / "bk"), busy_timeout_ms=1000)
    c = sqlite3.connect(os.path.join(out, "core.sqlite3"))
    try:
        return dump(c)
    finally:
        c.close()


def _raw(*paths) -> bytes:
    return b"".join(open(p, "rb").read() for p in paths if os.path.isfile(p))


def test_the_files_of_the_store_the_log_and_a_backup_hold_nothing_of_a_closed_job(w, carried, tmp_path, caplog):
    """The bytes on disk, not the rows: the database file, its write-ahead log and a backup's file."""
    caplog.set_level(logging.DEBUG)
    path = w.rig.core.path("core")
    files = (path, path + "-wal")
    lane = Lane(w)
    _, a, jid = made(w)
    lane.ship(jid)
    assert SECRET.encode() in _raw(*files)
    lane.answer(1, 1, status="ok", state="accepted", boot=4)
    w.rig.clock.advance(15)
    assert lane.store.ask_hello(jid).response["outcome"] == "asked"  # a reboot succeeds by the device's return only
    got = lane.store.device_answer({"signed_by": w.d1, "request_id": "rq-2", "job_number": None, "status": "ok",
                                    "hello": True, "boot": 5})
    assert got.response["outcome"] == "returned"
    assert state(w, jid) == "succeeded"
    assert SECRET.encode() not in _raw(*files)
    out = B.backup({"core": path}, str(tmp_path / "bk"), busy_timeout_ms=1000)
    copy = _raw(*(os.path.join(out, f) for f in os.listdir(out)))
    assert NOTE.encode() in copy and SECRET.encode() not in copy
    assert SECRET not in caplog.text


def test_the_files_hold_nothing_of_a_preview_that_expired(w, carried):
    path = w.rig.core.path("core")
    files = (path, path + "-wal")
    assert w.preview(w.owner, w.d1, tag=NOTE, note=SECRET)[0] == 200
    assert SECRET.encode() in _raw(*files)
    w.rig.clock.advance(dm.PREVIEW_TTL_S)
    w.preview(w.owner, w.d1)
    assert SECRET.encode() not in _raw(*files)


def test_opening_a_store_empties_the_log_a_stopped_process_left(w, carried):
    path = w.rig.core.path("core")
    with transaction(w.c):
        w.c.execute("SELECT 1")
    assert os.path.getsize(path + "-wal") > 0
    Lane(w)
    assert os.path.getsize(path + "-wal") == 0


def test_a_backup_carries_the_value_of_an_open_job_and_of_no_closed_one(w, carried, tmp_path):
    _, a, jid = made(w)
    assert SECRET in _backup_dump(w, tmp_path)  # documented: the open job is still to be delivered
    w.post(w.owner, "jobs/cancel", job_id=a["job"]["id"])
    assert SECRET not in _backup_dump(w, tmp_path)


# ---- a database written before the rule ------------------------------------------------------------------------------------

class _Ports:
    def role(self, device):
        return "companion"

    def allowed(self, caller, device):
        return True


class _Clock:
    t = 1_800_000_000

    def __call__(self):
        return self.t


def _legacy(path: str) -> None:
    """A file at step 4 of the jobs migrations holding: two ended jobs and a consumed and an expired preview with
    their values, an open job with its value, and a job of the store that is none of the device-management ones."""
    c = connect(path)
    M.ensure_framework(c)
    M.up(c, jobs_api.MODULE, to=4)
    cmd = json.dumps({"op": "device.reboot", "args": {"note": SECRET, "tag": NOTE}}, sort_keys=True)
    body = json.dumps({"command": json.loads(cmd), "device": "d1", "ttl_s": 600}, sort_keys=True)
    with transaction(c):
        for seq, st, reason in ((1, "succeeded", "device_final"), (2, "cancelled", "caller_before_dispatch"),
                                (3, "accepted", None), (4, "succeeded", "device_final")):
            c.execute("INSERT INTO jobs_jobs (seq, caller, device, command, request_body, state, created_at, "
                      "updated_at, expires_at, outcome_reason, outcome_at) VALUES (?, 'u', ?, ?, ?, ?, 1, 1, 9, ?, ?)",
                      (seq, f"d{seq}", cmd, body, st, reason, None if reason is None else 5))
            c.execute("INSERT INTO jobs_attempts (seq, job_seq, device, request_seq, job_number, bytes, dispositions, "
                      "signed_at) VALUES (?, ?, ?, ?, 1, ?, '{}', 1)", (seq, seq, f"d{seq}", seq, f"signed:{cmd}"))
            c.execute("INSERT INTO jobs_requests (request_seq, device, command, job_number, plain_read, owner, "
                      "job_seq, bytes, signed_at, dispositions) VALUES (?, ?, ?, 1, 0, 'attempt', ?, ?, 1, '{}')",
                      (seq, f"d{seq}", cmd, seq, f"signed:{cmd}"))
        for seq, consumed, expires in ((1, 1, 9), (2, 0, 9), (3, 0, 4_000_000_000)):
            c.execute("INSERT INTO jobs_dm_previews (seq, actor, device_id, operation, args, rev, change, created_at, "
                      "expires_at, token, consumed) VALUES (?, 'u', 'd1', 'device.reboot', ?, 1, '{}', 1, ?, ?, ?)",
                      (seq, json.dumps(json.loads(cmd)["args"], sort_keys=True), expires, "ct_" + "0" * 32, consumed))
        for seq in (1, 2, 3):  # jobs 1 to 3 are device-management jobs; job 4 is another peer's, with its own value
            c.execute("INSERT INTO jobs_dm_jobs (job_seq, operation, fleet_id, preview_seq, args) "
                      "VALUES (?, 'device.reboot', 'f', ?, ?)", (seq, seq, json.dumps(json.loads(cmd)["args"])))
    c.close()


def _open(path: str):
    c = connect(path)
    M.up(c, jobs_api.MODULE)
    return c, jobs_api.JobStore(c, clock=_Clock(), authority=_Ports(), signer=Signer())


def _rows(c, sql, *a):
    return c.execute(sql, a).fetchall()


def test_a_database_written_before_the_rule_is_cleaned_when_its_store_is_opened(tmp_path, monkeypatch):
    monkeypatch.setitem(dm_args.ARGUMENTS, "device.reboot", {"note": WRITE_ONLY, "tag": PLAIN})
    path = str(tmp_path / "core.sqlite3")
    _legacy(path)
    c, _ = _open(path)
    try:
        for t in (1, 2):  # the ended jobs and the preview of one
            assert SECRET not in json.dumps(_rows(c, "SELECT * FROM jobs_jobs WHERE seq = ?", t))
            assert SECRET not in json.dumps(_rows(c, "SELECT * FROM jobs_dm_jobs WHERE job_seq = ?", t))
            assert SECRET not in json.dumps(_rows(c, "SELECT * FROM jobs_attempts WHERE job_seq = ?", t))
            assert SECRET not in json.dumps(_rows(c, "SELECT * FROM jobs_requests WHERE job_seq = ?", t))
        assert _rows(c, "SELECT bytes FROM jobs_attempts WHERE job_seq = 1") == [(scrub.REDACTED,)]
        assert _rows(c, "SELECT bytes FROM jobs_requests WHERE job_seq = 1") == [(scrub.REDACTED,)]
        assert _rows(c, "SELECT args FROM jobs_dm_previews WHERE seq IN (1, 2) ORDER BY seq") == [
            ('{"tag":"%s"}' % NOTE,)] * 2  # consumed, and expired unused
        assert json.loads(_rows(c, "SELECT command FROM jobs_jobs WHERE seq = 1")[0][0]) == {
            "op": "device.reboot", "args": {"tag": NOTE}}
        # kept: the open job and its preview (still to be delivered / applied), and a job that is not one of these
        assert SECRET in json.dumps(_rows(c, "SELECT * FROM jobs_jobs WHERE seq = 3"))
        assert SECRET in json.dumps(_rows(c, "SELECT * FROM jobs_attempts WHERE job_seq = 3"))
        assert SECRET in json.dumps(_rows(c, "SELECT args FROM jobs_dm_previews WHERE seq = 3"))
        assert SECRET in json.dumps(_rows(c, "SELECT * FROM jobs_jobs WHERE seq = 4"))
        before = dump(c).replace("('boot',1)", "").replace("('boot',2)", "")
    finally:
        c.close()
    c, _ = _open(path)  # again: nothing changes
    try:
        assert dump(c).replace("('boot',1)", "").replace("('boot',2)", "") == before  # but for the boot counter
    finally:
        c.close()


def test_the_scrub_removes_a_plain_argument_of_no_job(tmp_path, monkeypatch):
    monkeypatch.setitem(dm_args.ARGUMENTS, "device.reboot", {"note": WRITE_ONLY, "tag": PLAIN})
    path = str(tmp_path / "core.sqlite3")
    _legacy(path)
    c, _ = _open(path)
    try:
        assert NOTE in json.dumps(_rows(c, "SELECT * FROM jobs_dm_jobs WHERE job_seq = 1"))
        assert NOTE in json.dumps(_rows(c, "SELECT * FROM jobs_dm_previews WHERE seq = 1"))
        assert NOTE in json.dumps(_rows(c, "SELECT * FROM jobs_jobs WHERE seq = 3"))
    finally:
        c.close()


# ---- what the schema lets a closed job's copies do -----------------------------------------------------------------------

def test_the_schema_lets_only_a_closed_jobs_copies_shrink(tmp_path, monkeypatch):
    monkeypatch.setitem(dm_args.ARGUMENTS, "device.reboot", {"note": WRITE_ONLY, "tag": PLAIN})
    path = str(tmp_path / "core.sqlite3")
    _legacy(path)
    c = connect(path)
    M.up(c, jobs_api.MODULE)  # the schema only: no store is opened, nothing is scrubbed yet
    try:
        def refused(sql, *a):
            with pytest.raises(sqlite3.DatabaseError):
                with transaction(c):
                    c.execute(sql, a)

        # an open job: nothing moves
        refused("UPDATE jobs_attempts SET bytes = ? WHERE job_seq = 3", scrub.REDACTED)
        refused("UPDATE jobs_requests SET bytes = ? WHERE job_seq = 3", scrub.REDACTED)
        refused("UPDATE jobs_requests SET command = '{}' WHERE job_seq = 3")
        refused("UPDATE jobs_dm_jobs SET args = '{}' WHERE job_seq = 3")
        # a closed job: only to the redacted mark, or to something shorter, and nothing else
        refused("UPDATE jobs_attempts SET bytes = 'anything else' WHERE job_seq = 1")
        refused("UPDATE jobs_attempts SET device = 'x' WHERE job_seq = 1")
        refused("UPDATE jobs_requests SET bytes = 'anything else' WHERE job_seq = 1")
        refused("UPDATE jobs_requests SET command = ? WHERE job_seq = 1", "x" * 400)
        refused("UPDATE jobs_requests SET device = 'x' WHERE job_seq = 1")
        refused("UPDATE jobs_dm_jobs SET args = ? WHERE job_seq = 1", "y" * 400)
        refused("UPDATE jobs_dm_jobs SET operation = 'device.move' WHERE job_seq = 1")
        refused("UPDATE jobs_dm_previews SET args = ? WHERE seq = 1", "y" * 400)
        refused("UPDATE jobs_dm_previews SET token = ? WHERE seq = 1", "ct_" + "1" * 32)
        with transaction(c):
            c.execute("UPDATE jobs_attempts SET bytes = ? WHERE job_seq = 1", (scrub.REDACTED,))
            c.execute("UPDATE jobs_requests SET bytes = ?, command = '{}' WHERE job_seq = 1", (scrub.REDACTED,))
            c.execute("UPDATE jobs_dm_jobs SET args = '{}' WHERE job_seq = 1")
            c.execute("UPDATE jobs_dm_previews SET args = '{}' WHERE seq = 1")
    finally:
        c.close()


def test_step_6_goes_down_and_up_again(tmp_path):
    """Going down restores every index and trigger of step 5 as it was, those that step 5's table rebuild made too."""
    path = str(tmp_path / "core.sqlite3")
    c = connect(path)

    def texts():
        return dict(c.execute("SELECT name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') "
                              "AND tbl_name LIKE 'jobs_%'"))

    M.ensure_framework(c)
    M.up(c, jobs_api.MODULE, to=5)
    at5 = texts()
    assert M.up(c, jobs_api.MODULE, to=6) == [6] and scrub.ready(c)
    at6 = texts()
    assert {n for n in at5 if at6.get(n) != at5[n]} == {
        "jobs_attempt_is_fixed", "jobs_request_is_fixed", "jobs_dm_preview_is_fixed", "jobs_dm_job_is_fixed"}
    assert M.down(c, jobs_api.MODULE, 5) == [6] and "scrubbed" not in {
        r[1] for r in c.execute("PRAGMA table_info(jobs_dm_previews)")}
    assert texts() == at5
    assert M.up(c, jobs_api.MODULE, to=6) == [6] and scrub.ready(c) and texts() == at6
    c.close()


def test_the_terminal_states_of_the_store_and_of_the_scrub_are_the_same():
    assert set(scrub.TERMINAL_STATES) == set(store.TERMINAL)
