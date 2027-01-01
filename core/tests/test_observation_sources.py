"""The public observation sources' store (Issue #142, part 1): the schema step, registration with its idempotency,
the list with its health, pause and resume. The routes and the Instance Admin check come in the next part."""
import itertools
import sqlite3

import pytest

from mecon_core import migrations
from mecon_core.observations import api as observations
from mecon_core.operations import api as operations
from mecon_core.observations import sources as s

NOW = 1_000_000


@pytest.fixture
def conn():
    c = sqlite3.connect(":memory:", isolation_level=None)
    migrations.ensure_framework(c)
    migrations.up(c, operations.MODULE)  # the Admin API state's revision and action ids
    migrations.up(c, observations.MODULE)
    yield c
    c.close()


def ids():
    n = itertools.count(1)
    return lambda: f"src-{next(n)}"


def test_a_new_source_is_active_unknown_and_listed_in_registration_order(conn):
    new = ids()
    a = s.create(conn, "u-admin", "k-1", {"name": "Feed A"}, NOW, new)
    s.create(conn, "u-admin", "k-2", {"name": "Feed B"}, NOW, new)
    assert a == {"id": "src-1", "name": "Feed A", "state": "active", "health": "unknown", "last_seen_at": None}
    assert [v["name"] for v in s.list_sources(conn, NOW)["sources"]] == ["Feed A", "Feed B"]


@pytest.mark.parametrize("seen, want", [(NOW - 3600, "ok"), (NOW - 3601, "stale"), (None, "unknown"), (NOW, "ok")])
def test_health_is_stale_only_after_more_than_3600_seconds(seen, want):
    assert s.health("active", seen, NOW) == want


@pytest.mark.parametrize("state", ["paused", "retired"])
def test_a_paused_or_retired_source_is_inactive_whatever_it_last_saw(state):
    assert s.health(state, NOW, NOW) == "inactive"
    assert s.health(state, None, NOW) == "inactive"


def test_a_contact_is_kept_only_with_the_opt_in(conn):
    new = ids()
    kept = s.create(conn, "u", "k-1", {"name": "A", "contact": "ops", "contact_opt_in": True}, NOW, new)
    dropped = s.create(conn, "u", "k-2", {"name": "B", "contact": "ops"}, NOW, new)
    refused_no = s.create(conn, "u", "k-3", {"name": "C", "contact": "ops", "contact_opt_in": False}, NOW, new)
    assert kept["contact"] == "ops"
    assert "contact" not in dropped and "contact" not in refused_no
    assert conn.execute("SELECT count(*) FROM observations_sources WHERE contact IS NOT NULL").fetchone() == (1,)


@pytest.mark.parametrize("body", [{"name": ""}, {"name": "x" * 65}, {"name": 7}, {}, {"name": "A", "extra": 1},
                                  {"name": "A", "contact": "x" * 129, "contact_opt_in": True},
                                  {"name": "A", "contact_opt_in": "yes"}, ["name"]])
def test_an_invalid_request_is_invalid_value_and_stores_nothing(conn, body):
    with pytest.raises(s.Refusal) as e:
        s.create(conn, "u", "k-1", body, NOW, ids())
    assert (e.value.code, e.value.status) == ("invalid_value", 422)
    assert conn.execute("SELECT count(*) FROM observations_sources").fetchone() == (0,)
    assert conn.execute("SELECT count(*) FROM observations_source_keys").fetchone() == (0,)


def test_a_name_of_64_characters_is_allowed():
    assert s.check_create({"name": "x" * 64})["name"] == "x" * 64


@pytest.mark.parametrize("key", [None, "", "k" * 65, 5])
def test_a_missing_or_malformed_key_is_bad_request(conn, key):
    with pytest.raises(s.Refusal) as e:
        s.create(conn, "u", key, {"name": "A"}, NOW, ids())
    assert (e.value.code, e.value.status) == ("bad_request", 400)


def test_a_key_of_64_characters_is_allowed(conn):
    assert s.create(conn, "u", "k" * 64, {"name": "A"}, NOW, ids())["id"] == "src-1"


def test_a_replay_returns_the_first_answer_as_it_was_sent(conn):
    first = s.create(conn, "u", "k-1", {"name": "A"}, NOW, ids())
    s.move(conn, "source.pause", "src-1")
    assert s.create(conn, "u", "k-1", {"name": "A"}, NOW + 10, ids()) == first  # still `active`, as first answered
    assert s.list_sources(conn, NOW)["sources"][0]["state"] == "paused"


@pytest.mark.parametrize("bad", ["", "x" * 65, "src 1", "src/1", "sr\u00e9"])
def test_the_schema_refuses_a_source_id_outside_the_contract_id(conn, bad):
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("INSERT INTO observations_sources (source_id, name, created_at) VALUES (?, 'N', 0)", (bad,))


