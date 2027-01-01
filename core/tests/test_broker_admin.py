"""The broker administration port (Issue #19) against a fake dynamic-security transport: the command and response
encoding, the role scope derived from contracts/broker/v1, the second-writer guard, and the password that appears in
the createClient command only (never in a log, a refusal or a read-back). Made-up ids and passwords only."""
import json
import logging
from pathlib import Path

import pytest

from mecon_core import config as C
from mecon_core.devices import broker_admin as BA

ID_A = "00112233445566778899aabbccddeeff"
ID_B = "ffeeddccbbaa99887766554433221100"
LOGIN = "mecon-0a1b2c3d"
PASSWORD = "made-up-device-password-9e51"
NODE_KEY = "0a1b2c3d" + "ab" * 28
CONTRACT = Path(__file__).resolve().parents[2] / "contracts" / "broker" / "v1" / "profile.json"


class FakeDynsec:
    """A transport that plays the plugin: it keeps clients and roles, answers each command in order, and records the
    payloads it was given. ``leak`` makes a getClient answer carry password fields, as a hostile broker might."""

    def __init__(self, leak: bool = False, fail_on: str | None = None,
                 fail_once: str | tuple[str, str] | None = None) -> None:
        self.clients: dict[str, dict] = {}
        self.roles: dict[str, dict] = {}
        self.payloads: list[bytes] = []
        self.leak, self.fail_on = leak, fail_on
        # one error, then normal service: a command name (answered "forced failure") or (command, error text)
        self.fail_once = (fail_once, "forced failure") if isinstance(fail_once, str) else fail_once

    def request(self, payload: bytes, correlation: str) -> bytes:
        self.payloads.append(payload)
        out = []
        for c in json.loads(payload)["commands"]:
            r = {"command": c["command"], "correlationData": c["correlationData"]}
            err = self.handle(c, r)
            if err:
                r["error"] = err
            out.append(r)
        return json.dumps({"responses": out}).encode()

    def handle(self, c: dict, r: dict) -> str | None:
        n = c["command"]
        if n == self.fail_on:
            return "forced failure"
        if self.fail_once is not None and n == self.fail_once[0]:
            text, self.fail_once = self.fail_once[1], None
            return text
        if n == "getClient":
            cl = self.clients.get(c["username"])
            if cl is None:
                return "Client not found"
            r["data"] = {"client": {k: v for k, v in cl.items() if k != "password" or self.leak}}
            if self.leak:
                r["data"]["client"]["passwordHash"] = "made-up-hash"
        elif n == "getRole":
            ro = self.roles.get(c["rolename"])
            if ro is None:
                return "Role not found"
            r["data"] = {"role": ro}
        elif n == "createRole":
            if c["rolename"] in self.roles:
                return "Role already exists"
            self.roles[c["rolename"]] = {"rolename": c["rolename"], "acls": []}
        elif n == "addRoleACL":
            ro = self.roles.get(c["rolename"])
            if ro is None:
                return "Role not found"
            ro["acls"].append({k: c[k] for k in ("acltype", "topic", "priority", "allow")})
        elif n == "createClient":
            if c["username"] in self.clients:
                return "Client already exists"
            self.clients[c["username"]] = {"username": c["username"], "clientid": c["clientid"],
                                           "roles": c["roles"], "groups": [], "password": c["password"]}
        elif n == "deleteClient":
            if self.clients.pop(c["username"], None) is None:
                return "Client not found"
        elif n == "deleteRole":
            if self.roles.pop(c["rolename"], None) is None:
                return "Role not found"
        return None

    def commands(self) -> list[dict]:
        return [c for p in self.payloads for c in json.loads(p)["commands"]]


def admin(writer=True, **kw):
    t = FakeDynsec(**kw)
    return BA.DynsecAdmin(t, writer=writer), t


def expected_acls(i):
    r = f"mecon/{i}"
    return sorted([("publishClientSend", f"{r}/resp"), ("publishClientSend", f"{r}/status"),
                   ("publishClientSend", f"{r}/probe"), ("publishClientSend", f"{r}/ev/+"),
                   ("subscribeLiteral", f"{r}/req"), ("publishClientReceive", f"{r}/req"),
                   ("subscribeLiteral", f"{r}/probe"), ("publishClientReceive", f"{r}/probe")])


