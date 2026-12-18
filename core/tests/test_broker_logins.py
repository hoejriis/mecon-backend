"""A device's broker login over its lifecycle (Issues #195 and #196): revocation removes it, a broker that is down
leaves the removal pending and retried, a second revocation is a no-op. Made-up ids and keys only."""
import logging

import pytest
from devices_helpers import T0, account, device, fleet, migrated, tx
from test_broker_admin import ID_A, ID_B, LOGIN, NODE_KEY, PASSWORD, FakeDynsec

from mecon_core.devices import broker_admin as BA
from mecon_core.devices import commands as cmds
from mecon_core.devices import store
from mecon_core.devices.api import BrokerLogins

NODE_KEY_B = "0a1b2c3d" + "cd" * 28  # the same first 4 bytes as NODE_KEY: the same client id


class Down:
    """A transport that cannot reach the broker until ``up`` is set, then plays the plugin."""

    def __init__(self, inner: FakeDynsec) -> None:
        self.inner, self.up, self.calls = inner, False, 0

    def request(self, payload: bytes, correlation: str) -> bytes:
        self.calls += 1
        if not self.up:
            raise BA.BrokerAdminError("transport", "the broker could not be reached")
        return self.inner.request(payload, correlation)


class World:
    def __init__(self, tmp_path, writer=True, down=False):
        self.conn = migrated(str(tmp_path / "core.db"))
        self.owner = tx(self.conn, account, "owner")
        self.fleet = fleet(self.conn, self.owner)
        self.fake = FakeDynsec()
        self.transport = Down(self.fake)
        self.transport.up = not down
        self.admin = BA.DynsecAdmin(self.transport, writer=writer)
        self.logins = BrokerLogins(self.admin)
        self.now = T0

    def enrolled_device(self, uid=ID_A, key=NODE_KEY, label="handheld") -> str:
        dev = device(self.conn, self.fleet, label=label)
        tx(self.conn, lambda c: c.execute(
            "INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
            "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
            (dev, uid, key, "0" * 32, "A" * 86 + "==", "e-" + dev, T0)))
        return dev

    def with_client(self, dev, uid=ID_A, key=NODE_KEY) -> str:
        """The device's broker client exists and the core records it (what an enrolment leaves)."""
        self.admin.create_device(uid, BA.DeviceEnrolment.login_of(key), PASSWORD)
        tx(self.conn, lambda c: c.execute(
            "INSERT INTO devices_broker_logins (device_id, client_id, state, updated_at) VALUES (?, ?, 'present', ?)",
            (dev, BA.DeviceEnrolment.login_of(key), T0)))
        return dev

    def facts(self, dev):
        return store.device_facts(self.conn, dev, T0)

    def audit(self, dev):
        return [(e["action"], e["client_id"]) for e in store.audit_entries(self.conn, device_id=dev)]


@pytest.fixture
def w(tmp_path):
    return World(tmp_path)


# -- Issue #195 --------------------------------------------------------------------------------------------------

def test_revoking_a_device_removes_its_broker_client_and_audits_the_client(w):
    dev = w.with_client(w.enrolled_device())
    assert LOGIN in w.fake.clients and w.facts(dev)["broker_login"] == "present"
    change, removals = w.logins.revoke(w.conn, dev, T0 + 5)
    assert change == {"changed": True, "client_id": LOGIN} and removals.removed == [dev] and removals.failed == {}
    assert w.fake.clients == {} and w.fake.roles == {}
    assert w.facts(dev)["lifecycle"] == "revoked" and w.facts(dev)["broker_login"] == "removed"
    assert w.audit(dev)[-3:] == [("device_revoked", None), ("broker_client_removal_pending", LOGIN),
                                 ("broker_client_removed", LOGIN)]


def test_reporting_lost_revokes_the_credentials_and_removes_the_login_too(w):
    dev = w.with_client(w.enrolled_device())
    w.logins.revoke(w.conn, dev, T0, lifecycle="lost")
    assert w.facts(dev)["lifecycle"] == "lost" and w.fake.clients == {}
    assert ("device_lost", None) in w.audit(dev)


def test_with_the_broker_down_the_revocation_completes_and_the_removal_is_retried_until_it_lands(tmp_path):
    w = World(tmp_path, down=True)
    dev = w.enrolled_device()
    w.transport.up = True
    w.with_client(dev)
    w.transport.up = False
    change, removals = w.logins.revoke(w.conn, dev, T0 + 1)  # no exception
    assert change["changed"] is True and removals.failed == {dev: "transport"} and removals.removed == []
    assert w.facts(dev)["lifecycle"] == "revoked" and w.facts(dev)["broker_login"] == "removal_pending"
    assert LOGIN in w.fake.clients  # not yet gone
    row = w.conn.execute("SELECT attempts, last_error FROM devices_broker_logins").fetchone()
    assert row == (1, "transport")
    assert not any(a == "broker_client_removed" for a, _ in w.audit(dev))
    again = w.logins.remove_pending(w.conn, T0 + 2)  # still down: still pending, attempt counted
    assert again.failed == {dev: "transport"} and w.facts(dev)["broker_login"] == "removal_pending"
    assert w.conn.execute("SELECT attempts FROM devices_broker_logins").fetchone()[0] == 2
    w.transport.up = True
    landed = w.logins.remove_pending(w.conn, T0 + 3)
    assert landed.removed == [dev] and w.fake.clients == {} and w.facts(dev)["broker_login"] == "removed"
    assert w.audit(dev)[-1] == ("broker_client_removed", LOGIN)
    assert w.logins.remove_pending(w.conn, T0 + 4).removed == []  # nothing left to do


