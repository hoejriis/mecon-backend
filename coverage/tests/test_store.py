"""The store on its own (Issue #353): durability settings, stable dedup and the conflict rule, all-or-nothing
transactions, and the daily files: the index confirmed in its file, the 300 s probe bound, cross-file replacement and
deletion finished by the sweep after a crash, retention as a file delete, and catch-up across files."""
import os
import sqlite3

import pytest

from mecon_coverage.canon import digest
from mecon_coverage.federation import CatchUpError, serve
from mecon_coverage.store import DAY_S, LAYOUT_VERSION, StorageUnavailable, Store

NOW = 1768800000  # 2026-01-19 05:20:00Z
DAY0 = NOW // DAY_S


class Clock:
    def __init__(self, t=NOW):
        self.t = t

    def __call__(self):
        return self.t


def oid(i):
    return "n_" + format(i, "032x")


def rec(i=1, t=None, **kw):
    r = {"observation_id": oid(i), "kind": "tx", "captured_at": (NOW - 60) if t is None else t,
         "position": {"lat": 11.1, "lon": 21.1}, "heard": [], "source_id": "src_aaaa000000000001", "origin": "native",
         "evidence": "coverage"}
    r.update(kw)
    return r


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def path(tmp_path):
    return str(tmp_path / "store")


@pytest.fixture
def store(path, clock):
    s = Store(path, clock=clock)
    yield s
    s.close()


def put(store, *recs):
    with store.transaction() as tx:
        return [tx.store(r) for r in recs]


def reopen(store, path, clock):
    store.close()
    return Store(path, clock=clock)


# ---- durability and dedup in one file -----------------------------------------------------------------------------------

def test_durability_settings_and_layout_version(store):
    put(store, rec())
    for db in (store._open_day(DAY0), store._guards, store._ids):
        assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert db.execute("PRAGMA synchronous").fetchone()[0] == 2  # FULL
        assert db.execute("PRAGMA user_version").fetchone()[0] == LAYOUT_VERSION
    assert os.path.exists(os.path.join(store.path, "days", "2026-01-19.sqlite3"))


def test_a_file_from_newer_code_is_refused(path, clock):
    s = Store(path, clock=clock)
    s._guards.execute(f"PRAGMA user_version={LAYOUT_VERSION + 1}")
    s.close()
    with pytest.raises(RuntimeError):
        Store(path, clock=clock)


def test_reopening_keeps_records(store, path, clock):
    put(store, rec())
    s = reopen(store, path, clock)
    assert s.count_all() == 1 and s.event_count() == 1 and s.current(oid(1))[1] == digest(rec())
    s.close()


def test_same_content_is_a_duplicate_and_appends_no_event(store):
    assert put(store, rec(), rec()) == ["accepted", "duplicate"]
    assert put(store, rec(captured_at=float(NOW - 60))) == ["duplicate"]  # 5.0 is 5
    assert store.count_all() == 1 and store.event_count() == 1 and store.conflicts == 0


@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_a_conflict_keeps_the_smaller_digest_whichever_comes_first(store, order):
    a, b = rec(heard=[]), rec(heard=[{"repeater_id": "4E", "id_bytes": 1}])
    small, pair = min((a, b), key=digest), (a, b)
    assert put(store, pair[order[0]], pair[order[1]]) == ["accepted", "duplicate"]
    assert store.eligible_records() == [small] and store.conflicts == 1
    assert store.event_count() == (2 if pair[order[1]] is small else 1)


def test_a_failed_commit_stores_nothing(store):
    store.faults.commit = True
    with pytest.raises(StorageUnavailable):
        put(store, rec(1), rec(2))
    store.faults.commit = False
    assert store.count_all() == 0 and store.event_count() == 0 and store.conflicts == 0
    assert store._ids.execute("SELECT count(*) FROM ids").fetchone()[0] == 0
    assert put(store, rec(3)) == ["accepted"] and store.event_count() == 1  # the log starts at 1 again


def test_a_failed_begin_is_storage_unavailable(store):
    store.faults.begin = True
    with pytest.raises(StorageUnavailable):
        with store.transaction():
            pytest.fail("the body must not run")


def test_a_locked_day_file_is_storage_unavailable(store):
    put(store, rec(1))
    other = sqlite3.connect(store.day_path(DAY0), isolation_level=None, timeout=0)
    other.execute("BEGIN IMMEDIATE")
    store._open_day(DAY0).execute("PRAGMA busy_timeout=0")
    with pytest.raises(StorageUnavailable):
        put(store, rec(2))
    other.execute("ROLLBACK")
    other.close()


def test_retention_is_capped_and_expired_records_refused(path, clock):
    s = Store(path, clock=clock, retention_days=1000)
    assert s.retention_days == 365
    assert put(s, rec(1, t=NOW - 365 * DAY_S), rec(2, t=NOW - 365 * DAY_S - 1)) == ["accepted", "expired"]
    s.close()


# ---- across day files ----------------------------------------------------------------------------------------------------