# -- scope ------------------------------------------------------------------------------------------------------

def test_the_device_templates_are_the_contracts():
    role = json.loads(CONTRACT.read_text("utf-8"))["roles"]["device"]
    assert list(BA.DEVICE_PUBLISH) == role["publish"]
    assert list(BA.DEVICE_SUBSCRIBE) == role["subscribe"]
    assert role["nothing_else"] is True


def test_the_role_holds_exactly_the_devices_own_topics():
    acls = BA.device_acls(ID_A)
    assert sorted((a["acltype"], a["topic"]) for a in acls) == expected_acls(ID_A)
    assert all(a["allow"] is True and a["priority"] == 0 for a in acls)
    assert all(ID_B not in a["topic"] and "#" not in a["topic"] and a["topic"].startswith(f"mecon/{ID_A}/")
               for a in acls)
    assert BA.role_name(ID_A) == "mecon-device-" + ID_A


@pytest.mark.parametrize("bad", ["", "xyz", ID_A.upper(), ID_A + "0", "+", "#", ID_A[:-1] + "/"])
def test_a_device_id_that_is_not_32_hex_is_refused_before_anything_is_sent(bad):
    a, t = admin()
    with pytest.raises(BA.BrokerAdminError) as e:
        a.create_device(bad, LOGIN, PASSWORD)
    assert e.value.code == "bad_device_id" and t.payloads == []


@pytest.mark.parametrize("bad", ["", "a b", "a/b", "x" * 65, "a+b", "$SYS"])
def test_a_login_that_is_not_a_plain_name_is_refused(bad):
    a, t = admin()
    with pytest.raises(BA.BrokerAdminError) as e:
        a.create_device(ID_A, bad, PASSWORD)
    assert e.value.code == "bad_login" and t.payloads == []


# -- encoding ---------------------------------------------------------------------------------------------------

def test_create_sends_the_role_its_acls_then_the_client_with_client_id_equal_to_login():
    a, t = admin()
    a.create_device(ID_A, LOGIN, PASSWORD)
    docs = [json.loads(p) for p in t.payloads]
    assert all(set(d) == {"commands"} for d in docs)
    names = [[c["command"] for c in d["commands"]] for d in docs]
    assert names[0] == ["getClient", "getRole"]
    assert names[1] == ["createRole"] + ["addRoleACL"] * 8 + ["createClient"]
    cmds = docs[1]["commands"]
    assert len({c["correlationData"] for c in cmds}) == 1 and cmds[0]["correlationData"]
    assert cmds[0]["rolename"] == "mecon-device-" + ID_A
    assert sorted((c["acltype"], c["topic"]) for c in cmds[1:-1]) == expected_acls(ID_A)
    assert all(c["rolename"] == "mecon-device-" + ID_A and c["allow"] is True for c in cmds[1:-1])
    last = cmds[-1]
    assert (last["username"], last["clientid"], last["password"]) == (LOGIN, LOGIN, PASSWORD)
    assert last["roles"] == [{"rolename": "mecon-device-" + ID_A, "priority": 0}]
    assert t.clients[LOGIN]["clientid"] == LOGIN


def test_the_topics_are_the_plugins_control_topics():
    assert BA.COMMAND_TOPIC == "$CONTROL/dynamic-security/v1"
    assert BA.RESPONSE_TOPIC == "$CONTROL/dynamic-security/v1/response"


def test_a_second_create_is_refused_and_changes_nothing():
    a, t = admin()
    a.create_device(ID_A, LOGIN, PASSWORD)
    before = json.dumps([t.clients, t.roles], sort_keys=True)
    with pytest.raises(BA.BrokerAdminError) as e:
        a.create_device(ID_A, LOGIN, "another-made-up-password")
    assert e.value.code == "already_exists"
    assert json.dumps([t.clients, t.roles], sort_keys=True) == before


def test_a_failure_part_way_deletes_what_the_call_made():
    a, t = admin(fail_on="createClient")
    with pytest.raises(BA.BrokerAdminError) as e:
        a.create_device(ID_A, LOGIN, PASSWORD)
    assert e.value.code == "create_failed" and "createClient" in str(e.value)
    assert t.clients == {} and t.roles == {}


