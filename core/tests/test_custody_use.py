"""The use port of a custody copy (``ic-use``) and the end of custody (``ic-end``), against a real core file with real
keys: the port's public surface, its refusals in the profile's order, every way an assignment ends, the wipe of the
sealed copy and the audit of the end. The contract's ``use`` and ``end`` cases are replayed in
``test_custody_use_cases.py``."""
from __future__ import annotations

import json
import os
import pathlib
import sqlite3
import types
import typing

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import schema_check as sc
from custody_export_helpers import make_export_world
from custody_helpers import T0, new_identity
from custody_use_helpers import HOWS, Peer, end, lifecycle
from devices_helpers import assign, tx, unassign
from mecon_core import migrations as M
from mecon_core.custody import api as custody_api
from mecon_core.custody.keys import sign
from mecon_core.db import transaction

PROFILE = json.loads((pathlib.Path(sc.DIR) / "profile.json").read_text("utf-8"))
AUDIT = "audit.schema.json"


@pytest.fixture
def w(tmp_path):
    world = make_export_world(tmp_path)
    yield world
    world.conn.close()


class Held:
    """A Companion whose identity the core holds, with a port and a peer to talk to."""

    def __init__(self, w, name="alice", **job):
        self.w, self.port, self.peer = w, custody_api.UsePort(w.custody), Peer()
        self.c = w.companion(name)
        self.job = w.job(self.c, **job)
        self.ident = w.hold(self.c, self.job)
        self.id = self.job["identity_id"]

    def decrypt(self, user=None, sealed=None, now=T0):
        sealed = self.peer.seal(self.ident.public, b"hello") if sealed is None else sealed
        return tx(self.w.conn, self.port.decrypt, self.id, user or self.c.user, self.peer.public, sealed, now)

    def encrypt(self, user=None, data=b"reply", now=T0):
        return tx(self.w.conn, self.port.encrypt, self.id, user or self.c.user, self.peer.public, data, now)

    def sign(self, user=None, message=b"advert", now=T0):
        return tx(self.w.conn, self.port.sign, self.id, user or self.c.user, message, now)

    def wrap(self):
        return self.w.conn.execute("SELECT nonce, wrapped FROM custody_wraps WHERE identity_id = ?",
                                   (self.id,)).fetchone()

    def state(self):
        return self.w.custody.record(self.w.conn, self.id)["state"]

    def ended_entries(self):
        return [e for e in self.w.custody.audit(self.w.conn) if e["kind"] == "custody_ended"
                and e["identity_id"] == self.id]


def dumped(conn) -> str:
    return "\n".join(conn.iterdump()).lower()


def on_disk(conn) -> bytes:
    """Every byte of the database file and its write-ahead log, after a checkpoint."""
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
    path = conn.execute("PRAGMA database_list").fetchone()[2]
    return b"".join(pathlib.Path(p).read_bytes() for p in (path, path + "-wal") if os.path.exists(p))


# -- the port's surface -----------------------------------------------------------------------------------------------

def test_the_port_has_four_methods_and_none_answers_bytes():
    cls = custody_api.UsePort
    public = sorted(n for n in dir(cls) if not n.startswith("_"))
    assert public == ["decrypt", "encrypt", "identity_of", "sign"]
    allowed = {"identity_of": {str, type(None)},
               "decrypt": {custody_api.Plaintext, custody_api.UseRefused, type(None)},
               "encrypt": {custody_api.Sealed, custody_api.UseRefused},
               "sign": {custody_api.Signature, custody_api.UseRefused}}
    for name in public:
        hint = typing.get_type_hints(getattr(cls, name))["return"]
        got = set(typing.get_args(hint)) if typing.get_origin(hint) in (types.UnionType, typing.Union) else {hint}
        assert got == allowed[name], name
    assert cls.__slots__ == ("_custody",)


