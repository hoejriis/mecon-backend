"""The store on its own: stable dedup, the conflict rule, all-or-nothing transactions, durability settings."""
import sqlite3

import pytest

from mecon_coverage.canon import digest
from mecon_coverage.store import SCHEMA_VERSION, StorageUnavailable, Store

NOW = 1768800000


def rec(oid="n_" + "0" * 31 + "1", **kw):
    r = {"observation_id": oid, "kind": "tx", "captured_at": NOW - 60, "position": {"lat": 11.1, "lon": 21.1},
         "heard": [], "source_id": "src_aaaa000000000001", "origin": "native", "evidence": "coverage"}
    r.update(kw)
    return r


@pytest.fixture
def store(tmp_path):
    s = Store(str(tmp_path / "c.sqlite3"), clock=lambda: NOW)
    yield s
    s.close()


def test_durability_settings_and_schema_version(store):
    db = store._db
    assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    assert db.execute("PRAGMA synchronous").fetchone()[0] == 2  # FULL
    assert db.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION


def test_reopening_keeps_records_and_does_not_migrate_again(tmp_path):
    p = str(tmp_path / "c.sqlite3")
    s = Store(p, clock=lambda: NOW)
    with s.transaction() as tx:
        assert tx.store(rec()) == "accepted"
    s.close()
    s = Store(p, clock=lambda: NOW)
    assert s.count_all() == 1 and s.event_count() == 1
    s.close()


def test_same_content_is_a_duplicate_and_appends_no_event(store):
    with store.transaction() as tx:
        assert tx.store(rec()) == "accepted"
        assert tx.store(rec()) == "duplicate"   # within one request
    with store.transaction() as tx:
        assert tx.store(rec(captured_at=float(NOW - 60))) == "duplicate"  # 5.0 is 5
    assert store.count_all() == 1 and store.event_count() == 1


@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_a_conflict_keeps_the_smaller_digest_whichever_comes_first(store, order):
    a, b = rec(heard=[]), rec(heard=[{"repeater_id": "4E", "id_bytes": 1}])
    small = min((a, b), key=digest)
    pair = (a, b)
    with store.transaction() as tx:
        assert tx.store(pair[order[0]]) == "accepted"
        assert tx.store(pair[order[1]]) == "duplicate"
    assert store.eligible_records() == [small]
    assert store.conflicts == 1
    # an event is appended only when the stored record changed
    assert store.event_count() == (2 if pair[order[1]] is small else 1)


def test_a_failed_commit_stores_nothing(store):
    store.faults.commit = True
    with pytest.raises(StorageUnavailable):
        with store.transaction() as tx:
            assert tx.store(rec()) == "accepted"
            assert tx.store(rec(oid="n_" + "0" * 31 + "2")) == "accepted"
    store.faults.commit = False
    assert store.count_all() == 0 and store.event_count() == 0 and store.conflicts == 0


def test_a_failed_begin_is_storage_unavailable(store):
    store.faults.begin = True
    with pytest.raises(StorageUnavailable):
        with store.transaction():
            pytest.fail("the body must not run")


def test_a_locked_database_is_storage_unavailable(tmp_path):
    p = str(tmp_path / "c.sqlite3")
    s = Store(p, clock=lambda: NOW)
    other = sqlite3.connect(p, isolation_level=None, timeout=0)
    other.execute("BEGIN IMMEDIATE")
    s._db.execute("PRAGMA busy_timeout=0")
    with pytest.raises(StorageUnavailable):
        with s.transaction():
            pass
    other.execute("ROLLBACK")
    other.close()
    s.close()


def test_retention_is_capped_and_expired_records_refused(tmp_path):
    s = Store(str(tmp_path / "c.sqlite3"), clock=lambda: NOW, retention_days=1000)
    assert s.retention_days == 365
    with s.transaction() as tx:
        assert tx.store(rec(captured_at=NOW - 365 * 86400)) == "accepted"
        assert tx.store(rec(oid="n_" + "0" * 31 + "2", captured_at=NOW - 365 * 86400 - 1)) == "expired"
    s.close()
