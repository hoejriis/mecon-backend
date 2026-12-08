"""Scheduled store work (README section 7.7): a follow-up that fails with a database error is tried again before the
next commit and by every maintenance pass, and guards its identifier or source in every file until it succeeds;
guards are pruned before expired files go, never before their records have expired; compaction is rare."""
import asyncio
import logging
import sqlite3

import pytest
from starlette.testclient import TestClient

from mecon_coverage.app import create_app
from mecon_coverage.authority import MemoryAuthority
from mecon_coverage.canon import digest
from mecon_coverage.federation import CatchUpError, serve
from mecon_coverage.maintenance import Maintenance
from mecon_coverage.store import DAY_S, Faults, Store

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


# ---- a follow-up that fails without a crash ------------------------------------------------------------------------------

def test_a_failed_tombstone_follow_up_still_guards_after_the_day_rolls_over(store, clock):
    put(store, rec(1))
    store.faults.follow_up = True
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    assert store.tombstone_count() == 0 and store.pending_count() == 1 and store.count_all() == 1
    clock.t += DAY_S  # the pending row is now in an older file than the open transaction's
    assert put(store, rec(1)) == ["tombstoned"]
    assert put(store, rec(1, heard=[{"repeater_id": "4E", "id_bytes": 1}])) == ["tombstoned"]
    store.faults.follow_up = False
    assert put(store, rec(2)) == ["accepted"]  # a commit first finishes what is unfinished
    assert store.tombstone_count() == 1 and store.pending_count() == 0 and store.count_all() == 1
    assert put(store, rec(1)) == ["tombstoned"]


def test_a_failed_retirement_follow_up_still_guards_after_the_day_rolls_over(store, clock):
    put(store, rec(1))
    store.faults.follow_up = True
    with store.transaction() as tx:
        tx.retire("src_aaaa000000000001")
    clock.t += DAY_S
    assert put(store, rec(5)) == ["source_retired"]
    store.faults.follow_up = False
    assert Maintenance(store).run_once()["unfinished"] == 0
    assert store.retired_count() == 1 and store.count_all() == 0 and store.pending_count() == 0


def test_a_maintenance_pass_finishes_a_failed_follow_up_without_any_upload(store):
    put(store, rec(1))
    store.faults.follow_up = True
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    m = Maintenance(store)
    assert m.run_once()["unfinished"] == 1 and store.count_all() == 1
    store.faults.follow_up = False
    assert m.run_once()["unfinished"] == 0
    assert store.count_all() == 0 and store.tombstone_count() == 1 and store.pending_count() == 0


def test_a_follow_up_that_fails_in_the_startup_sweep_still_guards(path, clock):
    s = Store(path, clock=clock)
    put(s, rec(1))
    s.faults.after_commit = True  # a crash after the commit
    with s.transaction() as tx:
        tx.tombstone(oid(1))
    s.close()
    clock.t += DAY_S
    s = Store(path, clock=clock, faults=Faults(follow_up=True))  # and the sweep's attempt fails too
    assert s.pending_count() == 1 and s.tombstone_count() == 0
    assert put(s, rec(1)) == ["tombstoned"]
    s.faults.follow_up = False
    Maintenance(s).run_once()
    assert s.pending_count() == 0 and s.tombstone_count() == 1 and s.count_all() == 0
    s.close()


def test_a_failed_replacement_follow_up_sends_one_copy_and_is_finished_later(store, clock):
    a, b = rec(heard=[]), rec(heard=[{"repeater_id": "4E", "id_bytes": 1}])
    big, small = sorted((a, b), key=digest, reverse=True)
    put(store, big)
    clock.t += DAY_S
    store.faults.follow_up = True
    put(store, small)
    assert store.count_all() == 2
    sent = [digest(e["record"]) for e in serve(store, None, 100)["events"] if e["type"] == "observation"]
    assert sent == [digest(small)]
    clock.t += DAY_S
    assert put(store, big) == ["duplicate"]  # still the smaller digest that holds
    store.faults.follow_up = False
    Maintenance(store).run_once()
    assert store.count_all() == 1 and store.eligible_records() == [small] and store.pending_count() == 0


# ---- pruning and retention, in order -------------------------------------------------------------------------------------

def test_a_tombstone_is_pruned_only_once_its_record_would_be_refused_as_expired(path):
    c = Clock()
    s = Store(path, clock=c, retention_days=3)
    m = Maintenance(s)
    put(s, rec(1, t=NOW - 60))
    with s.transaction() as tx:
        tx.tombstone(oid(1))
    answers = []
    for _ in range(80):  # 40 days, past retention plus 30
        c.t += DAY_S // 2
        m.run_once()
        with s.transaction() as tx:
            answers.append((s.tombstone_count(), tx.store(rec(1, t=NOW - 60))))
    assert all(a in ("tombstoned", "expired") for _, a in answers)
    assert all(a == "expired" for n, a in answers if n == 0)  # never accepted once the tombstone is gone
    assert answers[0] == (1, "tombstoned") and answers[-1][0] == 0
    s.close()


