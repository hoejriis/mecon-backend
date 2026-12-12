"""The authority that reads the core's own records (``coreauthority.py``): the core's real storage rules make the
sources, credentials and consent records in a database migrated with the core's own steps (so the view is the one the
core ships), the coverage service reads them read only, and a revocation, a rotation, a withdrawal of consent, a
retirement or an expiry the core commits is refused on the next upload. Only the core's standard-library parts are
imported from this repository (``core/src``: its migrations, its connection settings and the module's store), so this
package's own dependencies are enough."""
import json
import pathlib
import sqlite3
import sys

import pytest
from starlette.testclient import TestClient

CORE_SRC = pathlib.Path(__file__).resolve().parents[2] / "core" / "src"
if CORE_SRC.is_dir() and str(CORE_SRC) not in sys.path:
    sys.path.append(str(CORE_SRC))

from mecon_core import migrations as core_migrations  # noqa: E402
from mecon_core.coverage_sources import migrations as cs_migrations  # noqa: E402
from mecon_core.coverage_sources import store as cs  # noqa: E402
from mecon_core.db import connect, transaction  # noqa: E402
from mecon_core.identity import migrations as identity_migrations  # noqa: E402

from mecon_coverage.app import PREFIX, create_app  # noqa: E402
from mecon_coverage.authority import Denied, Granted  # noqa: E402
from mecon_coverage.coreauthority import CoreAuthority, apply_retirements  # noqa: E402
from mecon_coverage.server import build, read_config, ConfigError  # noqa: E402
from mecon_coverage.store import Store  # noqa: E402

NOW = 1_900_000_000
DEPLOYMENT = "dep_test"
ITEM = {"observation_id": "n_" + "1" * 32, "kind": "rx", "captured_at": NOW - 60, "position": {"lat": 11.1, "lon": 21.1},
        "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5}]}
NOTICE = {"notice_version": "notice-1", "scope": "deployment_storage"}


class CoreWorld:
    """A database migrated with the core's own identity and coverage sources steps, two accounts, and the module's own
    functions to change it."""

    def __init__(self, tmp_path):
        self.path = str(tmp_path / "core.sqlite3")
        self.c = connect(self.path)
        core_migrations.ensure_framework(self.c)
        for spec in (core_migrations.ModuleSpec("identity", identity_migrations.STEPS),
                     core_migrations.ModuleSpec("coverage_sources", cs_migrations.STEPS, depends_on=("identity",))):
            core_migrations.up(self.c, spec)
        self.now = NOW
        self.accounts = {}
        for n in ("ada", "ben"):
            self.accounts[n] = "acc_" + n.ljust(32, "0")
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, 0, 'active', ?, ?)",
                           (self.accounts[n], f"{n}@example.test", n, NOW, NOW))

    def do(self, fn, *args):
        with transaction(self.c):
            return fn(self.c, *args)

    def issue(self, who="ada", key="k1"):
        _, body = self.do(cs.create, self.accounts[who], key, {}, self.now)
        return body["source_id"], body["credential"]["id"], body["credential"]["value"]

    def close(self):
        self.c.close()


@pytest.fixture
def world(tmp_path):
    w = CoreWorld(tmp_path)
    yield w
    w.close()


@pytest.fixture
def authority(world):
    a = CoreAuthority(world.path, DEPLOYMENT, clock=lambda: world.now)
    yield a
    a.close()


def code(granted):
    return (granted.status, granted.code) if isinstance(granted, Denied) else "granted"


# -- the decision, in the contract's order ----------------------------------------------------------------------------

def test_a_value_the_core_does_not_hold_or_none_is_unauthenticated(world, authority):
    world.issue()
    assert code(authority.authenticate("mcv_" + "x" * 43, "native")) == (401, "unauthenticated")
    assert code(authority.authenticate(None, "native")) == (401, "unauthenticated")
    assert code(authority.authenticate("", "native")) == (401, "unauthenticated")


def test_a_source_with_no_consent_is_refused_consent_required_until_consent_is_recorded(world, authority):
    sid, _, value = world.issue()
    assert code(authority.authenticate(value, "native")) == (403, "consent_required")
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    granted = authority.authenticate(value, "native")
    assert granted == Granted(source_id=sid, contact_opt_in=False)


def test_the_credential_is_a_native_one_so_another_kind_of_route_is_403(world, authority):
    sid, _, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    assert code(authority.authenticate(value, "adapter")) == (403, "wrong_credential_kind")
    assert code(authority.authenticate(value, "peer")) == (403, "wrong_credential_kind")