def test_each_day_writes_its_own_file_and_dedup_finds_earlier_days(store, clock):
    put(store, rec(1))
    clock.t += DAY_S
    assert put(store, rec(1), rec(2)) == ["duplicate", "accepted"]
    assert store.existing_days() == [DAY0, DAY0 + 1] and store.count_all() == 2


def test_a_stale_index_entry_is_not_trusted(store, clock):
    put(store, rec(1))
    # the index still names day 0, but the row is gone (as after a crash between a delete and its index update)
    store._open_day(DAY0).execute("DELETE FROM observations")
    clock.t += DAY_S
    assert put(store, rec(1)) == ["accepted"]
    assert store.current(oid(1))[0] == DAY0 + 1


def test_an_index_entry_naming_the_wrong_file_falls_back_to_probing(store, clock):
    put(store, rec(1))
    store._ids.execute("UPDATE ids SET day=?", (DAY0 - 5,))  # a file that does not exist
    clock.t += DAY_S
    assert put(store, rec(1)) == ["duplicate"]


def test_a_lost_index_falls_back_to_probing(store, path, clock):
    put(store, rec(1))
    store._ids.execute("DELETE FROM ids")
    clock.t += 3 * DAY_S
    assert put(store, rec(1)) == ["duplicate"]


def test_the_probe_reaches_back_300_seconds_before_captured_at(path):
    # stored at 23:58 on day D with captured_at 00:02 on day D+1, then resent on D+1 with the index lost
    late = (DAY0 + 1) * DAY_S - 120
    c = Clock(late)
    s = Store(path, clock=c)
    assert put(s, rec(1, t=late + 240)) == ["accepted"]
    s._ids.execute("DELETE FROM ids")
    c.t = late + 3600
    assert put(s, rec(1, t=late + 240)) == ["duplicate"]
    assert s.count_all() == 1
    s.close()


def test_a_replacement_in_an_older_file_leaves_one_copy(store, clock):
    a, b = rec(heard=[]), rec(heard=[{"repeater_id": "4E", "id_bytes": 1}])
    big, small = sorted((a, b), key=digest, reverse=True)
    put(store, big)
    clock.t += DAY_S
    assert put(store, small) == ["duplicate"]
    assert store.count_all() == 1 and store.current(oid(1)) == (DAY0 + 1, digest(small), small["captured_at"])
    assert store.pending_count() == 0


def test_an_interrupted_replacement_is_finished_by_the_sweep_and_catch_up_sends_one_copy(store, path, clock):
    a, b = rec(heard=[]), rec(heard=[{"repeater_id": "4E", "id_bytes": 1}])
    big, small = sorted((a, b), key=digest, reverse=True)
    put(store, big)
    clock.t += DAY_S
    store.faults.after_commit = True  # a crash straight after the commit
    put(store, small)
    assert store.count_all() == 2 and store.pending_count() == 1
    page = serve(store, None, 100)  # even before the sweep, only the winner is sent
    assert [e["record"]["heard"] for e in page["events"] if e["type"] == "observation"] == [small["heard"]]
    s = reopen(store, path, clock)
    assert s.count_all() == 1 and s.pending_count() == 0 and s.eligible_records() == [small]
    page = serve(s, None, 100)
    assert [digest(e["record"]) for e in page["events"] if e["type"] == "observation"] == [digest(small)]
    s.close()


def test_a_deletion_removes_the_record_from_whichever_file_holds_it(store, clock):
    put(store, rec(1), rec(2, source_id="src_aaaa000000000009"))
    clock.t += DAY_S
    with store.transaction() as tx:
        assert tx.tombstone(oid(1)) is True
        assert tx.retire("src_aaaa000000000009") is True
    assert store.count_all() == 0 and store.tombstone_count() == 1 and store.retired_count() == 1
    assert put(store, rec(1), rec(3, source_id="src_aaaa000000000009")) == ["tombstoned", "source_retired"]


def test_a_crash_between_the_event_and_the_guard_leaves_peers_able_to_learn_of_it(store, path, clock):
    put(store, rec(1))
    clock.t += DAY_S
    store.faults.after_commit = True
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    assert store.tombstone_count() == 0 and store.pending_count() == 1  # the guard was not written
    s = reopen(store, path, clock)
    assert s.tombstone_count() == 1 and s.count_all() == 0 and s.pending_count() == 0
    assert [e["type"] for e in serve(s, None, 100)["events"]] == ["tombstone"]
    s.close()


def test_a_deletion_in_the_open_transaction_already_guards_the_identifier(store):
    with store.transaction() as tx:
        tx.tombstone(oid(1))
        assert tx.store(rec(1)) == "tombstoned"
        tx.retire("src_aaaa000000000001")
        assert tx.store(rec(2)) == "source_retired"
    assert store.count_all() == 0


def test_a_failed_tombstone_commit_writes_no_guard(store):
    store.faults.commit = True
    with pytest.raises(StorageUnavailable):
        with store.transaction() as tx:
            tx.tombstone(oid(1))
    assert store.tombstone_count() == 0 and store.pending_count() == 0


