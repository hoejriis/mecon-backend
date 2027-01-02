"""The arguments of the device-management operations and what a read may show of them (``jobs.dm_args``,
contracts/device-management/v1).

The first part walks the table against the contract's own text, so the two cannot drift. The second part makes jobs
that carry a write-only argument and reads them back through every path (apply, replay, getJob, listJobs, cancelJob,
the audit, the store's own view) and the log: the value is in none of them. Every value is made up.
"""
from __future__ import annotations

import json
import logging
import pathlib
import re

import pytest

from mecon_core.db import transaction
from mecon_core.jobs import dm, dm_args, store
from mecon_core.jobs.catalogue import OPS
from mecon_core.jobs.dm_args import PLAIN, WRITE_ONLY

# the fixtures of the routes test: one world, one rig
from test_jobs_dm_routes import rig, w  # noqa: F401  (pytest fixtures)

OPENAPI = (pathlib.Path(__file__).resolve().parents[2] / "contracts" / "device-management" / "v1" / "openapi.yaml"
           ).read_text(encoding="utf-8")
SECRET = "hunter2-wo-value-81"
NOTE = "plain-note-value"


# ---- the table against the contract ---------------------------------------------------------------------------------

def _block(name: str) -> str:
    """The text of a schema of ``components.schemas`` (four-space indent), up to the next schema."""
    m = re.search(rf"^    {re.escape(name)}:\n(.*?)(?=^    [A-Za-z]\w*:\n|\Z)", OPENAPI, re.S | re.M)
    assert m, name
    return m.group(1)


def _enum(text: str) -> list[str]:
    return [x.strip() for x in text.split(",")]


def _members(block: str, indent: int) -> set[str]:
    return set(re.findall(rf"^ {{{indent}}}(\w+):", block, re.M))


def _preview_request() -> dict[str, set[str]]:
    """Each operation of ``PreviewRequest`` and the members of its request, the operation excluded."""
    out: dict[str, set[str]] = {}
    for item in re.split(r"^        - type: object\n", _block("PreviewRequest"), flags=re.M)[1:]:
        op = re.search(r"operation: \{ const: ([\w.]+) \}", item)
        ops = [op.group(1)] if op else _enum(re.search(r"operation: \{ type: string, enum: \[([^\]]+)\]", item).group(1))
        members = _members(item, 12) - {"operation"}
        for o in ops:
            out.setdefault(o, set()).update(members)
    return out


def test_every_operation_of_the_contracts_requests_is_in_the_table_with_exactly_its_arguments():
    want = _preview_request()
    assert set(want) == set(dm.PREVIEW_OPERATIONS)
    for op, members in want.items():
        # the contract's members, and for an op of the dispatch catalogue its own arguments as well
        assert set(dm_args.ARGUMENTS[op]) == members | set(OPS.get(op, {}).get("args", {}).get("properties", {})), op
        assert members <= {a for a, k in dm_args.ARGUMENTS[op].items() if k != dm_args.SETTINGS}, op
    assert set(dm_args.ARGUMENTS["console.run"]) == _members(_block("ConsoleRequest"), 8)
    reads = _members(_block("StartReadRequest"), 8) - {"operation"}
    for op in _enum(re.search(r"operation: \{ type: string, enum: \[([^\]]+)\] \}", _block("StartReadRequest")).group(1)):
        assert set(dm_args.ARGUMENTS[op]) == reads, op


def test_every_job_operation_of_the_contract_is_in_the_table_and_the_table_names_no_other():
    job_ops = set(_enum(re.search(r"^    JobOperation:\n.*?enum: \[([^\]]+)\]", OPENAPI, re.S | re.M).group(1)))
    assert job_ops <= set(dm_args.ARGUMENTS)
    assert set(dm_args.ARGUMENTS) == job_ops | set(dm.PREVIEW_OPERATIONS)


def test_every_catalogue_op_the_table_names_has_arguments_the_table_names():
    for op, entry in OPS.items():
        if op in dm_args.ARGUMENTS:
            assert set(entry["args"]["properties"]) <= set(dm_args.ARGUMENTS[op]), op


