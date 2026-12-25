"""Device enrolment turned on by the config: the ``[enrolment]`` table, the routes it gates, ``mecon-core enrolment
status``, and a made-up device enrolled end to end through a running core app built from the config.

The Deployment is made by the real ``deployment create`` command; every key is generated in the test's temporary
directory and nothing here is valid anywhere.
"""
from __future__ import annotations

import json

import pytest
from starlette.testclient import TestClient

from devices_helpers import account, fleet, tx
from federation_helpers import World
from helpers import write_toml
from identity_helpers import key_file, token_file
from mecon_core import cli
from mecon_core.app import create_app
from mecon_core.config import ConfigError, load, parse
from mecon_core.db import connect, transaction
from mecon_core.identity import store as istore
from mecon_core.service import Core
from test_devices_enrolment import FW_UID, MADE_UP, Key

DM = "/device-management/enrolments"
ENROLMENT = ('[enrolment]\npeer_id = "peer-test"\ndeployment_name = "Test deployment"\n'
             'broker_host = "broker.example.invalid"\nbroker_port = 8883\nbroker_fingerprint = "made-up"\n')


@pytest.fixture
def world(tmp_path, monkeypatch, capsys) -> World:
    w = World(tmp_path, monkeypatch, capsys)
    assert w.status == 0, w.err
    return w


def config(world: World, *, enrolment: bool = True, extra: str = "") -> str:
    path, token = token_file(world.tmp)
    ident = (f'[identity]\norigins = ["https://reader.example.org"]\n'
             f'public_base_url = "https://reader.example.org/api/reader/v1"\ntoken_file = "{path}"\n'
             f'hmac_key_file = "{key_file(world.tmp)}"\n')
    dep = (f'[signer]\nmanager_key_file = "{world.manager_file}"\ndeployment_id = "{world.deployment_id[4:]}"\n'
           f'authority_revision = 1\n[deployment]\nroot_key_file = "{world.root_file}"\n'
           f'deployment_id = "{world.deployment_id}"\n')
    world.token = token
    return write_toml(world.tmp / "enrol.toml", str(world.data),
                      extra=ident + dep + (ENROLMENT if enrolment else "") + extra)


class Rigged:
    """A running core app from a config file, a fleet with an owner, and a session for the owner."""

    def __init__(self, world: World, **kw) -> None:
        self.cfg = load(config(world, **kw))
        self.dep = self.cfg.deployment.deployment_id[4:]
        self.core = Core(self.cfg).open()
        self.app = create_app(self.core, close_on_shutdown=False)
        self.conn = connect(self.core.path("core"))
        with transaction(self.conn):
            self.owner = account(self.conn, "owner")
        self.fleet = fleet(self.conn, self.owner)
        self.headers = {"Authorization": f"Bearer {world.token}"}

    def caller(self) -> dict:
        import time
        s = tx(self.conn, istore.create_session, self.owner, int(time.time()))
        return {"user_id": self.owner, "session_ref": s.session_ref}

    def post(self, client: TestClient, op: str, **body):
        return client.post(f"{DM}/{op}", json={"caller": self.caller(), **body}, headers=self.headers)

    def close(self) -> None:
        self.conn.close()
        self.core.close()


@pytest.fixture
def on(world):
    r = Rigged(world)
    with TestClient(r.app) as client:
        yield r, client
    r.close()


def bind_request(out: dict, key: Key, uid: str) -> dict:
    return {"fleet_id": out["fleet_id"], "binding_nonce": out["binding_nonce"], "connection": {"transport": "usb"},
            "device": {"device_uid": uid, "node_key": key.public,
                       "device_id_sig_nonce": key.bind(uid, out["binding_nonce"]), "hardware": "Test board",
                       "role": "companion", "deployment_state": "none", "firmware_version": "0.4.0",
                       "capabilities": ["health.read", "mqtt.profile.anchor"]}}


def read_back(key: Key, uid: str, deployment_id: str) -> dict:
    result = {"state": "provisioned", "device_id": uid, "node_key": key.public, "deployment_id": deployment_id,
              "provision_revision": 1}
    return {"outcome": "provisioned",
            "read_back": key.result({"v": 1, "id": "r-1", "status": "ok", "result": result,
                                     "op": "deployment.provision", "usig_boot": 3, "usig_seq": 9})}


# ---- the gate ------------------------------------------------------------------------------------------------------