def test_delete_removes_the_client_and_the_role_and_a_second_delete_names_not_found():
    a, t = admin()
    a.create_device(ID_A, LOGIN, PASSWORD)
    a.delete_device(ID_A, LOGIN)
    assert t.clients == {} and t.roles == {}
    with pytest.raises(BA.BrokerAdminError) as e:
        a.delete_device(ID_A, LOGIN)
    assert e.value.code == "not_found"


def test_delete_leaves_another_device_alone():
    a, t = admin()
    a.create_device(ID_A, LOGIN, PASSWORD)
    a.create_device(ID_B, "mecon-ffeeddcc", "second-made-up-password")
    a.delete_device(ID_A, LOGIN)
    assert list(t.clients) == ["mecon-ffeeddcc"] and list(t.roles) == ["mecon-device-" + ID_B]


def test_read_back_returns_the_client_and_its_role():
    a, _ = admin()
    a.create_device(ID_A, LOGIN, PASSWORD)
    got = a.get_device(ID_A, LOGIN)
    assert got["login"] == LOGIN and got["client_id"] == LOGIN and got["roles"] == ["mecon-device-" + ID_A]
    assert got["role"]["rolename"] == "mecon-device-" + ID_A
    assert [(x["acltype"], x["topic"]) for x in got["role"]["acls"]] == expected_acls(ID_A)
    assert all(set(x) == {"acltype", "topic", "allow"} for x in got["role"]["acls"])
    assert a.get_device(ID_B, "mecon-ffeeddcc") is None


@pytest.mark.parametrize("raw", [b"not json", b"{}", b'{"responses": {}}', b'{"responses": []}',
                                 b'{"responses": [1, 2]}'])
def test_an_answer_that_is_not_one_response_per_command_is_refused(raw):
    class Odd:
        def request(self, payload, correlation):
            return raw
    with pytest.raises(BA.BrokerAdminError) as e:
        BA.DynsecAdmin(Odd(), writer=True).get_device(ID_A, LOGIN)
    assert e.value.code == "bad_response"


def test_a_response_for_another_command_or_correlation_is_refused():
    """The responses are otherwise well formed and carry no error, so the mismatch is the only reason to refuse:
    accepted, they would read as a present client with no roles."""
    class Odd:
        def __init__(self, **over):
            self.over = over

        def request(self, payload, correlation):
            cs = json.loads(payload)["commands"]
            return json.dumps({"responses": [{"command": c["command"], "correlationData": correlation,
                                              "data": {"client": {"username": LOGIN}, "role": {"rolename": "r"}},
                                              **self.over} for c in cs]}).encode()
    for over in ({"command": "deleteClient"}, {"correlationData": "other"}):
        with pytest.raises(BA.BrokerAdminError) as e:
            BA.DynsecAdmin(Odd(**over), writer=True).get_device(ID_A, LOGIN)
        assert e.value.code == "bad_response" and "does not match its command" in str(e.value), str(e.value)
    assert BA.DynsecAdmin(Odd(), writer=True).get_device(ID_A, LOGIN)["login"] == LOGIN


# -- the second-writer guard -------------------------------------------------------------------------------------

def test_a_core_that_does_not_hold_the_writer_setting_writes_nothing():
    a, t = admin(writer=False)
    with pytest.raises(BA.AdminWriterRefused) as e:
        a.create_device(ID_A, LOGIN, PASSWORD)
    assert e.value.code == "not_admin_writer" and isinstance(e.value, BA.BrokerAdminError)
    with pytest.raises(BA.AdminWriterRefused):
        a.delete_device(ID_A, LOGIN)
    assert t.payloads == []


def test_a_core_without_the_writer_setting_may_still_read():
    w, t = admin()
    w.create_device(ID_A, LOGIN, PASSWORD)
    r = BA.DynsecAdmin(t, writer=False)
    assert r.get_device(ID_A, LOGIN)["login"] == LOGIN


# -- the password ------------------------------------------------------------------------------------------------

