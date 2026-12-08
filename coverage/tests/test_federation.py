"""Catch-up beyond the contract's cases: the v1 to v2 migration, pages applied whole or not at all, malformed pages,
the parameters, and catch-up only for a peer of this Deployment."""
import sqlite3

import pytest
from starlette.testclient import TestClient

from mecon_coverage.app import PREFIX, create_app
from mecon_coverage.authority import MemoryAuthority
from mecon_coverage.federation import pull
from mecon_coverage.store import _SCHEMA_V1, StorageUnavailable, Store

NOW = 1768800000


def rec(i, src="src_aaaa000000000001"):
    return {"observation_id": f"n_{i:032x}", "kind": "tx", "captured_at": NOW - 60,
            "position": {"lat": 11.1, "lon": 21.1}, "heard": [], "source_id": src, "origin": "native",
            "evidence": "coverage"}


@pytest.fixture
def pair(tmp_path):
    a = Store(str(tmp_path / "a.sqlite3"), clock=lambda: NOW)
    b = Store(str(tmp_path / "b.sqlite3"), clock=lambda: NOW)
    creds = {"peer": {"kind": "peer", "deployment_id": "dep"},
             "peer-other": {"kind": "peer", "deployment_id": "dep-b"},
             "peer-nodep": {"kind": "peer"},
             "native": {"kind": "native", "source_id": "src_aaaa000000000001", "deployment_id": "dep"}}
    client = TestClient(create_app(a, MemoryAuthority("dep", creds, {})))
    yield a, b, client
    client.close()
    a.close()
    b.close()


def fetcher(client, token="peer"):
    def fetch(cursor, limit):
        params = {"limit": str(limit), **({"after": cursor} if cursor else {})}
        r = client.get(PREFIX + "/federation/events", params=params, headers={"authorization": f"Bearer {token}"})
        return r.status_code, r.json()
    return fetch


def test_a_version_1_store_migrates_to_2_and_keeps_its_records(tmp_path):
    p = str(tmp_path / "v1.sqlite3")
    db = sqlite3.connect(p, isolation_level=None)
    for stmt in _SCHEMA_V1.split(";"):
        if stmt.strip():
            db.execute(stmt)
    db.execute("INSERT INTO observations VALUES ('n_" + "0" * 31 + "1', 'src_aaaa000000000001', 1, 'd', '{}')")
    db.execute("PRAGMA user_version=1")
    db.close()
    s = Store(p, clock=lambda: NOW)
    assert s._db.execute("PRAGMA user_version").fetchone()[0] == 2
    assert s.count_all() == 1 and s.epoch() == 1
    s.close()


@pytest.mark.parametrize("token, status, code", [("peer-other", 401, "unauthenticated"),
                                                 ("peer-nodep", 401, "unauthenticated"),
                                                 ("native", 403, "wrong_credential_kind"),
                                                 ("nobody", 401, "unauthenticated")])
def test_catch_up_is_only_for_a_peer_of_this_deployment(pair, token, status, code):
    a, _, client = pair
    with a.transaction() as tx:
        tx.store(rec(1))
    r = client.get(PREFIX + "/federation/events", headers={"authorization": f"Bearer {token}"})
    assert r.status_code == status and r.json()["code"] == code and "events" not in r.json()


def test_no_credential_reads_nothing(pair):
    _, _, client = pair
    r = client.get(PREFIX + "/federation/events")
    assert r.status_code == 401


@pytest.mark.parametrize("query, code", [("limit=abc", "bad_request"), ("limit=-1", "bad_request"),
                                         ("limit=1.5", "bad_request"), ("limit=", "bad_request"),
                                         ("after=c1.1" + "0" * 70, "bad_cursor"), ("after=c%D9%A1.1", "bad_cursor"),
                                         ("after=c1.1%0A", "bad_cursor")])
