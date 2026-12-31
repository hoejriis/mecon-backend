"""Offline leases (reader-core ``createLease`` and ``listLeaseKeys``): what a lease names and for whom, its signature and
lifetime, the send switch, who gets none, and the life of a signing key (missing, replaced, revoked)."""
import base64
import json
import logging
import os

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from devices_helpers import assign, device, tx, unassign
from helpers import make_cfg
from identity_helpers import rig  # noqa: F401
from mecon_core.app import build_leases
from mecon_core.config import ConfigError, LeasesConfig, parse
from mecon_core.identity import store as istore
from mecon_core.leases import api as leases
from mecon_core.leases import issue as lissue
from mecon_core.service import Core
from tokens_world import TokenWorld

DAY = 24 * 3600
UNAVAILABLE = (503, {"code": "lease_signing_unavailable", "retryable": False})
NOT_FOUND = (404, {"code": "not_found", "retryable": False})
ENDED = (403, {"code": "session_ended", "retryable": False})


def unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


class Directory:
    """A made-up directory: what each account may use, the identities as (id, device, may send)."""

    def __init__(self):
        self.sending, self.ids, self.chans = True, {}, {}

    def sending_enabled(self, conn):
        return self.sending

    def identities(self, conn, account_id):
        return [leases.LeaseIdentity(*i) for i in self.ids.get(account_id, ())]

    def channels(self, conn, account_id):
        return self.chans.get(account_id, ())


class LW(TokenWorld):
    def __init__(self, rig, tmp_path):
        super().__init__(rig)
        self.tmp, self.refs = tmp_path, {}
        self.dir = Directory()
        self.dir.ids = {self.id["alice"]: [("idn_a", self.dev["a"], True)],
                        self.id["carol"]: [("idn_c", self.dev["c"], True)]}
        self.dir.chans = {self.id["alice"]: ["chn_2", "chn_1", "chn_2"], self.id["carol"]: ["chn_c"]}
        self.start(self.key("k1"))

    def key(self, name):
        path = str(self.tmp / name)
        self.made = leases.generate_key_file(path)
        return path

    def start(self, path):
        """What a start of the core does with ``[leases]``."""
        self.rig.identity.leases = tx(self.c, leases.load, path, int(self.rig.clock()))
        self.rig.identity.leases.directory = self.dir

    def session(self, who):
        if who not in self.refs:
            self.refs[who] = self.ref(who)
        return self.refs[who]

    def create(self, who, **more):
        r = self.rig.post("/reader/leases/create", {"caller": self.session(who), **more})
        return r.status_code, r.json()

    def keys(self, who="alice", **more):
        r = self.rig.post("/reader/leases/keys", {"caller": self.session(who), **more})
        return r.status_code, r.json()

    def payload(self, who):
        status, out = self.create(who)
        assert status == 200, out
        return self.verify(out["lease"], self.keys(who)[1]["keys"])

    def verify(self, token, keys):
        """A Reader's own check: the signature over the received bytes first, then the content."""
        body, sig = map(unb64, token.split("."))
        doc = json.loads(body)
        key = next(k for k in keys if k["key_id"] == doc["key_id"])
        Ed25519PublicKey.from_public_bytes(unb64(key["public_key"])).verify(sig, b"MECON-LEASE-1\x00" + body)
        assert body == json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        assert key["not_before"] <= doc["issued_at"] and (key["not_after"] is None or doc["issued_at"] <= key["not_after"])
        return doc


@pytest.fixture
def w(rig, tmp_path):  # noqa: F811
    world = LW(rig, tmp_path)
    yield world
    world.close()


# -- what a lease says -------------------------------------------------------------------------------------------------

def test_a_lease_names_the_callers_own_things_for_seven_days_and_verifies_under_the_served_keys(w):
    r = w.rig.post("/reader/leases/create", {"caller": w.session("alice")})
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    out, now = r.json(), int(w.rig.clock())
    keys = w.keys()[1]
    assert keys == {"keys": [{"key_id": w.made.key_id, "algorithm": "Ed25519", "public_key": w.made.public_key,
                              "status": "active", "not_before": lissue.iso(now), "not_after": None}],
                    "as_of": lissue.iso(now)}
    doc = w.verify(out["lease"], keys["keys"])
    lease_id = doc.pop("lease_id")
    assert doc == {"user_id": w.id["alice"], "issued_at": lissue.iso(now), "expires_at": lissue.iso(now + 7 * DAY),
                   "key_id": w.made.key_id, "contract_version": "1.0", "devices": [w.dev["a"]],
                   "identities": [{"identity_id": "idn_a", "operations": ["receive", "send.direct", "send.channel"]}],
                   "channels": ["chn_1", "chn_2"]}
    assert out["expires_at"] == doc["expires_at"] and lease_id.startswith("lse_")
    w.rig.clock.advance(60)
    again = w.payload("alice")  # a renewal: a new lease with a later expiry
    assert again["lease_id"] != lease_id and again["expires_at"] == lissue.iso(now + 60 + 7 * DAY)