def test_a_withdrawal_of_consent_is_refused_on_the_next_check_and_a_new_consent_is_accepted_again(world, authority):
    sid, _, value = world.issue()
    ada = world.accounts["ada"]
    world.do(cs.record_consent, ada, sid, NOTICE, world.now)
    assert code(authority.authenticate(value, "native")) == "granted"
    world.do(cs.withdraw_consent, ada, sid, {"with_deletion": False}, world.now)
    assert code(authority.authenticate(value, "native")) == (403, "consent_withdrawn")
    world.do(cs.record_consent, ada, sid, NOTICE, world.now)
    assert code(authority.authenticate(value, "native")) == "granted"


def test_a_revoked_credential_is_credential_revoked_on_the_next_check(world, authority):
    sid, cid, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    assert code(authority.authenticate(value, "native")) == "granted"
    world.do(cs.revoke, world.accounts["ada"], sid, cid, world.now)
    assert code(authority.authenticate(value, "native")) == (401, "credential_revoked")


def test_a_rotation_refuses_the_old_value_and_accepts_the_new_one(world, authority):
    sid, _, old = world.issue()
    ada = world.accounts["ada"]
    world.do(cs.record_consent, ada, sid, NOTICE, world.now)
    _, rotated = world.do(cs.rotate, ada, sid, "k2", world.now)
    assert code(authority.authenticate(old, "native")) == (401, "credential_revoked")
    assert authority.authenticate(rotated["credential"]["value"], "native") == Granted(sid, False)


def test_a_source_retired_by_a_withdrawal_with_deletion_refuses_its_credential(world, authority):
    sid, _, value = world.issue()
    ada = world.accounts["ada"]
    world.do(cs.record_consent, ada, sid, NOTICE, world.now)
    world.do(cs.withdraw_consent, ada, sid, {"with_deletion": True}, world.now)
    assert code(authority.authenticate(value, "native")) == (401, "credential_revoked")
    assert authority.retired_sources() == [sid]


def test_a_retired_source_is_refused_even_if_its_credential_was_not_revoked(world, authority):
    """The judge's own rule, reached through the records: a source the core retired answers credential_revoked whatever
    its credential says (the core revokes both together, but the service does not rely on that)."""
    sid, _, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    assert code(authority.authenticate(value, "native")) == "granted"
    world.c.execute("UPDATE coverage_sources_sources SET state = 'retired', retired_at = ? WHERE source_id = ?",
                    (world.now, sid))
    assert code(authority.authenticate(value, "native")) == (401, "credential_revoked")


def test_a_disabled_account_s_credentials_are_refused_and_another_accounts_are_not(world, authority):
    a_sid, _, a_value = world.issue("ada", "ka")
    b_sid, _, b_value = world.issue("ben", "kb")
    for who, sid in (("ada", a_sid), ("ben", b_sid)):
        world.do(cs.record_consent, world.accounts[who], sid, NOTICE, world.now)
    world.do(cs.retire_account, world.accounts["ada"], world.now)
    assert code(authority.authenticate(a_value, "native")) == (401, "credential_revoked")
    assert code(authority.authenticate(b_value, "native")) == "granted"
    assert authority.retired_sources() == [a_sid]


def test_an_expired_credential_is_refused_as_unknown(world, authority):
    sid, _, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    world.c.execute("UPDATE coverage_sources_credentials SET expires_at = ?", (world.now + 100,))
    assert code(authority.authenticate(value, "native")) == "granted"
    world.now += 100
    assert code(authority.authenticate(value, "native")) == (401, "unauthenticated")


def test_a_credential_that_the_authority_s_deployment_does_not_own_is_not_a_thing_it_can_see(world):
    # The deployment is the service's own: an empty one is refused when the authority is built.
    with pytest.raises(ValueError):
        CoreAuthority(world.path, "")


# -- fail closed ------------------------------------------------------------------------------------------------------

def test_a_database_that_cannot_be_read_refuses_every_upload_503_and_recovers(tmp_path, world):
    sid, _, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    missing = CoreAuthority(str(tmp_path / "nowhere.sqlite3"), DEPLOYMENT)
    assert code(missing.authenticate(value, "native")) == (503, "storage_unavailable")
    # the core's migrations behind: no view
    behind = tmp_path / "behind.sqlite3"
    sqlite3.connect(behind).close()
    assert code(CoreAuthority(str(behind), DEPLOYMENT).authenticate(value, "native")) == (503, "storage_unavailable")
    a = CoreAuthority(world.path, DEPLOYMENT, clock=lambda: world.now)
    assert code(a.authenticate(value, "native")) == "granted"
    a.close()