def test_the_contract_marks_the_console_line_as_never_shown_and_the_table_agrees():
    # the contract's own words: a console job shows its length, never its text; the audit names the length, never the text
    assert "its length (never its text)" in OPENAPI and "never its text" in _block("AuditEntry") + _block("ConsoleJobView")
    assert dm_args.ARGUMENTS["console.run"]["line"] == WRITE_ONLY


def test_every_member_the_contract_marks_secret_is_a_write_only_key_of_the_table():
    marked = re.findall(r"^\s+(\w+): \{[^\n]*x-secret: true", OPENAPI, re.M)
    assert sorted(marked) == ["pwd", "pwd", "user"]
    for member, schema, prefix in (("user", "BrokerProfileKeys", "mqtt"), ("pwd", "BrokerProfileKeys", "mqtt"),
                                   ("pwd", "WifiProfileStep", "wifi")):
        assert re.search(rf"^\s+{member}: \{{[^\n]*x-secret: true", _block(schema), re.M), (schema, member)
        assert dm_args.key_class(f"{prefix}.profile.3.{member}") == WRITE_ONLY
    # the non-secret members of the same schemas are not
    for key in ("type", "host", "port", "tls", "transport", "path", "site", "priority"):
        assert dm_args.key_class(f"mqtt.profile.0.{key}") is None
    assert dm_args.key_class("wifi.profile.0.ssid") is None


def test_the_contracts_config_keys_are_the_tables_and_none_of_them_is_write_only():
    keys = set(_enum(re.search(r"^    ConfigKey:\n.*?enum: \[([^\]]+)\]", OPENAPI, re.S | re.M).group(1)))
    assert keys == dm_args.CONFIG_KEYS
    assert all(dm_args.key_class(k) == PLAIN for k in keys)


# ---- the table's own rules ---------------------------------------------------------------------------------------------

def test_an_operation_or_argument_the_table_does_not_name_is_refused():
    assert dm_args.check("device.reboot", {})
    assert not dm_args.check("device.reboot", {"force": True})
    assert not dm_args.check("device.vanish", {})
    assert not dm_args.check(None, {}) and not dm_args.check("device.reboot", None)
    assert dm_args.check("console.run", {"line": "x"})
    assert not dm_args.check("console.run", {"line": "x", "echo": True})


def test_a_change_of_settings_names_catalogue_keys_once_each_and_never_a_secret():
    ok = [{"key": "tx", "value": 5}, {"key": "name", "value": "n"}]
    assert dm_args.check("config.apply", {"changes": ok})
    for bad in ([], ok + ok, [{"key": "tx"}], [{"key": "mqtt.profile.0.pwd", "value": SECRET}],
                [{"key": "ble.pin", "value": "1"}], [{"key": "tx", "value": 1, "x": 2}], "tx",
                [{"key": f"name", "value": 1}] * 2, [{"key": "tx", "value": 1}] * 17):
        assert not dm_args.check("config.apply", {"changes": bad}), bad
    assert not dm_args.check("config.apply", {"settings": {"tx_power": 14}})  # the catalogue's, not a request's
    assert not dm_args.check("config.apply", {"settings": {"wifi.profile.1.pwd": SECRET}})


def test_a_read_shows_plain_arguments_and_nothing_write_only():
    assert dm_args.public_args("console.run", {"line": SECRET}) == {}
    assert dm_args.public_args("device.move", {"fleet_id": "south"}) == {"fleet_id": "south"}
    # the keyed forms: a write-only key's value is left out, its key stays
    got = dm_args.public_args("config.apply", {"changes": [{"key": "tx", "value": 5},
                                                           {"key": "mqtt.profile.0.pwd", "value": SECRET}],
                                               "settings": {"tx_power": 14, "wifi.profile.2.pwd": SECRET}})
    assert got == {"changes": [{"key": "tx", "value": 5}, {"key": "mqtt.profile.0.pwd"}],
                   "settings": {"tx_power": 14}}
    assert SECRET not in json.dumps(got)


def test_a_read_shows_nothing_it_cannot_name():
    assert dm_args.public_args("device.vanish", {"a": 1}) == {}
    assert dm_args.public_args("device.move", {"fleet_id": "s", "extra": SECRET}) == {"fleet_id": "s"}
    assert dm_args.public_args("device.move", None) == {}