def test_a_key_replays_for_its_actor_conflicts_on_another_body_and_is_scoped_to_the_actor(conn):
    new = ids()
    first = s.create(conn, "u-admin", "k-4", {"name": "Fresh"}, NOW, new)
    again = s.create(conn, "u-admin", "k-4", {"name": "Fresh"}, NOW + 5, new)
    assert again == first
    with pytest.raises(s.Refusal) as e:
        s.create(conn, "u-admin", "k-4", {"name": "Another"}, NOW, new)
    assert e.value.code == "idempotency_conflict"
    other = s.create(conn, "u-admin2", "k-4", {"name": "Another"}, NOW, new)
    assert other["id"] == "src-2"
    assert conn.execute("SELECT count(*) FROM observations_sources").fetchone() == (2,)


def test_a_name_any_source_holds_is_taken_a_retired_one_included(conn):
    new = ids()
    s.create(conn, "u", "k-1", {"name": "Old"}, NOW, new)
    conn.execute("UPDATE observations_sources SET state = 'retired', retired_at = ?, marker_kept_until = ? "
                 "WHERE source_id = 'src-1'", (NOW, NOW + 86400))
    with pytest.raises(s.Refusal) as e:
        s.create(conn, "u", "k-2", {"name": "Old"}, NOW, new)
    assert (e.value.code, e.value.status) == ("already_exists", 409)
    view = s.list_sources(conn, NOW)["sources"][0]
    assert view["state"] == "retired" and view["health"] == "inactive" and view["marker_kept_until"] == NOW + 86400


def test_pause_and_resume_only_from_the_state_that_allows_it(conn):
    new = ids()
    s.create(conn, "u", "k-1", {"name": "A"}, NOW, new)
    s.create(conn, "u", "k-2", {"name": "B"}, NOW, new)
    assert s.move(conn, "source.pause", "src-1") == "paused"
    assert s.offered(conn) == ["src-2"]  # a paused source is not offered to the capture side
    with pytest.raises(s.Refusal) as e:
        s.move(conn, "source.pause", "src-1")
    assert e.value.code == "invalid_state"
    assert s.move(conn, "source.resume", "src-1") == "active"
    with pytest.raises(s.Refusal) as e:
        s.move(conn, "source.resume", "src-2")
    assert e.value.code == "invalid_state"
    with pytest.raises(s.Refusal) as e:
        s.move(conn, "source.pause", "src-9")
    assert (e.value.code, e.value.status) == ("not_found", 404)
    assert s.offered(conn) == ["src-1", "src-2"]


def test_a_retired_source_cannot_be_resumed_or_changed(conn):
    s.create(conn, "u", "k-1", {"name": "A"}, NOW, ids())
    conn.execute("UPDATE observations_sources SET state = 'retired', retired_at = ?, marker_kept_until = ? "
                 "WHERE source_id = 'src-1'", (NOW, NOW + 1))
    for action in ("source.pause", "source.resume"):
        with pytest.raises(s.Refusal):
            s.move(conn, action, "src-1")
    with pytest.raises(sqlite3.DatabaseError, match="a retired source is final"):
        conn.execute("UPDATE observations_sources SET state = 'active' WHERE source_id = 'src-1'")
    assert s.offered(conn) == []


def test_the_schema_refuses_a_retired_row_without_its_marker_and_a_duplicate_name(conn):
    conn.execute("INSERT INTO observations_sources (source_id, name, created_at) VALUES ('a', 'N', 0)")
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("INSERT INTO observations_sources (source_id, name, created_at) VALUES ('b', 'N', 0)")
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("INSERT INTO observations_sources (source_id, name, state, created_at, retired_at) "
                     "VALUES ('c', 'M', 'retired', 0, 0)")


def test_the_step_goes_down_and_up_again(conn):
    migrations.down(conn, observations.MODULE, 0)
    assert conn.execute("SELECT count(*) FROM sqlite_master WHERE name LIKE 'observations_%'").fetchone() == (0,)
    migrations.up(conn, observations.MODULE)
    assert migrations.current(conn, "observations") == observations.MODULE.head == 3


def test_a_new_registration_writes_one_audit_entry_and_a_replay_or_refusal_writes_none(conn):
    new = ids()
    s.create(conn, "u-admin", "k-1", {"name": "A"}, NOW, new)
    s.create(conn, "u-admin", "k-1", {"name": "A"}, NOW + 1, new)  # a replay
    for key, body in (("k-2", {"name": "A"}), ("k-3", {"name": ""})):  # taken, invalid
        with pytest.raises(s.Refusal):
            s.create(conn, "u-admin", key, body, NOW, new)
    assert s.audit_entries(conn) == [{"id": "aud-1", "at": NOW, "actor_id": "u-admin", "action": "source_created",
                                      "scope": "source", "subject_id": "src-1"}]
    assert operations.admin_rev(conn) == 1  # one change of the Admin API state: the registration, not its replay


