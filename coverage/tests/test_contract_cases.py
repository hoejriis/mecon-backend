"""The contract's cases, replayed against the app. Which cases this slice serves is pinned exactly: a case can neither
drop out of the run unnoticed nor be claimed before its steps exist."""
import pytest

from contract import Schemas, load_cases, run_case, runnable

CASES = load_cases()

SERVED = [
    "ingest-02", "ingest-03", "ingest-04", "ingest-06", "ingest-07", "ingest-08", "ingest-09", "ingest-10",
    "ingest-12", "ingest-13", "ingest-14", "ingest-16", "ingest-17",
    "adapter-01", "adapter-02", "adapter-03", "adapter-04", "adapter-05", "adapter-06", "adapter-07", "adapter-08",
    "adapter-09", "adapter-10",
]
# Need the federation catch-up, deletion, read and credential steps of later slices.
LATER = [
    "ingest-01", "ingest-05", "ingest-11", "ingest-15", "ingest-18", "ingest-19", "ingest-20",
    "federation-01", "federation-02", "federation-03", "federation-04", "federation-05", "federation-06",
    "federation-07", "federation-08", "federation-09", "federation-10", "federation-11",
]


@pytest.fixture(scope="module")
def schemas():
    return Schemas()


def test_the_served_list_is_exact():
    ids = [c["id"] for c in CASES]
    assert len(ids) == len(set(ids))
    assert sorted(c["id"] for c in CASES if runnable(c)) == sorted(SERVED)
    assert sorted(c["id"] for c in CASES if not runnable(c)) == sorted(LATER)


@pytest.mark.parametrize("case", [c for c in CASES if c["id"] in SERVED], ids=lambda c: c["id"])
def test_case(case, schemas, tmp_path):
    assert run_case(case, tmp_path, schemas) == []