def test_the_signature_covers_the_payload_and_its_own_prefix(w):
    lease, keys = w.create("alice")[1]["lease"], w.keys()[1]["keys"]
    body, sig = map(unb64, lease.split("."))
    public = Ed25519PublicKey.from_public_bytes(unb64(keys[0]["public_key"]))
    for other in (body, b"MECON-LEASE-1\x00" + body.replace(b"send.direct", b"send.direcT")):
        with pytest.raises(InvalidSignature):
            public.verify(sig, other)


def test_two_accounts_each_get_only_their_own(w):
    a, c, d = w.payload("alice"), w.payload("carol"), w.payload("dora")
    assert (a["user_id"], a["devices"], [i["identity_id"] for i in a["identities"]]) == (
        w.id["alice"], [w.dev["a"]], ["idn_a"])
    assert (c["user_id"], c["devices"], [i["identity_id"] for i in c["identities"]], c["channels"]) == (
        w.id["carol"], [w.dev["c"]], ["idn_c"], ["chn_c"])
    assert (d["devices"], d["identities"], d["channels"]) == ([], [], [])
    # a fleet's owner gets nothing of the devices others hold
    assert w.payload("nora")["devices"] == []


def test_an_identity_on_a_device_the_caller_does_not_hold_is_left_out(w):
    w.dir.ids[w.id["alice"]] += [("idn_c", w.dev["c"], True), ("idn_none", "", True)]
    assert [i["identity_id"] for i in w.payload("alice")["identities"]] == ["idn_a"]


def test_a_device_taken_away_revoked_or_lost_is_not_on_the_next_lease(w):
    spare = device(w.c, w.north, label="spare", now=w.now)
    assign(w.c, spare, w.id["alice"], w.now)
    assert w.payload("alice")["devices"] == sorted([w.dev["a"], spare])
    for state in ("revoked", "lost"):
        w.c.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (state, spare))
        assert w.payload("alice")["devices"] == [w.dev["a"]]
    unassign(w.c, w.dev["a"], w.now)
    doc = w.payload("alice")
    assert doc["devices"] == [] and doc["identities"] == []


def test_no_send_operation_with_sending_off_or_on_an_identity_that_may_not_send(w):
    w.dir.sending = False
    assert w.payload("alice")["identities"] == [{"identity_id": "idn_a", "operations": ["receive"]}]
    w.dir.sending = True
    w.dir.ids[w.id["alice"]] = [("idn_a", w.dev["a"], False)]
    assert w.payload("alice")["identities"] == [{"identity_id": "idn_a", "operations": ["receive"]}]


def test_without_a_directory_a_lease_names_the_devices_and_permits_nothing(w):
    w.rig.identity.leases.directory = leases.NoDirectory()
    doc = w.payload("alice")
    assert (doc["devices"], doc["identities"], doc["channels"]) == ([w.dev["a"]], [], [])


def test_a_lease_longer_than_the_contract_allows_is_not_issued(w):
    w.dir.chans[w.id["alice"]] = [f"chn_{n:032d}" for n in range(400)]
    assert w.create("alice") == UNAVAILABLE
    w.dir.chans[w.id["alice"]] = [f"chn_{n:032d}" for n in range(250)]
    assert len(w.payload("alice")["channels"]) == 250


# -- who gets one --------------------------------------------------------------------------------------------------------

def test_a_caller_can_ask_for_nothing(w):
    for more in ({"body": {}}, {"expires_at": "2099-01-01T00:00:00Z"}, {"devices": []}):
        assert w.create("alice", **more)[0] == 422 and w.keys("alice", **more)[0] == 422


def test_an_ended_or_expired_session_and_a_disabled_account_get_no_lease_and_no_keys(w):
    for who, end in (("alice", lambda c: istore.disable(c, w.id["alice"], w.now)),
                     ("dora", lambda c: istore.end_session(c, c.execute(
                         "SELECT session_id FROM identity_sessions WHERE session_ref = ?",
                         (w.session("dora")["session_ref"],)).fetchone()[0], "revoked", w.now))):
        assert w.create(who)[0] == 200
        tx(w.c, end)
        assert w.create(who) == ENDED and w.keys(who) == ENDED
    assert w.create("carol")[0] == 200
    w.c.execute("UPDATE identity_sessions SET expires_at = ?", (w.now,))
    assert w.create("carol") == ENDED


