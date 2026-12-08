"""The retention pass: delete logic, so every edge is pinned from both sides."""
import io
import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest
from helpers import InjectedFault
from test_main import write_config

from mecon_processing.__main__ import main, run_prune
from mecon_processing.config import ConfigError, parse
from mecon_processing.logutil import Log
from mecon_processing.store import PRUNE_BATCH, Store, cutoff_of, first_whole_hour, hour_of

SRC = pathlib.Path(__file__).resolve().parents[1] / "src"
NOW = 1_800_000_000.0  # epoch seconds, a whole second
DAY = 86400


def at(offset_s, ms=0):
    """received_at for NOW + offset seconds."""
    t = NOW + offset_s
    return datetime.fromtimestamp(int(t), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


CUT = at(-90 * DAY)  # the cutoff of a 90-day window at NOW
OLD = at(-90 * DAY, 0)


def rec(cid, received_at, packet="P1", observer="obs-1", source="own-broker", rssi=-90.0, snr=5.0):
    return {"capture_id": cid, "packet_id": packet, "source": source, "observer_key": observer,
            "received_at": received_at, "device_observed_at": None, "rssi": rssi, "snr": snr, "hop_count": 0,
            "route_type": 1}


def fill(store, receptions, packets=None, skipped=(), paths=()):
    """Receptions through the real write path, their packets, and skipped outcomes (capture ids)."""
    with store.batch() as b:
        seen = {}
        for r in receptions:
            seen[r["packet_id"]] = max(seen.get(r["packet_id"], ""), r["received_at"])
        for pid, last in (packets if packets is not None else seen).items():
            b.see_packet(pid, "GRP_TXT", last)
        for r in receptions:
            b.add_reception(r)
            b.add_outcome(r["capture_id"], "reception")
        for cid in skipped:
            b.add_outcome(cid, "skipped", "stub")
        for cid in paths:
            b.add_path(cid, 1, b"\xab")
        b.set_progress(max([r["capture_id"] for r in receptions] + list(skipped) + [0]))


def snapshot(store):
    return {"receptions": store.receptions(), "packets": store.packets(), "outcomes": store.outcomes(),
            "hours": store.hours(), "paths": store.reception_paths(), "progress": store.progress(),
            "retention": store._conn.execute("SELECT * FROM retention").fetchall()}


def count(store, table):
    return store._conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]


@pytest.fixture
def store(tmp_path):
    s = Store(str(tmp_path / "s.sqlite3"))
    yield s
    s.close()


def mixed(store):
    """Old and recent receptions, packets, paths and skipped outcomes, ids 1 to 12."""
    fill(store, [rec(1, at(-91 * DAY), "OLD1"), rec(2, at(-95 * DAY), "OLD1", observer="obs-2"),
                 rec(3, at(-120 * DAY), "OLD2"), rec(4, at(-1 * DAY), "NEW1"), rec(5, at(-2 * DAY), "NEW1"),
                 rec(6, at(-100 * DAY), "SHARED"), rec(7, at(-3 * DAY), "SHARED")],
         skipped=(8, 9, 10), paths=(1, 4))


# ---- the window edge -----------------------------------------------------------------------------------------------


def test_the_cutoff_is_the_window_before_now_to_the_millisecond():
    assert cutoff_of(NOW, 90) == at(-90 * DAY, 0)
    assert cutoff_of(NOW + 0.5, 90) == at(-90 * DAY, 500)
    assert cutoff_of(NOW, 1) == at(-DAY)
    assert cutoff_of(NOW, 90) < cutoff_of(NOW + 1, 90)  # a later now never moves the cutoff back


@pytest.mark.parametrize("days", [0, -1, True, 1.5, "90", None])
def test_a_window_under_one_day_is_refused(days):
    with pytest.raises(ValueError):
        cutoff_of(NOW, days)


