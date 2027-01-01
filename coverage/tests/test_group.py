"""Group commit (section 4.1): requests close together share one durable write; the first to join wins an
identifier; a failed write fails every request in the group and stores nothing; a bad item fails no other request."""
import asyncio
import selectors

import httpx
import pytest

from mecon_coverage.app import PREFIX, create_app
from mecon_coverage.authority import MemoryAuthority
from mecon_coverage.group import GroupCommitter
from mecon_coverage.store import StorageUnavailable, Store

NOW = 1768800000
CONSENT = {"source_id": "src_1", "granted_by": "u", "granted_at": NOW - 10, "notice_version": "coverage-consent-1",
           "scope": "deployment_storage"}


def item(i, lat=11.1):
    return {"observation_id": f"n_{i:032x}", "kind": "rx", "captured_at": NOW - 60,
            "position": {"lat": lat, "lon": 21.1}, "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5}]}


def rec(i, lat=11.1):
    return {**item(i, lat), "source_id": "src_aaaa000000000001", "origin": "native", "evidence": "coverage"}


@pytest.fixture
def store(tmp_path):
    s = Store(str(tmp_path / "store"), clock=lambda: NOW)
    yield s
    s.close()


def run(coro):
    return asyncio.run(coro)


def test_requests_in_one_group_share_one_write_and_the_first_to_join_wins(store):
    g = GroupCommitter(store, linger_s=0.2)

    async def go():
        return await asyncio.gather(g.submit([rec(1), rec(2)]), g.submit([rec(2), rec(3)]))

    a, b = run(go())
    assert a == ["accepted", "accepted"] and b == ["duplicate", "accepted"]
    assert g.groups_written == 1 and store.count_all() == 3


def test_a_failed_group_write_fails_every_request_and_stores_nothing(store):
    g = GroupCommitter(store, linger_s=0.2)
    store.faults.commit = True

    async def go():
        return await asyncio.gather(g.submit([rec(1)]), g.submit([rec(2)]), return_exceptions=True)

    a, b = run(go())
    assert isinstance(a, StorageUnavailable) and isinstance(b, StorageUnavailable)
    assert store.count_all() == 0 and g.groups_written == 0
    store.faults.commit = False
    assert run(g.submit([rec(1)])) == ["accepted"]


class VirtualTimeLoop(asyncio.SelectorEventLoop):
    """An event loop whose clock moves only when the loop would wait for a timer, and then by exactly that wait. A test
    on it measures what the code waits for, and never how slow the machine is."""

    def __init__(self):
        loop, self.now = self, 0.0

        class Selector(selectors.DefaultSelector):
            def select(self, timeout=None):
                if timeout is None:  # no timer is set: only a real event can wake the loop
                    return super().select(None)
                events = super().select(0)
                if not events:
                    loop.now += max(0.0, timeout)
                return events

        super().__init__(Selector())

    def time(self):
        return self.now


def run_timed(coro):
    """The result of ``coro`` and the seconds it waited, on a virtual clock."""
    with asyncio.Runner(loop_factory=VirtualTimeLoop) as runner:
        return runner.run(coro), runner.get_loop().time()


@pytest.mark.parametrize("linger_s", [0.15, 1.0])
def test_a_request_alone_waits_out_the_linger_and_no_longer(store, linger_s):
    out, waited = run_timed(GroupCommitter(store, linger_s=linger_s).submit([rec(1)]))
    assert out == ["accepted"] and waited == pytest.approx(linger_s)


def test_the_linger_is_bounded_by_one_second(store):
    with pytest.raises(ValueError):
        GroupCommitter(store, linger_s=1.01)


def test_a_full_group_is_written_at_once(store):
    g = GroupCommitter(store, linger_s=1.0, max_items=3)

    async def go():
        return await asyncio.gather(g.submit([rec(1), rec(2)]), g.submit([rec(3), rec(4)]))

    (a, b), waited = run_timed(go())
    assert a == ["accepted"] * 2 and b == ["accepted"] * 2
    assert g.groups_written == 2  # 4 items do not fit in one group of 3
    assert waited == pytest.approx(1.0)  # the second group's linger alone: the first write did not wait


def test_without_a_linger_requests_arriving_during_a_write_share_the_next_one(store):
    g = GroupCommitter(store)
    real = store.transaction
    writes = []

    def slow_transaction():
        writes.append(1)
        return real()

    store.transaction = slow_transaction

    async def go():
        first = asyncio.ensure_future(g.submit([rec(1)]))
        await asyncio.sleep(0)  # the writer has started on the first request
        rest = [asyncio.ensure_future(g.submit([rec(i)])) for i in range(2, 6)]
        return await asyncio.gather(first, *rest)

    out = run(go())
    assert all(o == ["accepted"] for o in out) and store.count_all() == 5
    assert g.groups_written == len(writes) <= 2


@pytest.fixture
def app(store):
    auth = MemoryAuthority("dep", {"tok": {"kind": "native", "source_id": "src_1", "deployment_id": "dep"}},
                           {"src_1": {"source_id": "src_1", "consent_record": CONSENT}})
    return create_app(store, auth, group=GroupCommitter(store, linger_s=0.2))


async def post_all(app, bodies):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        return await asyncio.gather(*[c.post(PREFIX + "/observations", json=b, headers={"authorization": "Bearer tok"})
                                      for b in bodies])


def test_over_http_a_bad_item_fails_no_other_request_in_the_group(app, store):
    bad = {**item(9), "position": {"lat": 0, "lon": 0}}
    r1, r2 = run(post_all(app, [{"observations": [item(1)]}, {"observations": [bad, item(2)]}]))
    assert r1.status_code == 200 and r1.json()["accepted"] == 1
    assert r2.status_code == 200 and r2.json()["rejected"] == 1 and r2.json()["accepted"] == 1
    assert app.state.ingest.group.groups_written == 1 and store.count_all() == 2


def test_over_http_a_failed_group_write_is_503_for_every_request(app, store):
    store.faults.commit = True
    rs = run(post_all(app, [{"observations": [item(1)]}, {"observations": [item(2)]}]))
    assert [r.status_code for r in rs] == [503, 503]
    assert all(r.headers["retry-after"] == "5" and "durable" not in r.json() for r in rs)
    assert store.count_all() == 0


def test_over_http_one_identifier_in_two_requests_of_a_group(app, store):
    r1, r2 = run(post_all(app, [{"observations": [item(7)]}, {"observations": [item(7, lat=11.2)]}]))
    got = sorted([r1.json()["results"][0]["status"], r2.json()["results"][0]["status"]])
    assert got == ["accepted", "duplicate"] and store.count_all() == 1


def test_a_writer_that_fails_leaves_no_request_waiting(store, monkeypatch):
    g = GroupCommitter(store)

    def broken(group):
        raise RuntimeError("writer defect")

    monkeypatch.setattr(g, "_write", broken)

    async def go():
        return await asyncio.wait_for(asyncio.gather(g.submit([rec(1)]), return_exceptions=True), timeout=2)

    (r,) = run(go())
    assert isinstance(r, StorageUnavailable) and store.count_all() == 0


def test_a_group_that_fills_while_lingering_is_written_at_once(store):
    g = GroupCommitter(store, linger_s=1.0, max_items=3)

    async def go():
        first = asyncio.ensure_future(g.submit([rec(1)]))
        await asyncio.sleep(0.05)  # the writer is lingering with 1 of 3 items
        second = asyncio.ensure_future(g.submit([rec(2), rec(3)]))  # now full
        return await asyncio.gather(first, second)

    (a, b), waited = run_timed(go())
    assert a == ["accepted"] and b == ["accepted", "accepted"]
    assert g.groups_written == 1 and waited == pytest.approx(0.05)  # the pause above, and nothing of the linger