def test_a_session_that_ends_between_the_check_and_the_signature_gets_no_lease(w, monkeypatch):
    real, reads = w.rig.identity.read, []

    async def read(fn):
        reads.append(fn)
        if len(reads) == 2:  # the first is the resolver's; the lease is built in the second
            tx(w.c, istore.disable, w.id["alice"], w.now)
        return await real(fn)
    w.session("alice")
    monkeypatch.setattr(w.rig.identity, "read", read)
    assert w.create("alice") == ENDED and len(reads) == 2


def test_an_agent_token_gets_no_lease_and_no_keys(w):
    made = w.agent("root", areas=("devices", "messaging", "send", "events", "admin"), access="write")
    w.refs["agent"] = w.as_token(made)
    assert w.rig.post("/reader/devices/list", {"caller": w.refs["agent"]}).status_code == 200
    assert w.create("agent") == NOT_FOUND and w.keys("agent") == NOT_FOUND


def test_a_core_without_leases_answers_404_to_both(w):
    w.rig.identity.leases = None
    assert w.create("alice") == NOT_FOUND and w.keys() == NOT_FOUND


# -- the signing key ------------------------------------------------------------------------------------------------------

def test_a_core_that_cannot_sign_says_so_and_still_lists_its_keys(w, tmp_path, caplog):
    first = w.made.key_id
    bad = tmp_path / "bad"
    bad.write_text("not a key")
    os.chmod(bad, 0o600)
    for path in (str(tmp_path / "missing"), str(bad)):
        with caplog.at_level(logging.ERROR):
            w.start(path)
        assert "leases.signing_key_file" in caplog.text and path not in caplog.text and "not a key" not in caplog.text
        assert w.create("alice") == UNAVAILABLE
        assert [(k["key_id"], k["status"]) for k in w.keys()[1]["keys"]] == [(first, "active")]


def test_a_replaced_key_is_retired_and_listed_until_its_last_lease_has_expired(w):
    first, old = w.made.key_id, w.create("alice")[1]["lease"]
    w.rig.clock.advance(DAY)
    w.start(w.key("k2"))
    second = w.made.key_id
    listed = w.keys()[1]["keys"]
    assert [(k["key_id"], k["status"]) for k in listed] == [(second, "active"), (first, "retired")]
    assert listed[1]["not_after"] == lissue.iso(int(w.rig.clock()))
    w.verify(old, listed)
    assert w.payload("alice")["key_id"] == second
    w.rig.clock.advance(7 * DAY - 1)
    w.refs.clear()
    assert [k["key_id"] for k in w.keys()[1]["keys"]] == [second, first]
    w.rig.clock.advance(1)
    assert [k["key_id"] for k in w.keys()[1]["keys"]] == [second]


def test_the_same_key_at_the_next_start_changes_nothing_and_an_old_one_can_come_back(w):
    k1, before = str(w.tmp / "k1"), leases.keys(w.c)
    w.rig.clock.advance(60)
    w.start(k1)
    assert leases.keys(w.c) == before
    first = w.made.key_id
    w.start(w.key("k2"))
    w.start(k1)
    assert {(k["key_id"], k["status"]) for k in w.keys()[1]["keys"]} == {(first, "active"), (w.made.key_id, "retired")}
    assert w.payload("alice")["key_id"] == first


def test_a_revoked_key_is_served_no_more_signs_no_more_and_never_comes_back(w, caplog):
    first = w.made.key_id
    assert w.create("alice")[0] == 200
    assert tx(w.c, leases.revoke, first, int(w.rig.clock()))  # beside the running core: it takes effect at once
    assert w.create("alice") == UNAVAILABLE and w.keys()[1]["keys"] == []
    with caplog.at_level(logging.ERROR):
        w.start(str(w.tmp / "k1"))
    assert "revoked key" in caplog.text and w.create("alice") == UNAVAILABLE and w.keys()[1]["keys"] == []
    w.start(w.key("k2"))
    assert w.create("alice")[0] == 200 and [k["key_id"] for k in w.keys()[1]["keys"]] == [w.made.key_id]
    w.start(str(w.tmp / "k1"))  # the revoked file again: the key that signed before it stays as it is
    assert w.create("alice") == UNAVAILABLE and [k["status"] for k in w.keys()[1]["keys"]] == ["active"]
    for sql in ("UPDATE leases_keys SET state = 'retired' WHERE state = 'revoked'",
                "DELETE FROM leases_keys WHERE state = 'revoked'"):
        with pytest.raises(Exception, match="lease_key_revoked"):
            w.c.execute(sql)