def test_the_authority_cannot_write_the_cores_file(world, authority):
    sid, _, value = world.issue()
    authority.authenticate(value, "native")  # opens the connection
    with pytest.raises(sqlite3.Error):
        authority._connect().execute("UPDATE coverage_sources_credentials SET revoked_at = 1, "
                                     "revoked_reason = 'revoked'")


def test_the_view_the_authority_reads_holds_no_value(world):
    _, _, value = world.issue()
    dump = json.dumps(world.c.execute("SELECT * FROM coverage_sources_v_authority").fetchall())
    assert value not in dump and "mcv_" not in dump


# -- through the upload route --------------------------------------------------------------------------------------

def upload(client, value):
    return client.post(PREFIX + "/observations", json={"observations": [ITEM]},
                       headers={"authorization": f"Bearer {value}"})


def test_an_upload_is_accepted_only_while_the_core_s_records_allow_it(world, authority, tmp_path):
    sid, cid, value = world.issue()
    ada = world.accounts["ada"]
    store = Store(str(tmp_path / "store"), clock=lambda: NOW)
    try:
        with TestClient(create_app(store, authority)) as client:
            r = upload(client, value)
            assert (r.status_code, r.json()["code"]) == (403, "consent_required") and store.count_all() == 0
            world.do(cs.record_consent, ada, sid, NOTICE, world.now)
            r = upload(client, value)
            assert r.status_code == 200 and r.json()["accepted"] == 1 and store.count_all() == 1
            world.do(cs.withdraw_consent, ada, sid, {"with_deletion": False}, world.now)
            r = upload(client, value)
            assert (r.status_code, r.json()["code"]) == (403, "consent_withdrawn")
            world.do(cs.record_consent, ada, sid, NOTICE, world.now)
            assert upload(client, value).status_code == 200
            world.do(cs.revoke, ada, sid, cid, world.now)
            r = upload(client, value)
            assert (r.status_code, r.json()["code"]) == (401, "credential_revoked") and store.count_all() == 1
    finally:
        store.close()


def test_an_unreadable_database_is_a_retryable_503_and_stores_nothing(world, tmp_path):
    sid, _, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    store = Store(str(tmp_path / "store"), clock=lambda: NOW)
    try:
        with TestClient(create_app(store, CoreAuthority(str(tmp_path / "nowhere"), DEPLOYMENT))) as client:
            r = upload(client, value)
            assert r.status_code == 503 and r.json()["code"] == "storage_unavailable" and r.json()["retryable"] is True
            assert r.headers["retry-after"] and store.count_all() == 0
    finally:
        store.close()


# -- retirement in the store, and the service's configuration ---------------------------------------------------------

def test_the_sources_the_core_retired_lose_their_records_and_none_is_stored_again(world, authority, tmp_path):
    sid, _, value = world.issue()
    ada = world.accounts["ada"]
    world.do(cs.record_consent, ada, sid, NOTICE, world.now)
    store = Store(str(tmp_path / "store"), clock=lambda: NOW)
    try:
        with TestClient(create_app(store, authority)) as client:
            assert upload(client, value).status_code == 200 and store.count_all() == 1
            assert apply_retirements(store, authority) == 0  # nothing retired yet
            world.do(cs.withdraw_consent, ada, sid, {"with_deletion": True}, world.now)
            assert apply_retirements(store, authority) == 1
            assert store.count_all() == 0 and store.is_retired(sid)
            assert apply_retirements(store, authority) == 0  # once
            assert upload(client, value).status_code == 401
    finally:
        store.close()


def test_the_service_reads_the_core_database_when_it_is_named_and_names_one_authority_only(world, tmp_path):
    cfg = tmp_path / "c.json"
    base = {"store_dir": str(tmp_path / "s"), "maintenance": False}

    def write(extra):
        cfg.write_text(json.dumps({**base, **extra}))
        return str(cfg)
    for extra in ({"core_database": world.path, "authority_file": "x", "deployment_id": "d"},
                  {"core_database": world.path, "authority_file": "x"},
                  {"core_database": world.path}, {"authority_file": "x", "deployment_id": "d"}, {}):
        with pytest.raises(ConfigError):
            read_config(write(extra))
    path = write({"core_database": world.path, "deployment_id": DEPLOYMENT})
    assert read_config(path)["deployment_id"] == DEPLOYMENT
    sid, _, value = world.issue()
    world.do(cs.record_consent, world.accounts["ada"], sid, NOTICE, world.now)
    app = build(path, clock=lambda: NOW)
    assert isinstance(app.state.ingest.authority, CoreAuthority)
    assert app.state.ingest.authority.deployment_id == DEPLOYMENT
    with TestClient(app) as client:
        assert client.get("/healthz").status_code == 200
        assert upload(client, value).status_code == 200
    assert app.state.maintenance is None
    app.state.store.close()