def test_the_sweep_reads_older_day_files_too(store, path, clock):
    put(store, rec(1))
    store.faults.after_commit = True
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    clock.t += 2 * DAY_S  # restarted two days later: the pending row is in an older file
    s = reopen(store, path, clock)
    assert s.pending_count() == 0 and s.tombstone_count() == 1 and s.count_all() == 0
    s.close()


# ---- retention as a file delete -----------------------------------------------------------------------------------------

def test_a_day_file_goes_once_all_its_records_are_past_retention(path):
    c = Clock()
    s = Store(path, clock=c, retention_days=2)
    put(s, rec(1, t=NOW - 60))
    c.t += DAY_S
    put(s, rec(2, t=c.t - 60))
    c.t = NOW - 60 + 2 * DAY_S  # record 1 is exactly at the edge: still in
    assert s.expire_files() == []
    c.t += 1
    assert s.expire_files() == [DAY0] and s.existing_days() == [DAY0 + 1]
    assert [r["observation_id"] for r in s.eligible_records()] == [oid(2)]
    s.close()


def test_a_day_file_with_a_live_guards_event_is_kept(path):
    c = Clock()
    s = Store(path, clock=c, retention_days=2)
    put(s, rec(1, t=NOW - 60))
    with s.transaction() as tx:
        tx.tombstone(oid(9))
    c.t += 3 * DAY_S  # record 1 expired; the tombstone is kept for retention + 30 days
    assert s.expire_files() == [] and DAY0 in s.existing_days()
    c.t += 30 * DAY_S
    s.prune()
    assert s.expire_files() == [DAY0]
    s.close()


def test_the_processor_seam_keeps_untaken_files(path):
    c = Clock()
    s = Store(path, clock=c, retention_days=1, oldest_untaken_day=lambda: DAY0)
    put(s, rec(1, t=NOW - 60))
    c.t += 5 * DAY_S
    assert s.expire_files() == []
    s.close()


def test_a_cursor_into_a_deleted_file_is_expired_never_skipped(path):
    c = Clock()
    s = Store(path, clock=c, retention_days=2)
    put(s, rec(1, t=NOW - 60), rec(2, t=NOW - 60))
    page = serve(s, None, 1)
    cursor = page["next_cursor"]
    c.t += DAY_S
    put(s, rec(3, t=c.t - 60))
    c.t = NOW + 2 * DAY_S + 60  # day 0's records are past retention, record 3 is not
    assert s.expire_files() == [DAY0]
    with pytest.raises(CatchUpError) as e:
        serve(s, cursor, 10)
    assert e.value.status == 410 and e.value.code == "cursor_expired"
    assert [ev["record"]["observation_id"] for ev in serve(s, None, 10)["events"]] == [oid(3)]
    s.close()


def test_catch_up_runs_across_day_files_in_order(store, clock):
    put(store, rec(1))
    clock.t += DAY_S
    put(store, rec(2))
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    p1 = serve(store, None, 1)
    p2 = serve(store, p1["next_cursor"], 1)
    assert p1["has_more"] and not p2["has_more"]  # a skipped event takes no place in a page
    seen = [e["type"] for p in (p1, p2) for e in p["events"]]
    assert seen == ["observation", "tombstone"]  # record 1 was deleted: its event is skipped, its tombstone is not
    assert [e["log_seq"] for p in (p1, p2) for e in p["events"]] == [2, 3]


def test_compaction_over_several_files_expires_old_cursors(store, path, clock):
    put(store, rec(1))
    clock.t += DAY_S
    put(store, rec(2))
    old = serve(store, None, 1)["next_cursor"]
    with store.transaction() as tx:
        tx.compact()
    with pytest.raises(CatchUpError):
        serve(store, old, 10)
    page = serve(store, None, 10)
    assert page["next_cursor"].startswith("c2.") and len(page["events"]) == 2
    s = reopen(store, path, clock)
    assert s.epoch() == 2 and len(serve(s, None, 10)["events"]) == 2
    s.close()


def test_an_interrupted_compaction_is_finished_by_the_sweep(store, path, clock):
    put(store, rec(1))
    clock.t += DAY_S
    put(store, rec(2))
    store.faults.after_commit = True
    with store.transaction() as tx:
        tx.compact()
    s = reopen(store, path, clock)
    assert s.epoch() == 2 and len(serve(s, None, 10)["events"]) == 2
    s.close()


def test_a_crash_after_a_retirement_commit_is_finished_by_the_sweep(store, path, clock):
    put(store, rec(1), rec(2))
    clock.t += DAY_S
    store.faults.after_commit = True
    with store.transaction() as tx:
        tx.retire("src_aaaa000000000001")
    assert store.retired_count() == 0 and store.pending_count() == 1
    s = reopen(store, path, clock)
    assert s.retired_count() == 1 and s.count_all() == 0 and s.pending_count() == 0
    assert put(s, rec(3)) == ["source_retired"]
    assert [e["type"] for e in serve(s, None, 100)["events"]] == ["source_retired"]
    s.close()