def test_with_no_enrolment_table_every_enrolment_route_answers_404(world):
    r = Rigged(world, enrolment=False)
    try:
        assert r.cfg.enrolment is None
        with TestClient(r.app) as client:
            for op in ("create", "read", "bind", "confirm", "cancel"):
                assert r.post(client, op, enrolment_id="enr-1").status_code == 404, op
            assert client.get("/healthz").status_code == 200  # the app is up; only enrolment is off
    finally:
        r.close()


def test_with_the_enrolment_table_the_routes_are_served(on):
    r, client = on
    assert r.cfg.enrolment is not None
    out = r.post(client, "create", fleet_id=r.fleet, idempotency_key="k1", request={"role": "companion"})
    assert out.status_code == 201, out.text
    assert r.post(client, "read", enrolment_id=out.json()["enrolment_id"]).status_code == 200


def test_the_service_token_is_still_required_when_enrolment_is_on(on):
    r, client = on
    bad = client.post(f"{DM}/create", json={"caller": r.caller(), "fleet_id": r.fleet, "idempotency_key": "k",
                                            "request": {"role": "companion"}})
    assert bad.status_code in (401, 403)
    assert r.conn.execute("SELECT count(*) FROM devices_enrolments").fetchone()[0] == 0


# ---- a made-up device, end to end -------------------------------------------------------------------------------

def test_a_made_up_device_opens_binds_and_confirms_against_the_running_core(on):
    r, client = on
    opened = r.post(client, "create", fleet_id=r.fleet, idempotency_key="k1", request={"role": "companion"})
    assert opened.status_code == 201, opened.text
    out = opened.json()
    bound = r.post(client, "bind", enrolment_id=out["enrolment_id"], request=bind_request(out, MADE_UP, FW_UID))
    assert bound.status_code == 200, bound.text
    prov = bound.json()["provisioning"]
    # the record the device is given is the config's and the held authority set's
    assert prov["deployment"]["deployment_name"] == "Test deployment"
    assert prov["deployment"]["deployment_id"] == r.cfg.deployment.deployment_id[4:]
    assert [s["kind"] for s in prov["before"]] == ["broker_profile", "ca_anchor"]
    assert prov["before"][0]["keys"] == {"host": "broker.example.invalid", "port": 8883, "tls": True}
    assert prov["before"][1]["fingerprint"] == "made-up"
    done = r.post(client, "confirm", enrolment_id=out["enrolment_id"], request=read_back(MADE_UP, FW_UID, r.dep))
    assert done.status_code == 200 and done.json()["state"] == "completed", done.text
    device = done.json()["device_id"]
    rows = r.conn.execute("SELECT device_uid, node_key, binding_nonce, binding_sig FROM devices_identities "
                          "WHERE device_id = ?", (device,)).fetchall()
    assert len(rows) == 1 and rows[0][:3] == (FW_UID, MADE_UP.public, out["binding_nonce"]) and rows[0][3]
    assert r.conn.execute("SELECT count(*) FROM devices_identities").fetchone()[0] == 1


def test_a_second_confirm_is_refused_and_stores_nothing_more(on):
    r, client = on
    out = r.post(client, "create", fleet_id=r.fleet, idempotency_key="k1", request={"role": "companion"}).json()
    assert r.post(client, "bind", enrolment_id=out["enrolment_id"],
                  request=bind_request(out, MADE_UP, FW_UID)).status_code == 200
    first = r.post(client, "confirm", enrolment_id=out["enrolment_id"], request=read_back(MADE_UP, FW_UID, r.dep))
    assert first.status_code == 200
    before = r.conn.execute("SELECT device_id, device_uid, node_key, binding_nonce, binding_sig, enrolled_at "
                            "FROM devices_identities").fetchall()
    # the same read-back again, and a read-back from another key: both refused, the stored proof unchanged
    again = r.post(client, "confirm", enrolment_id=out["enrolment_id"], request=read_back(MADE_UP, FW_UID, r.dep))
    other = r.post(client, "confirm", enrolment_id=out["enrolment_id"], request=read_back(Key("33" * 32), FW_UID, r.dep))
    for refused in (again, other):
        assert refused.status_code == 409 and refused.json()["code"] == "enrolment_state", refused.text
    assert r.conn.execute("SELECT device_id, device_uid, node_key, binding_nonce, binding_sig, enrolled_at "
                          "FROM devices_identities").fetchall() == before
    assert r.conn.execute("SELECT count(*) FROM devices_devices").fetchone()[0] == 1