def test_the_password_is_only_in_the_create_client_command(caplog):
    caplog.set_level(logging.DEBUG)
    a, t = admin()
    a.create_device(ID_A, LOGIN, PASSWORD)
    a.get_device(ID_A, LOGIN)
    a.delete_device(ID_A, LOGIN)
    assert sum(PASSWORD.encode() in p for p in t.payloads) == 1
    assert [c["command"] for c in t.commands() if PASSWORD in json.dumps(c)] == ["createClient"]
    assert PASSWORD not in caplog.text
    assert "<redacted>" in caplog.text  # the command was logged, redacted


def test_the_password_is_not_in_a_refusal(caplog):
    caplog.set_level(logging.DEBUG)
    a, _ = admin(fail_on="createClient")
    with pytest.raises(BA.BrokerAdminError) as e:
        a.create_device(ID_A, LOGIN, PASSWORD)
    assert PASSWORD not in str(e.value) and PASSWORD not in repr(e.value) and PASSWORD not in caplog.text
    w, _ = admin(writer=False)
    with pytest.raises(BA.AdminWriterRefused) as e2:
        w.create_device(ID_A, LOGIN, PASSWORD)
    assert PASSWORD not in str(e2.value)


@pytest.mark.parametrize("leak", [False, True])
def test_the_read_back_never_returns_a_password_even_if_the_broker_sends_one(leak):
    a, t = admin(leak=leak)
    a.create_device(ID_A, LOGIN, PASSWORD)
    got = a.get_device(ID_A, LOGIN)
    text = json.dumps(got)
    assert PASSWORD not in text and "password" not in text.lower() and "hash" not in text.lower()
    assert set(got) == {"login", "client_id", "roles", "role"}
    if leak:  # the fake really did send it, so the allowlist is what removed it
        raw = json.loads(t.request(json.dumps({"commands": [{"command": "getClient", "username": LOGIN,
                                                             "correlationData": "x"}]}).encode(), "x"))
        assert PASSWORD in json.dumps(raw)


def test_redact_replaces_only_the_password():
    c = {"command": "createClient", "username": LOGIN, "password": PASSWORD, "clientid": LOGIN}
    assert BA.redact(c) == {"command": "createClient", "username": LOGIN, "password": "<redacted>", "clientid": LOGIN}
    assert c["password"] == PASSWORD  # the original is untouched


def test_a_generated_password_is_long_and_not_repeated():
    ps = {BA.generate_password() for _ in range(20)}
    assert len(ps) == 20 and all(len(p) >= 40 for p in ps)


def test_an_empty_password_is_refused_before_anything_is_sent():
    a, t = admin()
    with pytest.raises(BA.BrokerAdminError) as e:
        a.create_device(ID_A, LOGIN, "")
    assert e.value.code == "bad_password" and t.payloads == []


# -- the lifecycle hook ------------------------------------------------------------------------------------------

def test_the_login_is_mecon_and_the_first_eight_hex_digits_of_the_node_key():
    assert BA.DeviceEnrolment.login_of(NODE_KEY) == "mecon-0a1b2c3d"


def test_an_enrolment_creates_the_device_client_with_the_suppliers_password():
    a, t = admin()
    seen = []

    def supply(uid, key):
        seen.append((uid, key))
        return PASSWORD
    assert BA.DeviceEnrolment(a, supply).enrolled(ID_A, NODE_KEY) is True
    assert seen == [(ID_A, NODE_KEY)] and t.clients[LOGIN]["password"] == PASSWORD


def test_a_refused_broker_write_is_logged_by_name_and_does_not_raise(caplog):
    caplog.set_level(logging.INFO)
    a, t = admin(writer=False)
    assert BA.DeviceEnrolment(a, lambda *_: PASSWORD).enrolled(ID_A, NODE_KEY) is False
    assert "not_admin_writer" in caplog.text and PASSWORD not in caplog.text
    assert {c["command"] for c in t.commands()} <= {"getClient", "getRole"}  # the read-back only: no write was sent
    assert BA.DeviceEnrolment(a, lambda *_: PASSWORD).removed(ID_A, NODE_KEY) is False


def test_a_second_enrolled_for_the_same_device_is_true_and_creates_nothing():
    a, t = admin()
    h = BA.DeviceEnrolment(a, lambda *_: PASSWORD)
    assert h.enrolled(ID_A, NODE_KEY) is True
    before = [c["command"] for c in t.commands()]
    assert h.enrolled(ID_A, NODE_KEY) is True
    assert [c["command"] for c in t.commands()][len(before):] == ["getClient", "getRole"]
    assert len(t.clients) == 1