def test_exactly_the_window_old_is_kept_one_second_over_goes_one_second_inside_stays(store):
    fill(store, [rec(1, at(-90 * DAY - 1), "P1"), rec(2, at(-90 * DAY), "P2"), rec(3, at(-90 * DAY + 1), "P3"),
                 rec(4, at(-90 * DAY - 1, 999), "P4")])
    got = store.prune(cutoff_of(NOW, 90))
    assert got == {"receptions": 2, "packets": 2, "outcomes": 2, "complete": True}
    assert [r["capture_id"] for r in store.receptions()] == [2, 3]
    assert [p["packet_id"] for p in store.packets()] == ["P2", "P3"]
    # and on the millisecond scale: 1 ms inside is kept, 1 ms over goes
    cut = cutoff_of(NOW, 90)
    fill(store, [rec(9, cut[:-4] + "001Z", "P9"), rec(10, at(-91 * DAY, 999), "P10")])
    assert store.prune(cut)["receptions"] == 1 and [r["capture_id"] for r in store.receptions()] == [2, 3, 9]


def test_the_cutoff_is_read_from_received_at_not_the_device_clock(store):
    r = rec(1, at(-DAY))
    r["device_observed_at"] = 1_000_000_000  # long ago by the device's own clock
    fill(store, [r])
    assert store.prune(cutoff_of(NOW, 90))["receptions"] == 0 and len(store.receptions()) == 1


# ---- what is and is not removed ------------------------------------------------------------------------------------


def test_an_empty_store_is_a_clean_pass(store):
    assert store.prune(cutoff_of(NOW, 90)) == {"receptions": 0, "packets": 0, "outcomes": 0, "complete": True}
    assert store.prune(cutoff_of(NOW, 90), dry_run=True) == {"receptions": 0, "packets": 0, "outcomes": 0, "complete": True}
    assert store.incremental_vacuum() == 0
    assert count(store, "retention") == 0


def test_a_pass_removes_old_receptions_their_paths_and_outcomes_and_nothing_else(store):
    mixed(store)
    got = store.prune(cutoff_of(NOW, 90))
    assert got == {"receptions": 4, "packets": 2, "outcomes": 4, "complete": True}
    assert [r["capture_id"] for r in store.receptions()] == [4, 5, 7]
    assert [p["packet_id"] for p in store.packets()] == ["NEW1", "SHARED"]
    assert [r["capture_id"] for r in store.reception_paths()] == [4]
    # the outcomes of the four deleted receptions went with them; the skipped ones, 8 to 10, are above the highest
    # pruned reception (6) and stay
    assert [o["capture_id"] for o in store.outcomes()] == [4, 5, 7, 8, 9, 10]
    assert store.progress() == 10


def test_a_packet_still_referenced_by_a_reception_in_the_window_is_kept_even_when_it_looks_old(store):
    # SHARED: one old reception, one recent. Its last_seen_at is forced old, the way a damaged or out-of-order
    # store could hold it: the recent reception alone must keep it.
    fill(store, [rec(1, at(-100 * DAY), "SHARED"), rec(2, at(-DAY), "SHARED"), rec(3, at(-100 * DAY), "GONE")],
         packets={"SHARED": at(-100 * DAY), "GONE": at(-100 * DAY)})
    store.prune(cutoff_of(NOW, 90))
    assert [p["packet_id"] for p in store.packets()] == ["SHARED"]
    assert [r["capture_id"] for r in store.receptions()] == [2]


def test_a_packet_seen_again_inside_the_window_is_kept_though_its_receptions_are_old(store):
    # a repeated report moves last_seen_at without adding a reception
    fill(store, [rec(1, at(-100 * DAY), "SEEN")], packets={"SEEN": at(-DAY)})
    store.prune(cutoff_of(NOW, 90))
    assert [p["packet_id"] for p in store.packets()] == ["SEEN"] and store.receptions() == []


def test_hourly_aggregates_and_the_advertisement_tables_are_kept(store):
    mixed(store)
    with store.batch() as b:
        b._c.execute("INSERT INTO adverts (packet_id, public_key, advert_timestamp, signature, first_heard_at, rank)"
                     " VALUES ('OLD1', 'K', 1, 'S', ?, 1)", (at(-91 * DAY),))
        b._c.execute("INSERT INTO advert_hearings VALUES ('K', 'own-broker', 'obs-1', ?)", (at(-91 * DAY),))
    hours_before = store.hours()
    assert any(h["hour"] < hour_of(CUT) for h in hours_before)
    store.prune(cutoff_of(NOW, 90))
    assert store.hours() == hours_before
    assert count(store, "adverts") == 1 and count(store, "advert_hearings") == 1