def test_parameters_that_are_not_well_formed_are_400(pair, query, code):
    _, _, client = pair
    r = client.get(PREFIX + "/federation/events?" + query, headers={"authorization": "Bearer peer"})
    assert r.status_code == 400 and r.json()["code"] == code


def test_a_page_whose_commit_fails_is_not_applied_and_the_cursor_stays(pair):
    a, b, client = pair
    with a.transaction() as tx:
        for i in range(1, 4):
            tx.store(rec(i))
    b.faults.commit = True
    with pytest.raises(StorageUnavailable):
        pull(b, fetcher(client), "a", limit=2)
    assert b.count_all() == 0 and b.get_meta("cursor:a") is None
    b.faults.commit = False
    assert pull(b, fetcher(client), "a", limit=2) == {"pages": 2, "done": True}
    assert b.count_all() == 3 and b.get_meta("cursor:a") == "c1.3"


@pytest.mark.parametrize("page", [
    {"events": [{"log_seq": 1, "type": "observation", "record": {"observation_id": "x"}}], "next_cursor": "c1.1", "has_more": False},
    {"events": [{"log_seq": 1, "type": "nonsense"}], "next_cursor": "c1.1", "has_more": False},
    {"events": [], "next_cursor": "later", "has_more": False},
    {"events": "no", "next_cursor": "c1.1", "has_more": False},
    [],
])
def test_a_malformed_page_applies_nothing(pair, page):
    _, b, _ = pair
    good = {"log_seq": 1, "type": "tombstone", "observation_id": "n_" + "0" * 31 + "9"}
    if isinstance(page, dict) and isinstance(page.get("events"), list):
        page = {**page, "events": [good] + page["events"]}
    r = pull(b, lambda c, n: (200, page), "a")
    assert r["error"]["code"] == "bad_page" and r["pages"] == 0
    assert b.tombstone_count() == 0 and b.get_meta("cursor:a") is None


def test_a_tombstone_that_arrives_before_the_record_keeps_it_out(pair):
    a, b, client = pair
    with b.transaction() as tx:
        tx.tombstone(rec(1)["observation_id"])
    with a.transaction() as tx:
        tx.store(rec(1))
    assert pull(b, fetcher(client), "a") == {"pages": 1, "done": True}
    assert b.count_all() == 0 and b.tombstone_count() == 1


def test_a_retired_source_does_not_come_back_through_catch_up(pair):
    a, b, client = pair
    with a.transaction() as tx:
        tx.store(rec(1))
        tx.store(rec(2, src="src_aaaa000000000009"))
    with b.transaction() as tx:
        tx.retire("src_aaaa000000000009")
    pull(b, fetcher(client), "a")
    assert [r["observation_id"] for r in b.eligible_records()] == [rec(1)["observation_id"]] and b.count_all() == 1
    with a.transaction() as tx:
        tx.retire("src_aaaa000000000009")
    r = client.get(PREFIX + "/federation/events", headers={"authorization": "Bearer peer"}).json()
    assert [e["type"] for e in r["events"]] == ["observation", "source_retired"]
    assert all(e.get("record", {}).get("source_id") != "src_aaaa000000000009" for e in r["events"])


def test_storage_that_cannot_be_read_is_503(pair, monkeypatch):
    a, _, client = pair

    def broken():
        raise StorageUnavailable("injected")

    monkeypatch.setattr(a, "snapshot", broken)
    r = client.get(PREFIX + "/federation/events", headers={"authorization": "Bearer peer"})
    assert r.status_code == 503 and r.headers["retry-after"] == "5" and r.json()["retryable"] is True


def test_a_peer_whose_cursor_never_moves_is_left_not_read_for_ever(pair):
    _, b, _ = pair
    page = {"events": [], "next_cursor": "c1.0", "has_more": True}
    r = pull(b, lambda c, n: (200, page), "a")
    assert r["error"]["code"] == "bad_page" and r["pages"] <= 1
