"""The routes beyond the contract's cases: a commit that fails, the admission bound, strict JSON, headers."""
import pytest
from starlette.testclient import TestClient

from mecon_coverage.app import PREFIX, Admission, create_app
from mecon_coverage.authority import MemoryAuthority
from mecon_coverage.store import Store

NOW = 1768800000
CONSENT = {"source_id": "src_1", "granted_by": "u", "granted_at": NOW - 10, "notice_version": "coverage-consent-1",
           "scope": "deployment_storage"}


def item(i=1):
    return {"observation_id": f"n_{i:032x}", "kind": "rx", "captured_at": NOW - 60,
            "position": {"lat": 11.1, "lon": 21.1}, "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5}]}


@pytest.fixture
def env(tmp_path):
    store = Store(str(tmp_path / "store"), clock=lambda: NOW)
    auth = MemoryAuthority("dep", {"tok": {"kind": "native", "source_id": "src_1", "deployment_id": "dep"},
                                   "key": {"kind": "adapter", "source_id": "src_1", "deployment_id": "dep"},
                                   "nodep": {"kind": "native", "source_id": "src_1"},
                                   "emptydep": {"kind": "native", "source_id": "src_1", "deployment_id": ""},
                                   "otherdep": {"kind": "native", "source_id": "src_1", "deployment_id": "dep-b"}},
                           {"src_1": {"source_id": "src_1", "consent_record": CONSENT}})
    adm = Admission(max_in_flight=1)
    client = TestClient(create_app(store, auth, adm))
    yield store, adm, client
    client.close()
    store.close()


def post(client, body=None, *, content=None, token="tok", path="/observations", headers=None):
    h = {"authorization": f"Bearer {token}", "content-type": "application/json", **(headers or {})}
    return client.post(PREFIX + path, json=body, content=content, headers=h) if content is None else \
        client.post(PREFIX + path, content=content, headers=h)


def test_a_failed_commit_is_503_and_stores_nothing(env):
    store, _, client = env
    store.faults.commit = True
    r = post(client, {"observations": [item(1), item(2)]})
    assert r.status_code == 503 and r.headers["retry-after"] == "5"
    assert r.json()["code"] == "storage_unavailable" and r.json()["retryable"] is True and "durable" not in r.json()
    assert store.count_all() == 0
    store.faults.commit = False
    r = post(client, {"observations": [item(1), item(2)]})
    assert r.status_code == 200 and r.json()["accepted"] == 2 and store.count_all() == 2


def test_the_ack_comes_after_the_commit(env, monkeypatch):
    store, _, client = env
    seen = []
    real = store._open_day(store.today())

    class Spy:
        def execute(self, sql, *a):
            seen.append(sql.split()[0])
            return real.execute(sql, *a)

    monkeypatch.setitem(store._days, store.today(), Spy())
    r = post(client, {"observations": [item(1)]})
    # today's file: BEGIN first, COMMIT last; nothing after it is in the request's answer
    assert r.status_code == 200 and seen[0] == "BEGIN" and seen[-1] == "COMMIT"


def test_over_the_admission_bound_is_429_and_stores_nothing(env):
    store, adm, client = env
    adm.in_flight = 1  # another request is being judged
    r = post(client, {"observations": [item()]})
    assert r.status_code == 429 and r.headers["retry-after"] == "30" and r.json()["retryable"] is True
    assert store.count_all() == 0
    adm.in_flight = 0
    assert post(client, {"observations": [item()]}).status_code == 200
    assert adm.in_flight == 0


@pytest.mark.parametrize("content", [b'{"observations": [NaN]}', b'{"observations": [1e999]}', b"\xff", b"[",
                                     b'{"observations": {}}', b'[]'])
def test_malformed_bodies_are_bad_request(env, content):
    _, _, client = env
    r = post(client, content=content)
    assert r.status_code == 400 and r.json()["code"] == "bad_request"


def test_a_declared_length_over_the_bound_is_refused_before_reading(env):
    _, _, client = env
    r = post(client, content=b"{}", headers={"content-length": "262145"})
    assert r.status_code == 413 and r.json()["code"] == "payload_too_large"


@pytest.mark.parametrize("headers", [{"authorization": "Basic tok"}, {"authorization": "Bearer "},
                                     {"authorization": ""}])
def test_only_a_bearer_credential_is_read(env, headers):
    _, _, client = env
    r = client.post(PREFIX + "/observations", json={"observations": [item()]}, headers=headers)
    assert r.status_code == 401 and r.json()["code"] == "unauthenticated"


def test_the_adapter_key_is_not_accepted_as_a_bearer_and_errors_have_the_contract_body(env):
    _, _, client = env
    r = post(client, {"observations": [item()]}, token="key")
    assert r.status_code == 403
    assert set(r.json()) == {"code", "message", "request_id", "retryable"} and "retry-after" not in r.headers


@pytest.mark.parametrize("token", ["nodep", "emptydep", "otherdep"])
def test_a_credential_that_cannot_be_placed_in_this_deployment_is_unknown(env, token):
    store, _, client = env
    r = post(client, {"observations": [item()]}, token=token)
    assert r.status_code == 401 and r.json()["code"] == "unauthenticated"
    assert store.count_all() == 0