def test_rebuild_after_a_pass_leaves_the_hours_it_can_no_longer_reproduce(store):
    mixed(store)
    before = store.hours()
    store.prune(cutoff_of(NOW, 90))
    rebuilt = store.rebuild_hours()
    after = store.hours()
    floor = first_whole_hour(store._conn.execute("SELECT pruned_before FROM retention").fetchone()[0])
    assert [h for h in after if h["hour"] < floor] == [h for h in before if h["hour"] < floor]
    assert [h for h in after if h["hour"] >= floor] == rebuilt == [h for h in store.computed_hours() if h["hour"] >= floor]
    assert any(h["hour"] < floor for h in after)  # the old aggregates are still there


def test_rebuild_without_a_pass_still_rebuilds_everything(store):
    mixed(store)
    with store.batch() as b:
        b._c.execute("UPDATE hours SET receptions = 999")
    assert store.rebuild_hours() == store.computed_hours() == store.hours()


def test_the_hour_the_cutoff_falls_in_is_not_rebuilt_from_its_surviving_receptions(store):
    # reception 1 is deleted, reception 2 stays; both are in the same hour, so a rebuild of that hour would undercount
    cut = cutoff_of(NOW + 1830, 90)  # half past the hour
    assert cut[14:] == "30:30.000Z"
    fill(store, [rec(1, at(1830 - 90 * DAY - 1), "A"), rec(2, at(1830 - 90 * DAY), "B")])
    assert store.hours()[0]["receptions"] == 2
    assert store.prune(cut)["receptions"] == 1
    store.rebuild_hours()
    assert store.hours()[0]["receptions"] == 2


def test_outcomes_are_removed_only_below_the_oldest_kept_reception(store):
    # capture ids are not in time order here: capture 1 is recent and is kept; capture 2 is old and goes. The skipped
    # outcome 3 is above the pruned reception but also above the oldest kept one, so it stays. Outcome 1 must stay.
    fill(store, [rec(1, at(-DAY), "A"), rec(2, at(-100 * DAY), "B")], skipped=(3,))
    store.prune(cutoff_of(NOW, 90))
    assert [o["capture_id"] for o in store.outcomes()] == [1, 3]


def test_skipped_outcomes_below_a_pruned_reception_go_with_it(store):
    fill(store, [rec(5, at(-100 * DAY), "A"), rec(9, at(-DAY), "B")], skipped=(1, 2, 3, 7, 12))
    got = store.prune(cutoff_of(NOW, 90))
    # 5 (its reception) and 1, 2, 3 (at or below the highest pruned reception, below the oldest kept one) go;
    # 7 is above the highest pruned reception, so it stays
    assert [o["capture_id"] for o in store.outcomes()] == [7, 9, 12] and got["outcomes"] == 4


def test_the_processor_mark_is_never_touched(store):
    mixed(store)
    p = store.progress()
    store.prune(cutoff_of(NOW, 90))
    assert store.progress() == p


# ---- batches, interruption, dry run --------------------------------------------------------------------------------


def old_set(store, n=5):
    fill(store, [rec(i, at(-100 * DAY + i), f"P{i}") for i in range(1, n + 1)] + [rec(50, at(-DAY), "KEEP")],
         skipped=(60,))


def test_a_batch_never_deletes_more_than_the_bound_per_transaction(store):
    old_set(store, 5)
    seen = []
    store.prune(cutoff_of(NOW, 90), batch=2, fault=lambda: seen.append(count(store, "receptions")))
    # 6 receptions: inside each batch's own transaction 4, 2 then 1 are left (5 old: 2, 2, 1; the sixth is kept),
    # then the empty last receptions batch would be needed only when a batch comes back full
    assert seen[:3] == [4, 2, 1]
    assert [r["capture_id"] for r in store.receptions()] == [50]