def test_what_the_port_answers_is_the_operations_result_and_never_key_material(w):
    h = Held(w)
    plain, sealed, signature = h.decrypt(), h.encrypt(), h.sign()
    assert plain.data == b"hello" + bytes(11)
    assert h.peer.open(h.ident.public, sealed.data) == b"reply" + bytes(11)
    Ed25519PublicKey.from_public_bytes(h.ident.public).verify(signature.data, b"advert")  # raises when wrong
    secrets_ = (h.ident.plain, h.peer.secret(h.ident.public))
    for result in (plain, sealed, signature):
        assert list(vars(result)) == ["data"]
        assert not any(s[i:i + 8] in result.data for s in secrets_ for i in range(len(s) - 7))
    assert h.port.identity_of(w.conn, h.c.device_id) == h.id


@pytest.mark.parametrize("length", [0, 1, 63, 64, 200])
def test_the_expanded_key_signature_verifies_for_any_message(length):
    ident = new_identity()
    message = os.urandom(length)
    Ed25519PublicKey.from_public_bytes(ident.public).verify(sign(ident.plain, message), message)


def test_a_packet_that_does_not_open_answers_nothing_and_is_not_counted(w):
    h = Held(w)
    good = h.peer.seal(h.ident.public, b"hello")
    for bad in (bytes([good[0] ^ 1]) + good[1:], good[:-1], good[:2], b""):
        assert h.decrypt(sealed=bad) is None
    # a peer key of small order gives an all-zero shared secret: nothing opens and nothing is built with it
    assert tx(w.conn, h.port.decrypt, h.id, h.c.user, bytes(32), good, T0) is None
    with pytest.raises(ValueError):
        tx(w.conn, h.port.encrypt, h.id, h.c.user, bytes(32), b"x", T0)
    with pytest.raises(ValueError):
        h.encrypt(data=b"")
    assert w.custody.use_counts(w.conn, h.id) == {"decrypt": 0, "send": 0}


def test_uses_are_counted_per_identity_day_and_use_in_one_audit_entry_each(w):
    h = Held(w)
    day = 86400 * 20000
    h.decrypt(now=day), h.encrypt(now=day), h.sign(now=day + 5), h.encrypt(now=day + 86400)
    assert w.custody.use_counts(w.conn, h.id) == {"decrypt": 1, "send": 3}
    used = [e for e in w.custody.audit(w.conn) if e["kind"] == "use_counted"]
    assert all(sc.valid(e, sc.load(AUDIT)) for e in used)
    assert [(e["day"], e["use"], e["count"]) for e in used] == [
        ("2024-10-04", "decrypt", 1), ("2024-10-04", "send", 2), ("2024-10-05", "send", 1)]


def test_an_identity_job_alone_is_pending_and_an_unknown_identity_is_ended(w):
    c = w.companion()
    job = w.job(c)
    port = custody_api.UsePort(w.custody)
    assert tx(w.conn, port.sign, job["identity_id"], c.user, b"m", T0).code == "custody_unavailable"
    assert tx(w.conn, port.sign, "idn_" + "0" * 32, c.user, b"m", T0).code == "identity_ended"
    assert port.identity_of(w.conn, "dev_nope") is None


# -- the refusals, in the profile's order ------------------------------------------------------------------------------

def test_the_use_and_export_refusals_are_the_profiles_in_its_order():
    assert list(custody_api.USE_REFUSALS) == PROFILE["use_refusals"]
    assert list(custody_api.EXPORT_REFUSALS) == PROFILE["export_refusals"]


def test_a_use_is_refused_by_the_first_condition_that_holds(w):
    """Every condition holds at once; they are lifted one at a time, in the profile's order."""
    h = Held(w, may_send=False)
    kek = pathlib.Path(w.kek_dir) / "kek-1.key"
    kept = kek.read_bytes()
    kek.unlink()
    other = "acc_" + "0" * 32

    def state(s):
        tx(w.conn, lambda c: c.execute("UPDATE custody_records SET state = ? WHERE identity_id = ?", (s, h.id)))

    def code(user=other):
        out = h.encrypt(user=user)
        return "ok" if isinstance(out, custody_api.Sealed) else out.code

    state("ended")
    assert code() == "identity_ended"
    state("suspended")
    assert code() == "custody_suspended"
    state("held")
    assert code() == "send_not_allowed"
    tx(w.conn, lambda c: c.execute("UPDATE custody_records SET may_send = 1"))
    assert code() == "not_assigned_user"
    assert code(h.c.user) == "custody_unavailable"
    kek.touch(mode=0o600)
    kek.write_bytes(kept)
    assert code(h.c.user) == "ok"
    assert w.custody.use_counts(w.conn, h.id) == {"decrypt": 0, "send": 1}