def test_a_retired_key_can_be_revoked_and_an_unknown_one_cannot(w):
    first = w.made.key_id
    w.start(w.key("k2"))
    assert tx(w.c, leases.revoke, first, w.now) and tx(w.c, leases.revoke, first, w.now)
    assert [k["key_id"] for k in w.keys()[1]["keys"]] == [w.made.key_id] and w.create("alice")[0] == 200
    assert not tx(w.c, leases.revoke, "lsk_unknown", w.now)


def test_the_private_key_is_in_no_repr_row_or_file_of_the_data_directory(w):
    seed = (w.tmp / "k1").read_text().strip()
    w.create("alice")
    assert seed not in repr(w.rig.identity.leases) and "private" not in repr(w.rig.identity.leases.key)
    assert os.stat(w.tmp / "k1").st_mode & 0o777 == 0o600
    for f in os.listdir(w.rig.core.cfg.data_dir):
        p = os.path.join(w.rig.core.cfg.data_dir, f)
        if os.path.isfile(p):
            data = open(p, "rb").read()
            assert seed.encode() not in data and bytes.fromhex(seed) not in data


# -- the config and the start -------------------------------------------------------------------------------------------

def test_the_start_reads_the_configured_key_and_never_refuses_for_it(tmp_path):
    path = str(tmp_path / "lease-key")
    made = leases.generate_key_file(path)
    core = Core(make_cfg(tmp_path)).open()
    try:
        assert build_leases(core) is None
        for file, key_id in ((path, made.key_id), (str(tmp_path / "missing"), None)):
            object.__setattr__(core.cfg, "leases", LeasesConfig(file))
            got = build_leases(core)
            assert (got.key and got.key.key_id) == key_id and isinstance(got.directory, leases.NoDirectory)
    finally:
        core.close()


def test_the_table_needs_identity_and_a_key_file_of_its_own(tmp_path):
    base = {"config_version": 1, "storage": {"data_dir": str(tmp_path / "d")}}
    identity = {"origins": ["https://reader.example.org"], "public_base_url": "https://reader.example.org/api",
                "token_file": "/s/t", "hmac_key_file": "/s/h"}
    with pytest.raises(ConfigError, match=r"\[leases\] needs \[identity\]"):
        parse({**base, "leases": {"signing_key_file": "/s/lease"}})
    signer = {"manager_key_file": "/s/manager", "deployment_id": "0" * 32, "authority_revision": 1}
    full = {**base, "identity": identity, "signer": signer}
    assert parse({**full, "leases": {"signing_key_file": "/s/lease"}}).leases == LeasesConfig("/s/lease")
    assert parse(full).leases is None
    with pytest.raises(ConfigError, match="another key's file"):
        parse({**full, "leases": {"signing_key_file": "/s/x/../manager"}})


# -- the operator commands ------------------------------------------------------------------------------------------------

def test_the_commands_make_list_and_revoke_a_key(tmp_path, capsys):
    from mecon_core.cli import main
    cfg = tmp_path / "c.toml"
    cfg.write_text(f'config_version = 1\n[storage]\ndata_dir = "{tmp_path / "data"}"\n')

    def run(*args):
        rc = main(["--config", str(cfg), "leases", *args])
        out, err = capsys.readouterr()
        return rc, out.strip(), err.strip()
    path = str(tmp_path / "lease-key")
    rc, out, _ = run("keygen", path)
    made = json.loads(out)
    seed = open(path).read().strip()
    assert rc == 0 and set(made) == {"key_id", "public_key"} and seed not in out
    assert run("keygen", path)[0] == 1 and open(path).read().strip() == seed
    assert run("keygen", str(tmp_path / "no" / "dir"))[0] == 1
    assert run("keys") == (0, "", "")
    core = Core(make_cfg(tmp_path)).open()
    try:
        object.__setattr__(core.cfg, "leases", LeasesConfig(path))
        build_leases(core)
        listed = json.loads(run("keys")[1])
        assert listed["key_id"] == made["key_id"] and listed["state"] == "active"
        assert run("revoke-key", "lsk_other")[0] == 1
        assert run("revoke-key", made["key_id"])[0] == 0
        assert json.loads(run("keys")[1])["state"] == "revoked"
    finally:
        core.close()