def test_a_command_with_a_write_only_argument_is_shown_without_it_and_marked_secret():
    c = {"op": "console.run", "args": {"line": SECRET}}
    assert dm_args.public_command(c) == {"op": "console.run", "args": {}} and dm_args.holds_secret(c)
    r = {"op": "device.reboot", "args": {}}
    assert dm_args.public_command(r) == r and not dm_args.holds_secret(r)
    other = {"op": "contact.put", "args": {"contact_ref": "a", "name": "b"}}
    assert dm_args.public_command(other) == other


# ---- a job that carries a write-only argument, read back through every path -------------------------------------------

@pytest.fixture
def carried(monkeypatch):
    """The reboot, made to take a write-only ``note`` and a plain ``tag`` (the one operation this core carries has no
    argument of its own): the table and the dispatch catalogue's entry both name them."""
    monkeypatch.setitem(dm_args.ARGUMENTS, "device.reboot", {"note": WRITE_ONLY, "tag": PLAIN})
    entry = dict(OPS["device.reboot"], args={"type": "object", "additionalProperties": False, "required": [],
                                              "properties": {"note": {"type": "string"}, "tag": {"type": "string"}}})
    monkeypatch.setitem(OPS, "device.reboot", entry)


def _everywhere(w, *answers) -> str:
    """Every byte a read could have shown: the answers and the audit's rows."""
    return json.dumps([answers, w.rows("SELECT * FROM devices_audit")], default=str)


def _made(w):
    status, p = w.preview(w.owner, w.d1, tag=NOTE, note=SECRET)
    assert status == 200, p
    status, a = w.apply(w.owner, p, key="k-wo")
    assert status == 202, a
    return p, a


def test_a_preview_never_returns_a_write_only_argument(w, carried, caplog):
    caplog.set_level(logging.DEBUG)
    status, p = w.preview(w.owner, w.d1, tag=NOTE, note=SECRET)
    assert status == 200 and SECRET not in json.dumps(p)
    assert SECRET not in caplog.text


def test_an_apply_never_returns_a_write_only_argument_and_its_replay_is_the_same_answer(w, carried, caplog):
    caplog.set_level(logging.DEBUG)
    p, a = _made(w)
    assert a["job"]["args"] == {"tag": NOTE} and SECRET not in json.dumps(a)
    status, again = w.apply(w.owner, p, key="k-wo")
    assert (status, again) == (200, a) and SECRET not in json.dumps(again)
    assert SECRET not in caplog.text


def test_a_job_read_listed_and_cancelled_never_returns_a_write_only_argument(w, carried, caplog):
    caplog.set_level(logging.DEBUG)
    _, a = _made(w)
    jid = a["job"]["id"]
    status, read = w.post(w.owner, "jobs/read", job_id=jid)
    status2, listed = w.post(w.owner, "jobs/list")
    status3, by_device = w.post(w.owner, "jobs/list", device_id=w.d1)
    status4, cancelled = w.post(w.owner, "jobs/cancel", job_id=jid)
    assert (status, status2, status3, status4) == (200, 200, 200, 200)
    for answer in (read, listed, by_device, cancelled):
        assert SECRET not in json.dumps(answer)
    assert read["args"] == {"tag": NOTE} and listed["jobs"][0]["args"] == {"tag": NOTE}
    assert cancelled["args"] == {"tag": NOTE} and cancelled["state"] == "cancelled"
    assert SECRET not in caplog.text
    # the audit holds ids and never a value
    assert SECRET not in _everywhere(w, read, listed, by_device, cancelled)


class _Enrolments:
    """An enrolment's job, of the fleet ``north``, that carries an argument the table does not name."""

    view = {"id": "job-1", "operation": "device.enrol", "created_at": 1,
            "args": {"role": "companion", "enrolee_id": "acc-1", "code": SECRET}}

    def job(self, c, actor, dm_id, now, fleet_scope=None):
        return self.view if dm_id == "job-1" and fleet_scope in (None, "north") else None

    def jobs(self, c, actor, now, device_id=None, fleet_scope=None):
        return [self.view] if fleet_scope in (None, "north") else []

    def cancel_job(self, c, actor, dm_id, now):
        return (200, self.view) if dm_id == "job-1" else (404, {"code": "not_found"})