def test_a_receive_only_identity_signs_and_encrypts_nothing(w):
    h = Held(w, may_send=False)
    assert h.encrypt().code == h.sign().code == "send_not_allowed"
    assert h.decrypt().data.startswith(b"hello")


def test_another_user_gets_nothing_from_any_operation(w):
    h, bob = Held(w), w.companion("bob").user
    assert h.decrypt(user=bob).code == h.encrypt(user=bob).code == h.sign(user=bob).code == "not_assigned_user"


def test_a_copy_whose_assignment_is_no_longer_the_devices_is_not_used(w):
    """The use does not rest on the end having been recorded."""
    h = Held(w)
    w.conn.execute("DROP TRIGGER custody_end_with_assignment")
    unassign(w.conn, h.c.device_id)
    assert h.state() == "held" and h.decrypt().code == "identity_ended"
    assign(w.conn, h.c.device_id, h.c.user)
    assert h.sign().code == "identity_ended" and h.port.identity_of(w.conn, h.c.device_id) is None


# -- the end -----------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("how", HOWS)
def test_every_end_of_an_assignment_wipes_the_copy_and_audits_it(w, how):
    h, other = Held(w), Held(w, "bob")
    nonce, wrapped = h.wrap()
    needles = [wrapped.hex(), nonce.hex(), h.ident.plain.hex()]
    assert wrapped.hex() in dumped(w.conn) and wrapped in on_disk(w.conn)
    end(w.conn, how, h.c.device_id, w.owner, T0 + 60)
    assert h.wrap() is None and h.state() == "ended"
    assert not any(n in dumped(w.conn) for n in needles)
    raw = on_disk(w.conn)
    assert wrapped not in raw and h.ident.plain not in raw
    assert w.custody.record(w.conn, h.id)["state_changed_at"] == T0 + 60
    [entry] = h.ended_entries()
    actor = "usr_" + w.owner if how in ("remove", "revoke", "report_lost") else "system"
    assert entry == {"at": T0 + 60, "instance_id": "peer-a", "actor": actor, "kind": "custody_ended",
                     "identity_id": h.id, "device_id": h.c.device_id, "ended_by": how}
    assert sc.valid(entry, sc.load(AUDIT))
    assert h.decrypt().code == h.encrypt().code == h.sign().code == "identity_ended"
    assert w.custody.status(w.conn, h.c.device_id).view["custodian_count"] == 0
    assert other.state() == "held" and other.decrypt().data.startswith(b"hello") and other.ended_entries() == []


@pytest.mark.parametrize("how", ["remove", "revoke", "report_lost"])
def test_a_device_with_no_assignment_left_still_loses_its_imported_copy(w, how):
    """An imported copy follows no assignment of this core: the device's removal, revocation or loss ends it."""
    c = w.companion(assigned=False)
    ident = new_identity()
    identity_id = "idn_" + "1" * 32
    with transaction(w.conn):
        w.conn.execute("INSERT INTO custody_records (identity_id, device_id, user_id, assignment_event_id, "
                       "assignment_lamport, may_send, state, created_at, state_changed_at, instance_id) "
                       "VALUES (?, ?, 'imported', 'import:1', ?, 1, 'pending', ?, ?, 'peer-a')",
                       (identity_id, c.device_id, (1 << 40) + 1, T0, T0))
        w.custody.hold(w.conn, identity_id, ident.public_text, ident.plain, None, T0)
    lifecycle(w.conn, how, c.device_id, w.owner)
    assert w.custody.record(w.conn, identity_id)["state"] == "ended"
    assert w.conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0] == 0
    [entry] = [e for e in w.custody.audit(w.conn) if e["kind"] == "custody_ended"]
    assert entry["ended_by"] == how