def test_the_bound_is_itself_bounded(store):
    for bad in (PRUNE_BATCH + 1, 0, -1):
        with pytest.raises(ValueError):
            store.prune(cutoff_of(NOW, 90), batch=bad)
    assert store.prune(cutoff_of(NOW, 90), batch=PRUNE_BATCH)["complete"]


def test_packets_and_outcomes_are_bounded_too(store):
    old_set(store, 5)
    seen = []
    store.prune(cutoff_of(NOW, 90), batch=2, fault=lambda: seen.append((count(store, "packets"), count(store, "outcomes"))))
    packets_seen = [p for p, _ in seen]
    outcomes_seen = [o for _, o in seen]
    assert packets_seen[3:6] == [4, 2, 1]  # receptions took three transactions, packets begin at the fourth
    assert 0 not in outcomes_seen[:3]


def test_an_interrupted_pass_rolls_back_its_batch_and_a_rerun_gives_the_uninterrupted_result(tmp_path):
    a, b = Store(str(tmp_path / "a.sqlite3")), Store(str(tmp_path / "b.sqlite3"))
    for s in (a, b):
        old_set(s, 7)
    b.prune(cutoff_of(NOW, 90), batch=3)
    calls = []

    def boom():
        calls.append(1)
        if len(calls) == 2:
            raise InjectedFault

    with pytest.raises(InjectedFault):
        a.prune(cutoff_of(NOW, 90), batch=3, fault=boom)
    # one batch of three committed, the second rolled back: a consistent state, not the end state
    assert len(a.receptions()) == 8 - 3 and len(a.reception_paths()) == 0
    assert snapshot(a) != snapshot(b)
    a.prune(cutoff_of(NOW, 90), batch=3)
    assert snapshot(a) == snapshot(b)
    a.prune(cutoff_of(NOW, 90), batch=3)  # and a second rerun changes nothing
    assert snapshot(a) == snapshot(b)
    a.close(), b.close()


def test_a_stop_between_batches_leaves_a_consistent_store_and_a_rerun_finishes(tmp_path):
    a, b = Store(str(tmp_path / "a.sqlite3")), Store(str(tmp_path / "b.sqlite3"))
    for s in (a, b):
        old_set(s, 7)
    b.prune(cutoff_of(NOW, 90), batch=2)
    n = []
    got = a.prune(cutoff_of(NOW, 90), batch=2, stop=lambda: n.append(1) or len(n) > 2)
    assert got["complete"] is False and got["receptions"] == 4
    assert len(a.receptions()) == 8 - 4
    a.prune(cutoff_of(NOW, 90), batch=2)
    assert snapshot(a) == snapshot(b)
    a.close(), b.close()


def test_a_dry_run_deletes_nothing_writes_nothing_and_counts_what_a_pass_would_delete(tmp_path):
    a, b = Store(str(tmp_path / "a.sqlite3")), Store(str(tmp_path / "b.sqlite3"))
    for s in (a, b):
        mixed(s)
    before = snapshot(a)
    plan = a.prune(cutoff_of(NOW, 90), dry_run=True)
    assert snapshot(a) == before and before["retention"] == []
    assert plan == b.prune(cutoff_of(NOW, 90))
    # and a second time, with a retention mark already stored
    plan2 = a.prune(cutoff_of(NOW, 90), dry_run=True)
    assert plan2 == {"receptions": 4, "packets": 2, "outcomes": 4, "complete": True}
    a.close(), b.close()


def test_a_dry_run_counts_the_outcomes_the_real_pass_would_leave_alone(store):
    fill(store, [rec(1, at(-DAY), "A"), rec(2, at(-100 * DAY), "B")], skipped=(3,))
    assert store.prune(cutoff_of(NOW, 90), dry_run=True)["outcomes"] == 1  # reception 2's own outcome, not 1 or 3
    assert store.prune(cutoff_of(NOW, 90))["outcomes"] == 1
    assert [o["capture_id"] for o in store.outcomes()] == [1, 3]


# ---- vacuum --------------------------------------------------------------------------------------------------------