def test_a_pass_prunes_before_it_expires_files(path):
    c = Clock()
    s = Store(path, clock=c, retention_days=2)
    put(s, rec(1, t=NOW - 60))
    with s.transaction() as tx:
        tx.tombstone(oid(9))  # its event keeps day 0's file while the tombstone is kept
    c.t += 3 * DAY_S
    put(s, rec(2, t=c.t - 60))
    assert Maintenance(s).run_once()["expired_days"] == []
    c.t = NOW + (2 + 30) * DAY_S + 1  # the tombstone is past retention plus 30 days
    put(s, rec(3, t=c.t - 60))
    out = Maintenance(s).run_once()
    assert s.tombstone_count() == 0 and DAY0 in out["expired_days"]  # forgotten and deleted in one pass
    s.close()


# ---- compaction ----------------------------------------------------------------------------------------------------------

def test_a_small_log_is_not_compacted_however_dead(store):
    put(store, *[rec(i) for i in range(1, 4)])
    for i in range(1, 4):
        with store.transaction() as tx:
            tx.tombstone(oid(i))
    put(store, *[rec(i) for i in range(4, 10)])
    for i in range(4, 10):
        with store.transaction() as tx:
            tx.tombstone(oid(i))
    assert Maintenance(store, compact_min_events=19, compact_dead_share=0.1).should_compact() is False  # 18 events
    assert Maintenance(store, compact_min_events=18, compact_dead_share=0.1).should_compact() is True


def test_a_mostly_live_log_is_not_compacted(store):
    put(store, *[rec(i) for i in range(1, 7)])
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    m = Maintenance(store, compact_min_events=4)
    assert m.run_once()["compacted"] is False and store.epoch() == 1  # 7 events, 6 live


def test_a_mostly_dead_log_is_compacted_and_old_cursors_expire(store):
    put(store, *[rec(i) for i in range(1, 7)])
    old = serve(store, None, 1)["next_cursor"]
    for i in range(1, 6):
        put(store, rec(i, heard=[{"repeater_id": format(i, "02X"), "id_bytes": 1}]))  # conflicts: dead events
        with store.transaction() as tx:
            tx.tombstone(oid(i))
    m = Maintenance(store, compact_min_events=4, compact_dead_share=0.5)
    assert m.should_compact() is True
    assert m.run_once()["compacted"] is True and store.epoch() == 2
    with pytest.raises(CatchUpError):
        serve(store, old, 10)
    assert store.event_count() == store.live_count() == 6  # one record and five tombstones
    assert m.should_compact() is False


def test_a_compaction_whose_follow_up_fails_is_finished_before_the_next_commit(store, clock):
    put(store, rec(1))
    clock.t += DAY_S
    put(store, rec(2))
    store.faults.follow_up = True
    with store.transaction() as tx:
        tx.compact()
    assert store.epoch() == 1
    store.faults.follow_up = False
    put(store, rec(3))
    assert store.epoch() == 2
    assert sorted(e["record"]["observation_id"] for e in serve(store, None, 10)["events"]) == [oid(1), oid(2), oid(3)]


# ---- on a schedule -------------------------------------------------------------------------------------------------------

AUTH = MemoryAuthority("dep", {}, {})


def test_the_app_runs_passes_while_it_runs_and_stops_them_on_shutdown(store):
    m = Maintenance(store, interval_s=0.02)
    with TestClient(create_app(store, AUTH, maintenance=m)):
        for _ in range(200):
            if m.passes >= 2:
                break
            asyncio.run(asyncio.sleep(0.01))
    assert m.passes >= 2
    after = m.passes
    asyncio.run(asyncio.sleep(0.1))
    assert m.passes == after  # cancelled with the app


def test_without_maintenance_the_app_schedules_nothing(store):
    with TestClient(create_app(store, AUTH)) as c:
        assert c.app.state.maintenance is None


def test_a_failed_pass_is_logged_and_the_next_one_runs(store, monkeypatch, caplog):
    m = Maintenance(store, interval_s=0.01)
    real, calls = store.prune, []

    def flaky():
        calls.append(1)
        if len(calls) == 1:
            raise sqlite3.OperationalError("injected: disk I/O error")
        real()

    monkeypatch.setattr(store, "prune", flaky)

    async def go():
        task = asyncio.create_task(m.run())
        while m.passes < 1:
            await asyncio.sleep(0.005)
        task.cancel()

    with caplog.at_level(logging.WARNING):
        asyncio.run(asyncio.wait_for(go(), timeout=5))
    assert len(calls) >= 2 and m.passes >= 1 and m.failed_passes == 1
    assert "maintenance pass failed (OperationalError)" in caplog.text


def test_a_pass_that_fails_with_any_error_does_not_end_the_schedule(store, monkeypatch, caplog):
    put(store, rec(1))
    store.faults.follow_up = True
    with store.transaction() as tx:
        tx.tombstone(oid(1))
    store.faults.follow_up = False  # the next attempt can succeed, and no commit comes to make it
    m = Maintenance(store, interval_s=0.01)
    real, calls = store.finish_pending, []

    def broken():
        calls.append(1)
        if len(calls) == 1:
            raise KeyError("a defect, not a database error")
        return real()

    monkeypatch.setattr(store, "finish_pending", broken)

    async def go():
        task = asyncio.create_task(m.run())
        while m.passes < 1:
            await asyncio.sleep(0.005)
        task.cancel()

    with caplog.at_level(logging.WARNING):
        asyncio.run(asyncio.wait_for(go(), timeout=5))
    assert m.failed_passes == 1 and m.passes >= 1
    assert "maintenance pass failed (KeyError)" in caplog.text
    assert store.tombstone_count() == 1 and store.count_all() == 0 and store.pending_count() == 0