def test_an_enrolments_job_is_shown_through_the_same_table(w):
    jobs = dm.DeviceJobs(peer_id="p", enrolments=_Enrolments(), clock=w.rig.clock)
    shown = {"role": "companion", "enrolee_id": "acc-1"}
    with transaction(w.c):
        assert jobs.job(w.c, "u", "job-1")[1]["args"] == shown
        assert [j["args"] for j in jobs.jobs(w.c, "u")[1]["jobs"]] == [shown]
        assert jobs.job(w.c, "u", "job-1", "north")[1]["args"] == shown  # an agent token's fleet: the same table
        assert [j["args"] for j in jobs.jobs(w.c, "u", None, "north")[1]["jobs"]] == [shown]
        assert jobs.jobs(w.c, "u", None, "south") == (200, {"jobs": []})
        assert jobs.cancel(w.c, "u", "job-1")[1]["args"] == shown
        assert jobs.cancel(w.c, "u", "job-2") == (404, {"code": "not_found"})


def test_the_stores_own_view_never_returns_a_write_only_argument_or_the_bytes_that_carry_it(w, carried):
    _made(w)
    views = dm.DeviceJobs("peer-a", clock=w.rig.clock).store(w.c).views()
    assert SECRET not in json.dumps(views, default=str)
    assert views[0]["command"] == {"op": "device.reboot", "args": {"tag": NOTE}}


def _stored_job(command: dict):
    attempt = {"seq": 1, "request_seq": 1, "job_number": 1, "bytes": json.dumps(command), "deliveries": 1,
               "nothing_ran": False, "dispositions": []}
    return store._Job(1, "u", "d", command, None, "dispatched", 0, 0, 0, None, False, False, False, False, None, None,
                      None, None, None, None, None, [attempt], [], [])


def test_the_stores_view_leaves_out_the_signed_bytes_of_a_command_with_a_write_only_argument():
    secret = {"op": "console.run", "args": {"line": SECRET}}
    v = store.view(_stored_job(secret))
    assert SECRET not in json.dumps(v) and v["command"] == {"op": "console.run", "args": {}}
    assert v["attempts"][0]["bytes"] is None and v["attempts"][0]["deliveries"] == 1
    plain = {"op": "device.reboot", "args": {}}
    assert store.view(_stored_job(plain))["attempts"][0]["bytes"] == json.dumps(plain)


def test_what_the_table_stopped_naming_is_not_shown_by_a_read(w, carried, monkeypatch):
    _, a = _made(w)
    monkeypatch.setitem(dm_args.ARGUMENTS, "device.reboot", {})  # the table forgets both
    status, read = w.post(w.owner, "jobs/read", job_id=a["job"]["id"])
    assert status == 200 and read["args"] == {}


def test_an_argument_the_table_does_not_name_refuses_the_preview_and_keeps_nothing(w, carried):
    status, body = w.preview(w.owner, w.d1, note=SECRET, bogus=NOTE)
    assert (status, body["code"]) == (422, "invalid_value") and SECRET not in json.dumps(body)
    assert w.previews() == []
    # an operation the core does not carry is refused for an unclassified argument as well, not as not-enabled
    status, body = w.preview(w.owner, w.d1, "device.move", fleet_id="south", bogus=SECRET)
    assert (status, body["code"]) == (422, "invalid_value") and w.previews() == []


def test_a_write_only_value_in_a_refused_request_is_not_in_the_answer_or_the_log(w, caplog):
    caplog.set_level(logging.DEBUG)
    status, body = w.preview(w.owner, w.d1, "device.reboot", note=SECRET)  # not a member of a reboot without the patch
    assert status == 422 and SECRET not in json.dumps(body) and SECRET not in caplog.text
    status, body = w.preview(w.owner, w.d1, "console.run", line=SECRET)
    assert SECRET not in json.dumps(body) and SECRET not in caplog.text


def test_the_apply_logs_the_job_with_its_plain_arguments_only(w, carried, caplog):
    caplog.set_level(logging.DEBUG)
    _made(w)
    lines = [r.getMessage() for r in caplog.records if r.name == "mecon_core.jobs.dm"]
    assert len(lines) == 1 and NOTE in lines[0] and SECRET not in lines[0]