def test_a_new_store_is_incremental_and_gives_freed_pages_back(tmp_path):
    s = Store(str(tmp_path / "v.sqlite3"))
    assert s.auto_vacuum() == 2
    fill(s, [rec(i, at(-100 * DAY + i), f"P{i}") for i in range(1, 3001)])
    s._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    pages = s._conn.execute("PRAGMA page_count").fetchone()[0]
    s.prune(cutoff_of(NOW, 90))
    assert s.free_pages() > 0
    freed = s.incremental_vacuum(pages=50)
    s._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    assert freed > 0 and s.free_pages() == 0
    assert s._conn.execute("PRAGMA page_count").fetchone()[0] < pages // 2
    s.close()


def test_an_existing_store_keeps_its_mode_and_the_pass_still_works(tmp_path):
    p = str(tmp_path / "old.sqlite3")
    c = sqlite3.connect(p)
    c.execute("PRAGMA auto_vacuum=NONE")
    c.execute("CREATE TABLE legacy (x)")
    c.commit()
    c.close()
    s = Store(p)
    assert s.auto_vacuum() == 0
    mixed(s)
    assert s.prune(cutoff_of(NOW, 90))["receptions"] == 4
    assert s.incremental_vacuum() == 0
    log = io.StringIO()
    run_prune(s, 90, log=Log(stream=log), now=lambda: NOW)
    assert "auto_vacuum_off" in log.getvalue()
    s.close()


# ---- configuration, logging, command line, service -----------------------------------------------------------------

GOOD = {"archive": {"path": "/a"}, "store": {"path": "/s"}, "sources": {"own-broker": {"adapter": "observer_envelope"}}}


def test_the_window_defaults_to_ninety_days_and_a_window_under_a_day_is_refused():
    cfg = parse(GOOD)
    assert (cfg.retention_days, cfg.prune_interval_s) == (90, 3600.0)
    assert parse({**GOOD, "retention": {"days": 1, "interval_s": 60}}).retention_days == 1
    for bad in (0, -5, 1.5, "90", True):
        with pytest.raises(ConfigError, match="retention.days"):
            parse({**GOOD, "retention": {"days": bad}})
    for bad in (59, 86401, "x"):
        with pytest.raises(ConfigError, match="retention.interval_s"):
            parse({**GOOD, "retention": {"interval_s": bad}})
    with pytest.raises(ConfigError, match="unknown setting retention.keep"):
        parse({**GOOD, "retention": {"keep": 1}})


def test_a_pass_logs_counts_and_never_row_contents(store):
    mixed(store)
    out = io.StringIO()
    run_prune(store, 90, log=Log(stream=out), now=lambda: NOW)
    lines = [json.loads(x) for x in out.getvalue().splitlines()]
    done = [x for x in lines if x["event"] == "prune_done"][0]
    assert (done["receptions"], done["packets"], done["outcomes"], done["window_days"]) == (4, 2, 4, 90)
    for needle in ("OLD1", "OLD2", "SHARED", "obs-1", "own-broker"):
        assert needle not in out.getvalue()