# ---- the config ------------------------------------------------------------------------------------------------------

BASE = {"config_version": 1, "storage": {"data_dir": "/data"},
        "identity": {"origins": ["https://r.example.org"], "public_base_url": "https://r.example.org/api",
                     "token_file": "/t", "hmac_key_file": "/k"},
        "signer": {"manager_key_file": "/m", "deployment_id": "ab" * 16, "authority_revision": 1},
        "deployment": {"root_key_file": "/r", "deployment_id": "dep_" + "ab" * 16},
        "enrolment": {"peer_id": "p-1", "deployment_name": "N", "broker_host": "b.example.invalid",
                      "broker_port": 8883, "broker_fingerprint": "f"}}


def variant(**changes) -> dict:
    data = json.loads(json.dumps(BASE))
    for k, v in changes.items():
        if v is None:
            data.pop(k, None)
        else:
            data[k] = v if k != "enrolment" else {**data["enrolment"], **v}
    return data


def test_the_table_parses_to_the_provisioning_broker_part():
    cfg = parse(variant())
    assert cfg.enrolment.peer_id == "p-1" and cfg.enrolment.deployment_name == "N"
    assert cfg.enrolment.broker == {"profile": 1, "role": "primary", "fingerprint": "f",
                                    "keys": {"host": "b.example.invalid", "port": 8883, "tls": True}}
    assert parse({k: v for k, v in BASE.items() if k != "enrolment"}).enrolment is None


@pytest.mark.parametrize("change, reason", [
    ({"deployment": None, "signer": None}, r"needs \[deployment\]"),
    ({"identity": None, "endpoints": None}, r"needs \[identity\]"),
    ({"enrolment": {"broker_ca": "AAAA"}}, "exactly one of"),
    ({"enrolment": {"broker_fingerprint": ""}}, "is empty"),
    ({"enrolment": {"peer_id": "has space"}}, "peer_id"),
    ({"enrolment": {"deployment_name": ""}}, "deployment_name"),
    ({"enrolment": {"broker_port": 0}}, "broker_port"),
    ({"enrolment": {"broker_tls": False}}, "broker_tls = false is refused"),
    ({"enrolment": {"broker_host": "b.example.invalid/mqtt"}}, "broker_host is not a host name"),
    ({"enrolment": {"broker_host": "has space"}}, "broker_host is not a host name"),
    ({"enrolment": {"broker_host": ""}}, "broker_host is empty"),
    ({"enrolment": {"broker_host": "-b.example.invalid"}}, "broker_host is not a host name"),
    ({"enrolment": {"broker_host": "b..example"}}, "broker_host is not a host name"),
    ({"enrolment": {"broker_host": "b" * 60 + ".org"}}, "longer than 64"),
    ({"enrolment": {"surprise": 1}}, "unknown config keys"),
])
def test_the_table_is_checked(change, reason):
    with pytest.raises(ConfigError, match=reason):
        parse(variant(**change))


def test_no_enrolment_key_can_take_a_secret_by_value():
    from mecon_core.config import secret_keys_by_value
    assert secret_keys_by_value() == []


# ---- the operator check -----------------------------------------------------------------------------------------------

def test_enrolment_status_says_on_with_the_table_and_off_without_it(world, capsys):
    capsys.readouterr()
    assert cli.main(["--config", config(world), "enrolment", "status"]) == 0
    assert json.loads(capsys.readouterr().out) == {"enrolment": "on", "peer_id": "peer-test",
                                                   "deployment_id": world.deployment_id}
    assert cli.main(["--config", config(world, enrolment=False), "enrolment", "status"]) == 1
    assert json.loads(capsys.readouterr().out) == {"enrolment": "off"}


def test_check_config_refuses_a_malformed_enrolment_table_and_accepts_a_good_one(world, capsys):
    good = config(world)
    capsys.readouterr()
    assert cli.main(["--config", good, "--check-config"]) == 0
    bad = world.tmp / "bad.toml"
    bad.write_text(open(good).read().replace('peer_id = "peer-test"', 'peer_id = "has space"'))
    capsys.readouterr()
    assert cli.main(["--config", str(bad), "--check-config"]) == 1
    assert "enrolment.peer_id" in capsys.readouterr().err