def test_only_the_missing_client_answer_reads_as_no_client():
    """get_device is None only for the broker's "Client not found"; any other error is a broker fault and raises,
    so a caller never deletes or recreates a login on the strength of a fault."""
    a, t = admin()
    assert a.get_device(ID_A, LOGIN) is None
    t.fail_on = "getClient"
    with pytest.raises(BA.BrokerAdminError) as e:
        a.get_device(ID_A, LOGIN)
    assert e.value.code == "bad_response" and "forced failure" in str(e.value)


def test_a_broker_fault_on_the_read_makes_the_repair_raise_with_no_delete():
    """A getClient error other than "not found" (the admin role lacks the command, an internal error, a transient
    fault) stops ensure() before any write: the live client and its password stay untouched."""
    a, t = admin()
    h = BA.DeviceEnrolment(a, lambda *_: PASSWORD)
    assert h.ensure(ID_A, NODE_KEY) == "created"
    for hook, value in (("fail_once", ("getClient", "forced failure")), ("fail_on", "getClient")):
        before = len(t.commands())
        setattr(t, hook, value)
        with pytest.raises(BA.BrokerAdminError) as e:
            h.ensure(ID_A, NODE_KEY)
        assert e.value.code == "bad_response"
        sent = [c["command"] for c in t.commands()][before:]
        assert sent == ["getClient", "getRole"], sent
        assert t.clients[LOGIN]["password"] == PASSWORD
        t.fail_on = None


def test_a_client_created_between_the_read_and_the_probe_is_present_and_never_deleted():
    """The first read finds no client, the create's probe does (a concurrent create): the repair must read back
    before deleting the "orphan" role, or it would delete the live client and lock the device out."""
    a, t = admin()
    h = BA.DeviceEnrolment(a, lambda *_: PASSWORD)
    assert h.ensure(ID_A, NODE_KEY) == "created"
    before = len(t.commands())
    t.fail_once = ("getClient", BA.CLIENT_NOT_FOUND)
    assert h.ensure(ID_A, NODE_KEY) == "present"
    sent = [c["command"] for c in t.commands()][before:]
    assert "deleteClient" not in sent and "deleteRole" not in sent and "createClient" not in sent
    assert t.clients[LOGIN]["password"] == PASSWORD


def test_a_login_taken_for_another_role_between_the_read_and_the_probe_is_a_collision():
    """The first read finds no client, the probe finds one holding another device's role: the read-back names the
    collision and nothing is deleted or created (the other device keeps its login)."""
    a, t = admin()
    h = BA.DeviceEnrolment(a, lambda *_: PASSWORD)
    t.clients[LOGIN] = {"username": LOGIN, "clientid": LOGIN, "roles": [{"rolename": BA.role_name(ID_B), "priority": 0}],
                        "groups": [], "password": "theirs"}
    t.fail_once = ("getClient", BA.CLIENT_NOT_FOUND)
    with pytest.raises(BA.BrokerAdminError) as e:
        h.ensure(ID_A, NODE_KEY)
    assert e.value.code == "client_id_collision" and BA.role_name(ID_B) in str(e.value)
    sent = [c["command"] for c in t.commands()]
    assert "deleteClient" not in sent and "deleteRole" not in sent and "createClient" not in sent
    assert t.clients[LOGIN]["password"] == "theirs"


def test_removal_deletes_the_client_and_role():
    a, t = admin()
    h = BA.DeviceEnrolment(a, lambda *_: PASSWORD)
    h.enrolled(ID_A, NODE_KEY)
    assert h.removed(ID_A, NODE_KEY) is True and t.clients == {} and t.roles == {}


# -- the setting -------------------------------------------------------------------------------------------------

def parse(text, tmp_path):
    p = tmp_path / "c.toml"
    p.write_text('config_version = 1\n[storage]\ndata_dir = "/d"\n' + text)
    return C.load(str(p))