def test_the_removal_of_a_revoked_device_adds_no_second_end(w):
    h = Held(w)
    lifecycle(w.conn, "revoke", h.c.device_id, w.owner)
    lifecycle(w.conn, "remove", h.c.device_id, w.owner)
    assert [e["ended_by"] for e in h.ended_entries()] == ["revoke"]


def test_a_pending_record_is_ended_too_and_takes_no_export_after(w):
    c = w.companion()
    job = w.job(c)
    doc = w.export(c, job)
    end(w.conn, "unassign", c.device_id, w.owner)
    assert w.custody.record(w.conn, job["identity_id"])["state"] == "ended"
    assert w.accept(doc).code == "stale_assignment"


@pytest.mark.parametrize("how", HOWS)
def test_an_end_that_cannot_be_recorded_ends_nothing(w, how):
    """The end of custody and the end of the assignment are one transaction: with the audit refused neither happens."""
    h = Held(w)
    w.conn.execute("CREATE TRIGGER no_audit BEFORE INSERT ON custody_audit BEGIN SELECT RAISE(ABORT, 'full'); END")
    with pytest.raises(Exception):
        end(w.conn, how, h.c.device_id, w.owner)
    assert h.state() == "held" and h.wrap() is not None
    assert w.conn.execute("SELECT count(*) FROM devices_assignments WHERE ended_at IS NULL").fetchone()[0] == 1
    assert w.conn.execute("SELECT lifecycle, removed_at FROM devices_devices WHERE device_id = ?",
                          (h.c.device_id,)).fetchone() == ("active", None)


def test_a_crash_before_the_commit_ends_neither_the_assignment_nor_the_custody(w):
    h = Held(w)
    with pytest.raises(KeyboardInterrupt), transaction(w.conn):
        w.conn.execute("UPDATE devices_assignments SET ended_at = ?, ended_by = 'x', end_reason = 'unassigned'", (T0,))
        assert h.wrap() is None
        raise KeyboardInterrupt
    assert h.state() == "held" and h.wrap() is not None


def test_a_kek_rotation_after_an_end_wraps_nothing_of_it(w):
    h = Held(w)
    end(w.conn, "unassign", h.c.device_id, w.owner)
    rotation = w.custody.rotate_kek(w.conn, T0)
    assert (rotation.rewrapped, rotation.unreadable) == (0, 0) and h.wrap() is None


# -- the migration ------------------------------------------------------------------------------------------------------

def test_step_4_ends_what_had_ended_before_it_and_goes_down_and_up(w):
    conn, spec = w.conn, custody_api.MODULE
    h, gone = Held(w), Held(w, "bob")
    M.down(conn, spec, 3)
    unassign(conn, gone.c.device_id)
    assert conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0] == 2
    kinds = [r[0] for r in conn.execute("SELECT kind FROM custody_audit ORDER BY seq")]
    M.up(conn, spec)
    assert (h.state(), gone.state()) == ("held", "ended") and gone.wrap() is None and h.wrap() is not None
    assert [e["ended_by"] for e in gone.ended_entries()] == ["unassign"]
    assert [r[0] for r in conn.execute("SELECT kind FROM custody_audit ORDER BY seq")] == kinds + ["custody_ended"]
    assert h.decrypt().data.startswith(b"hello")
    with pytest.raises(sqlite3.DatabaseError, match="audit_is_history"):
        conn.execute("DELETE FROM custody_audit")
    M.down(conn, spec, 3)
    assert [r[0] for r in conn.execute("SELECT kind FROM custody_audit ORDER BY seq")] == kinds
    M.up(conn, spec)
    assert conn.execute("SELECT instance_id FROM custody_records").fetchall() == [("peer-a",), ("peer-a",)]