def test_an_audit_entry_is_never_changed_or_removed(conn):
    s.create(conn, "u", "k-1", {"name": "A"}, NOW, ids())
    with pytest.raises(sqlite3.DatabaseError, match="never changed"):
        conn.execute("UPDATE observations_audit SET actor_id = 'x'")
    with pytest.raises(sqlite3.DatabaseError, match="never removed"):
        conn.execute("DELETE FROM observations_audit")
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("INSERT INTO observations_audit (at, actor_id, action, scope, subject_id) "
                     "VALUES (0, 'u', 'source_deleted', 'source', 'src-1')")


# ---- runAction on a source (Issue #142, part 2b) ------------------------------------------------------------------

def _two(conn):
    new = ids()
    s.create(conn, "u-admin", "k-1", {"name": "A"}, NOW, new)
    s.create(conn, "u-admin", "k-2", {"name": "B"}, NOW, new)


def test_pause_and_resume_answer_the_action_with_its_audit_entry_revision_and_action_id(conn):
    _two(conn)
    a = s.run_action(conn, "u-admin", "a-1", {"action": "source.pause", "target_id": "src-1"}, NOW + 5)
    assert a == {"action": "source.pause", "action_id": "act-1", "target_id": "src-1", "result": "applied",
                 "audit_id": "aud-3", "admin_rev": 3, "replayed": False}
    b = s.run_action(conn, "u-admin", "a-2", {"action": "source.resume", "target_id": "src-1"}, NOW + 6)
    assert (b["action_id"], b["audit_id"], b["admin_rev"]) == ("act-2", "aud-4", 4)
    assert [(e["action"], e["subject_id"]) for e in s.audit_entries(conn)][2:] == [("source_paused", "src-1"),
                                                                                  ("source_resumed", "src-1")]
    assert s.list_sources(conn, NOW)["sources"][0]["state"] == "active"


def test_a_replay_answers_the_first_answer_marked_replayed_and_does_nothing_again(conn):
    _two(conn)
    first = s.run_action(conn, "u-admin", "a-1", {"action": "source.pause", "target_id": "src-1"}, NOW)
    again = s.run_action(conn, "u-admin", "a-1", {"action": "source.pause", "target_id": "src-1"}, NOW + 9)
    assert again == {**first, "replayed": True}
    assert operations.admin_rev(conn) == first["admin_rev"] and len(s.audit_entries(conn)) == 3
    with pytest.raises(s.Refusal) as e:
        s.run_action(conn, "u-admin", "a-1", {"action": "source.pause", "target_id": "src-2"}, NOW)
    assert e.value.code == "idempotency_conflict"
    other = s.run_action(conn, "u-admin2", "a-1", {"action": "source.pause", "target_id": "src-2"}, NOW)
    assert other["replayed"] is False and other["action_id"] == "act-2"


@pytest.mark.parametrize("key, body, code", [
    (None, {"action": "source.pause", "target_id": "src-1"}, "bad_request"),
    ("k" * 65, {"action": "source.pause", "target_id": "src-1"}, "bad_request"),
    ("a-9", {"action": "source.pause"}, "invalid_value"),
    ("a-9", {"action": "source.pause", "target_id": ""}, "invalid_value"),
    ("a-9", {"action": "source.pause", "target_id": "src-1", "x": 1}, "invalid_value"),
    ("a-9", {"action": "source.retire", "target_id": "src-1"}, "preview_required"),
    ("a-9", {"action": "node.drain", "target_id": "src-1"}, "action_not_applicable"),
    ("a-9", {"action": "source.pause", "target_id": "src-9"}, "not_found"),
    ("a-9", {"action": "source.resume", "target_id": "src-1"}, "invalid_state"),
])
def test_a_refused_action_changes_nothing_and_writes_no_audit_entry_or_key(conn, key, body, code):
    _two(conn)
    rev = operations.admin_rev(conn)
    with pytest.raises(s.Refusal) as e:
        s.run_action(conn, "u-admin", key, body, NOW)
    assert e.value.code == code
    assert operations.admin_rev(conn) == rev and len(s.audit_entries(conn)) == 2
    assert conn.execute("SELECT count(*) FROM observations_action_keys").fetchone() == (0,)
    assert [v["state"] for v in s.list_sources(conn, NOW)["sources"]] == ["active", "active"]


def test_an_audit_entry_naming_an_unknown_source_is_refused(conn):
    conn.execute("PRAGMA foreign_keys=ON")  # as every connection of the core has it (mecon_core.db.connect)
    with pytest.raises(sqlite3.IntegrityError):
        s.audit(conn, NOW, "u", "source_paused", "src-404")


def test_the_admin_revision_and_the_action_number_never_go_down(conn):
    operations.admin_change(conn)
    operations.new_action_id(conn)
    for sql in ("UPDATE operations_admin_state SET admin_rev = 0", "UPDATE operations_admin_state SET last_action = 0",
                "DELETE FROM operations_admin_state"):
        with pytest.raises(sqlite3.DatabaseError):
            conn.execute(sql)