def test_the_port_is_off_by_default_and_the_writer_setting_too(tmp_path):
    assert parse("", tmp_path).broker_admin is None
    cfg = parse('[broker_admin]\nurl = "mqtts://b.example.org:8883"\nlogin = "core-admin"\n'
                'credential_file = "/run/x"\n', tmp_path)
    assert cfg.broker_admin.writer is False and cfg.broker_admin.login == "core-admin"
    on = parse('[broker_admin]\nurl = "mqtts://b.example.org:8883"\nlogin = "core-admin"\n'
               'credential_file = "/run/x"\nwriter = true\n', tmp_path)
    assert on.broker_admin.writer is True


def test_the_broker_admin_table_is_checked(tmp_path):
    with pytest.raises(C.ConfigError):
        parse('[broker_admin]\nurl = "http://b.example.org"\nlogin = "a"\ncredential_file = "/x"\n', tmp_path)
    with pytest.raises(C.ConfigError):
        parse('[broker_admin]\nurl = "mqtts://b.example.org"\nlogin = "a b"\ncredential_file = "/x"\n', tmp_path)
    with pytest.raises(C.ConfigError):
        parse('[broker_admin]\nurl = "mqtts://b.example.org"\nlogin = "a"\n', tmp_path)


# -- the wiring --------------------------------------------------------------------------------------------------

def test_the_enrolment_names_the_broker_target_only_for_a_completed_enrolment_with_a_hook():
    import sqlite3
    from types import SimpleNamespace

    from mecon_core.devices import api as devices_api

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE devices_identities (device_id TEXT, device_uid TEXT, node_key TEXT)")
    conn.execute("INSERT INTO devices_identities VALUES ('dev_1', ?, ?)", (ID_A, NODE_KEY))
    en = devices_api.Enrolments("peer-test", {})
    done = {"state": "completed", "device_id": "dev_1"}
    assert en.broker_target(conn, 200, done) is None  # no hook: the core administers no broker
    en.broker_enrolment = SimpleNamespace()
    assert en.broker_target(conn, 200, done) == ("dev_1", ID_A, NODE_KEY)
    assert en.broker_target(conn, 200, {**done, "state": "bound"}) is None
    assert en.broker_target(conn, 409, done) is None
    assert en.broker_target(conn, 200, {**done, "device_id": None}) is None
    assert en.broker_target(conn, 200, {**done, "device_id": "dev_2"}) is None


def test_the_built_port_writes_only_when_the_config_says_so(tmp_path):
    from types import SimpleNamespace

    from mecon_core import app

    url = C.BrokerUrl("b.example.org:8883", "b.example.org", 8883, True, False)
    t = FakeDynsec()
    off = SimpleNamespace(cfg=SimpleNamespace(broker_admin=None))
    assert app.build_broker_admin(off, t) is None
    for writer in (False, True):
        cfg = C.BrokerAdminConfig(url=url, login="core-admin", credential_file="/run/x", writer=writer)
        port = app.build_broker_admin(SimpleNamespace(cfg=SimpleNamespace(broker_admin=cfg)), t)
        assert port.writer is writer and port.transport is t


def test_an_answered_command_stands_when_the_paho_thread_ends_during_the_stop(tmp_path, monkeypatch):
    """paho's loop_stop raises AttributeError when its thread ends between its check and its join. The broker has done
    the command by then, so the answer is returned, not an error."""
    import types

    import paho.mqtt.client as mqtt

    answer = json.dumps({"responses": [{"command": "getClient", "correlationData": "c1"}]}).encode()

    class Client:
        def __init__(self, *_a, **_k):
            pass

        def username_pw_set(self, *_a):
            pass

        def connect(self, *_a):
            pass

        def loop_start(self):
            self.on_connect(self, None, None, types.SimpleNamespace(is_failure=False), None)

        def subscribe(self, *_a):
            self.on_subscribe()

        def publish(self, *_a):
            self.on_message(self, None, types.SimpleNamespace(payload=answer))

        def disconnect(self):
            pass

        def loop_stop(self):
            raise AttributeError("'NoneType' object has no attribute 'join'")

    monkeypatch.setattr(mqtt, "Client", Client)
    secret = tmp_path / "admin.pw"
    secret.write_text(PASSWORD)
    secret.chmod(0o600)
    url = types.SimpleNamespace(host="127.0.0.1", port=1, websocket=False, tls=False, path="")
    assert BA.PahoTransport(url, "admin", str(secret), timeout_s=1).request(b"{}", "c1") == answer