def seed_store_file(tmp_path):
    s = Store(str(tmp_path / "out.sqlite3"))
    now = time.time()
    old = datetime.fromtimestamp(now - 100 * DAY, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    new = datetime.fromtimestamp(now - 1 * DAY, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    fill(s, [rec(1, old, "A"), rec(2, new, "B")])
    s.close()


def test_the_command_line_dry_run_prints_counts_and_changes_nothing_then_prune_deletes(tmp_path, capsys):
    seed_store_file(tmp_path)
    cfg = write_config(tmp_path)
    assert main(["--config", cfg, "--prune", "--dry-run"]) == 0
    assert "would delete: receptions 1, packets 1, outcomes 1" in capsys.readouterr().out
    s = Store(str(tmp_path / "out.sqlite3"))
    assert len(s.receptions()) == 2
    s.close()
    assert main(["--config", cfg, "--prune"]) == 0
    assert "deleted: receptions 1, packets 1, outcomes 1" in capsys.readouterr().out
    s = Store(str(tmp_path / "out.sqlite3"))
    assert [r["capture_id"] for r in s.receptions()] == [2]
    s.close()
    assert main(["--config", cfg, "--prune"]) == 0  # nothing left: a second pass deletes nothing
    assert "deleted: receptions 0, packets 0, outcomes 0" in capsys.readouterr().out


def test_dry_run_alone_and_prune_without_a_store_are_refused(tmp_path, capsys):
    with pytest.raises(SystemExit):
        main(["--config", write_config(tmp_path), "--dry-run"])
    assert main(["--config", write_config(tmp_path), "--prune"]) == 2
    assert not (tmp_path / "out.sqlite3").exists()


def test_the_service_runs_a_pass_on_its_schedule(tmp_path):
    from test_archive_e2e import make_archive
    make_archive(tmp_path / "archive.sqlite3")
    seed_store_file(tmp_path)
    cfg = write_config(tmp_path)
    env = dict(os.environ, PYTHONPATH=str(SRC), PYTHONDONTWRITEBYTECODE="1")
    proc = subprocess.Popen([sys.executable, "-m", "mecon_processing", "--config", cfg], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        deadline = time.time() + 15
        got = None
        while time.time() < deadline:
            c = sqlite3.connect(str(tmp_path / "out.sqlite3"), timeout=5)
            try:
                got = c.execute("SELECT capture_id FROM receptions WHERE capture_id IN (1, 2)").fetchall()
            finally:
                c.close()
            if got == [(2,)]:
                break
            time.sleep(0.1)
        assert got == [(2,)]
        proc.terminate()
        assert proc.wait(timeout=10) == 0
        assert '"event":"prune_done"' in proc.stderr.read().decode()
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.stdout.close()
        proc.stderr.close()


# ---- marks, paths, packet edge, vacuum after a pass ---------------------------------------------------------------


def test_the_retention_marks_only_ever_rise(store):
    fill(store, [rec(5, at(-100 * DAY), "A")])
    store.prune(cutoff_of(NOW, 90))
    mark = store._conn.execute("SELECT pruned_before, pruned_capture_id FROM retention").fetchone()
    fill(store, [rec(2, at(-120 * DAY), "B")])  # a late, older capture of lower id
    store.prune(cutoff_of(NOW, 90))
    assert store._conn.execute("SELECT pruned_before, pruned_capture_id FROM retention").fetchone() == mark


def test_a_reception_s_path_goes_with_it_and_a_kept_one_stays(store):
    fill(store, [rec(1, at(-100 * DAY), "A"), rec(2, at(-DAY), "B")], paths=(1, 2))
    store.prune(cutoff_of(NOW, 90))
    assert [p["capture_id"] for p in store.reception_paths()] == [2]


def test_a_packet_exactly_the_window_old_is_kept_one_second_over_goes(store):
    with store.batch() as b:
        b.see_packet("EDGE", "GRP_TXT", at(-90 * DAY))
        b.see_packet("OVER", "GRP_TXT", at(-90 * DAY - 1))
        b.see_packet("IN", "GRP_TXT", at(-90 * DAY + 1))
    assert store.prune(cutoff_of(NOW, 90), dry_run=True)["packets"] == 1
    assert store.prune(cutoff_of(NOW, 90))["packets"] == 1
    assert [p["packet_id"] for p in store.packets()] == ["EDGE", "IN"]


def test_the_service_pass_gives_freed_pages_back(tmp_path):
    s = Store(str(tmp_path / "v.sqlite3"))
    fill(s, [rec(i, at(-100 * DAY + i), f"P{i}") for i in range(1, 2001)])
    out = run_prune(s, 90, now=lambda: NOW)
    assert out["receptions"] == 2000 and out["vacuumed_pages"] > 0 and s.free_pages() == 0
    s.close()


def test_the_skipped_outcomes_are_deleted_in_bounded_batches_too(store):
    fill(store, [rec(10, at(-100 * DAY), "A"), rec(11, at(-DAY), "B")], skipped=tuple(range(1, 8)))
    seen = []
    got = store.prune(cutoff_of(NOW, 90), batch=2, fault=lambda: seen.append(count(store, "outcomes")))
    assert got["outcomes"] == 8  # reception 10's own and the skipped 1 to 7
    # after the receptions phase 8 outcomes are left (1 to 7 and 11); 7 of them go in 4 batches of at most 2
    assert seen[-4:] == [6, 4, 2, 1]
    assert [o["capture_id"] for o in store.outcomes()] == [11]
