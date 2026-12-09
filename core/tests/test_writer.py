"""One writer per file: jobs in order, each in its own transaction, answered after the commit; a full queue refuses
at once with CoreUnavailable."""
import asyncio
import sqlite3
import threading

import pytest

from mecon_core.db import connect
from mecon_core.errors import CoreUnavailable
from mecon_core.writer import Writer


@pytest.fixture
def writer(tmp_path):
    path = str(tmp_path / "w.sqlite3")
    c = connect(path)
    c.execute("CREATE TABLE t (i INTEGER PRIMARY KEY)")
    c.close()
    w = Writer("w", path, bound=3, busy_timeout_ms=1000)
    w.start()
    yield w, path
    w.stop()


def blocker(w):
    """Hold the writer thread inside a job until released."""
    entered, release = threading.Event(), threading.Event()

    def job(conn):
        entered.set()
        release.wait(10)
    fut = w.submit(job)
    assert entered.wait(5)
    return release, fut


def test_jobs_run_in_order_and_answer_after_the_commit(writer):
    w, path = writer
    for i in range(1, 6):
        assert w.call(lambda c, i=i: c.execute("INSERT INTO t VALUES (?)", (i,)).rowcount) == 1
        other = sqlite3.connect(path)  # a commit is visible to another connection when the answer comes
        assert other.execute("SELECT max(i) FROM t").fetchone()[0] == i
        other.close()


def test_a_failing_job_rolls_back_and_raises(writer):
    w, path = writer

    def job(conn):
        conn.execute("INSERT INTO t VALUES (1)")
        raise ValueError("no")
    with pytest.raises(ValueError):
        w.call(job)
    assert w.call(lambda c: c.execute("SELECT count(*) FROM t").fetchone()[0]) == 0


def test_a_full_queue_refuses_at_once(writer):
    w, _ = writer
    release, first = blocker(w)
    queued = [w.submit(lambda c, i=i: c.execute("INSERT INTO t VALUES (?)", (i,))) for i in range(1, 4)]
    assert w.depth() == 3
    with pytest.raises(CoreUnavailable, match="queue is full"):
        w.submit(lambda c: c.execute("INSERT INTO t VALUES (99)"))
    release.set()
    first.result(5)
    for f in queued:
        f.result(5)
    assert w.call(lambda c: [r[0] for r in c.execute("SELECT i FROM t ORDER BY i")]) == [1, 2, 3]  # 99 never ran
    w.submit(lambda c: None).result(5)  # room again


def test_the_async_path_refuses_the_same_way(writer):
    w, _ = writer
    release, first = blocker(w)
    for _ in range(3):
        w.submit(lambda c: None)

    async def go():
        with pytest.raises(CoreUnavailable):
            await w.run(lambda c: None)
    asyncio.run(go())
    release.set()


def test_stop_drains_then_refuses(writer):
    w, _ = writer
    release, first = blocker(w)
    futs = [w.submit(lambda c, i=i: c.execute("INSERT INTO t VALUES (?)", (i,))) for i in range(1, 4)]
    t = threading.Thread(target=w.stop)
    t.start()
    release.set()
    t.join(10)
    assert all(f.done() and f.exception() is None for f in futs)
    with pytest.raises(CoreUnavailable, match="not running"):
        w.submit(lambda c: None)


def test_a_writer_is_bounded():
    with pytest.raises(ValueError):
        Writer("w", "x", bound=0, busy_timeout_ms=0)
