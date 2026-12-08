"""Read access and credential scope beyond the contract's cases: missing identities never match, ECMAScript rounding,
and an order that does not give back the exact time."""
import pytest

from mecon_coverage.access import _js_round, coarsen, may_create_credential, read_records
from mecon_coverage.store import Store

NOW = 1768800000


@pytest.mark.parametrize("actor, source, allowed", [
    ({"role": "user"}, {"scope": "user"}, False),                                   # no user, no owner
    ({"role": "user", "user": None}, {"scope": "user", "owner_user": None}, False),
    ({"role": "fleet_owner"}, {"scope": "fleet"}, False),                           # no fleet on either side
    ({"role": "fleet_owner", "fleet_id": None}, {"scope": "fleet", "fleet_id": None}, False),
    ({"role": "user", "user": "u1"}, {"scope": "fleet", "owner_user": "u1", "fleet_id": "f"}, False),
    ({"role": "fleet_owner", "fleet_id": "f"}, {"scope": "user", "owner_user": "u1", "fleet_id": "f"}, False),
    ({}, {"scope": "user", "owner_user": "u1"}, False),
    ({"role": "instance_admin"}, {"scope": "fleet", "fleet_id": "f"}, True),
])
def test_credential_scope_edges(actor, source, allowed):
    assert may_create_credential(actor, source) is allowed


@pytest.mark.parametrize("x, want", [(0.5, 1), (-0.5, 0), (1.5, 2), (-1.5, -1), (2.4999, 2), (-2.5001, -3),
                                     (0.49999999999999994, 0)])
def test_rounding_is_ecmascript_math_round(x, want):
    assert _js_round(x) == want


def rec(i, src, t, lat, **kw):
    return {"observation_id": f"n_{i:032x}", "kind": "rx", "captured_at": t, "position": {"lat": lat, "lon": 21.0},
            "heard": [{"repeater_id": "4E", "id_bytes": 1}], "source_id": src, "origin": "native",
            "evidence": "coverage", **kw}


def test_coarsening_rounds_half_up_and_drops_what_names_an_observer():
    c = coarsen(rec(1, "src_aaaa000000000001", 1768762913, -0.0015, altitude={"meters": 3, "reference": "msl"},
                    contact_prefix="0A1B2C3D"))
    assert c["position"] == {"lat": -0.001, "lon": 21.0, "precision_m": 100}
    assert c["captured_at"] == 1768762800 and c["time_precision_s"] == 3600
    assert not {"altitude", "contact_prefix", "observation_id", "source_id"} & set(c)


@pytest.fixture
def store(tmp_path):
    s = Store(str(tmp_path / "c.sqlite3"), clock=lambda: NOW)
    yield s
    s.close()


SOURCES = {
    "src_aaaa000000000001": {"source_id": "src_aaaa000000000001", "owner_user": "u1", "scope": "user", "fleet_id": "f"},
    "src_aaaa000000000002": {"source_id": "src_aaaa000000000002", "owner_user": "u2", "scope": "user", "fleet_id": "f"},
    "src_aaaa000000000003": {"source_id": "src_aaaa000000000003", "scope": "user"},  # no owner, no fleet
}


def test_the_fleet_order_does_not_give_back_the_exact_time(store):
    with store.transaction() as tx:
        # in one hour: the earlier one is further north, so an order by exact time would put it first
        tx.store(rec(1, "src_aaaa000000000001", 1768762850, 11.9))
        tx.store(rec(2, "src_aaaa000000000002", 1768762990, 11.1))
    out = read_records(store, SOURCES.get, {"role": "fleet_owner", "fleet_id": "f"})
    assert [r["position"]["lat"] for r in out] == [11.1, 11.9]
    assert {r["captured_at"] for r in out} == {1768762800}


@pytest.mark.parametrize("reader", [{"role": "user"}, {"role": "user", "user": None}, {"role": "fleet_owner"},
                                    {"role": "fleet_owner", "fleet_id": None}, {"role": "instance_admin"}, {}])
def test_a_reader_without_an_identity_reads_nothing(store, reader):
    with store.transaction() as tx:
        tx.store(rec(3, "src_aaaa000000000003", NOW - 60, 11.0))
    assert read_records(store, SOURCES.get, reader) == []


def test_a_record_whose_source_is_unknown_is_read_by_no_one(store):
    with store.transaction() as tx:
        tx.store(rec(4, "src_aaaa00000000000f", NOW - 60, 11.0))
    assert read_records(store, SOURCES.get, {"role": "user", "user": "u1"}) == []