def test_a_second_revocation_is_a_no_op_and_not_an_error(w):
    dev = w.with_client(w.enrolled_device())
    w.logins.revoke(w.conn, dev, T0)
    entries = len(store.audit_entries(w.conn))
    change, removals = w.logins.revoke(w.conn, dev, T0 + 9)
    assert change["changed"] is False and removals.removed == [] and removals.failed == {}
    assert len(store.audit_entries(w.conn)) == entries
    assert w.conn.execute("SELECT revision FROM devices_devices WHERE device_id = ?", (dev,)).fetchone()[0] == 2
    w.logins.revoke(w.conn, dev, T0 + 10, lifecycle="lost")  # a revoked device reported lost: still nothing
    assert w.facts(dev)["lifecycle"] == "revoked"


def test_a_second_revocation_retries_a_removal_still_pending(tmp_path):
    w = World(tmp_path)
    dev = w.with_client(w.enrolled_device())
    w.transport.up = False
    w.logins.revoke(w.conn, dev, T0)
    w.transport.up = True
    change, removals = w.logins.revoke(w.conn, dev, T0 + 1)
    assert change["changed"] is False and removals.removed == [dev] and w.fake.clients == {}


def test_a_core_that_is_not_the_admin_writer_still_revokes_and_leaves_the_removal_pending(tmp_path):
    w = World(tmp_path, writer=False)
    dev = w.enrolled_device()
    w.fake.clients[LOGIN] = {"username": LOGIN}
    _, removals = w.logins.revoke(w.conn, dev, T0)
    assert removals.failed == {dev: "not_admin_writer"} and w.facts(dev)["broker_login"] == "removal_pending"
    assert w.facts(dev)["lifecycle"] == "revoked" and LOGIN in w.fake.clients


def test_a_core_with_no_port_records_the_removal_as_pending(tmp_path):
    w = World(tmp_path)
    dev = w.with_client(w.enrolled_device())
    _, removals = BrokerLogins(None).revoke(w.conn, dev, T0)
    assert removals.skipped == [dev] and w.facts(dev)["broker_login"] == "removal_pending"
    assert LOGIN in w.fake.clients
    assert BrokerLogins(w.admin).remove_pending(w.conn, T0 + 1).removed == [dev]  # a core with a port finishes it


def test_a_device_with_no_enrolment_has_no_broker_login_to_remove(w):
    dev = device(w.conn, w.fleet)
    change, removals = w.logins.revoke(w.conn, dev, T0)
    assert change == {"changed": True, "client_id": None} and removals == type(removals)()
    assert w.facts(dev)["broker_login"] is None and w.transport.calls == 0


def test_a_client_that_is_already_gone_counts_as_removed(w):
    dev = w.with_client(w.enrolled_device())
    w.fake.clients.clear()
    w.fake.roles.clear()
    assert w.logins.revoke(w.conn, dev, T0)[1].removed == [dev]


def test_revoking_an_unknown_device_is_refused(w):
    with pytest.raises(store.DevicesRefused) as e:
        w.logins.revoke(w.conn, "dev_nope", T0)
    assert e.value.code == "not_found"


def test_the_removal_does_not_touch_another_devices_client(w):
    a = w.with_client(w.enrolled_device())
    other_key = "99887766" + "ee" * 28
    b = w.with_client(w.enrolled_device(uid=ID_B, key=other_key, label="second"), uid=ID_B, key=other_key)
    w.logins.revoke(w.conn, a, T0)
    assert list(w.fake.clients) == ["mecon-99887766"] and w.facts(b)["broker_login"] == "present"


def test_the_password_never_reaches_the_log_or_the_audit(w, caplog):
    caplog.set_level(logging.DEBUG)
    dev = w.with_client(w.enrolled_device())
    w.logins.revoke(w.conn, dev, T0)
    assert PASSWORD not in caplog.text and PASSWORD not in repr(store.audit_entries(w.conn))


def test_the_commands_report_a_pending_removal_and_a_retry(tmp_path):
    w = World(tmp_path)
    dev = w.with_client(w.enrolled_device())
    w.transport.up = False
    out = cmds.device_revoke(w.conn, w.logins, dev, T0)
    assert "is revoked" in out.message and "stays pending" in out.message and "transport" in out.message
    w.transport.up = True
    out = cmds.broker_retry_removals(w.conn, w.logins, T0 + 1)
    assert out.value == "1" and "removed for 1" in out.message
    assert "nothing changed" in cmds.device_revoke(w.conn, w.logins, dev, T0 + 2).message
