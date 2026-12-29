"""The runnable service: off unless a config file names an authority; the authority file holds hashes only, takes a
change at once and fails closed; the credential tool shows a token once."""
import json
import os

import pytest
from starlette.testclient import TestClient

from mecon_coverage import __main__ as entry
from mecon_coverage import credentials
from mecon_coverage.app import PREFIX
from mecon_coverage.fileauthority import FileAuthority, token_hash
from mecon_coverage.server import build
from mecon_coverage.version import build_info

NOW = 1768800000
SRC = "src_0123456789abcdef"
CONSENT = {"source_id": SRC, "granted_by": "u", "granted_at": NOW - 10, "notice_version": "coverage-consent-1",
           "scope": "deployment_storage"}
ITEM = {"observation_id": "n_" + "1" * 32, "kind": "rx", "captured_at": NOW - 60, "position": {"lat": 11.1, "lon": 21.1},
        "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5}]}


def write(path, data):
    with open(path, "w") as f:
        json.dump(data, f)


def bump(path):  # a later modification time, as a real edit some time later would have
    st = os.stat(path)
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 10_000_000))


@pytest.fixture
def setup(tmp_path):
    auth = tmp_path / "authority.json"
    write(auth, {"deployment_id": "dep_test", "credentials": [],
                 "sources": [{"source_id": SRC, "contact_opt_in": False, "consent_record": CONSENT}]})
    token = None

    def mint(kind="native"):
        nonlocal token
        import io
        import contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            assert credentials.main(["new", "--file", str(auth), "--kind", kind, "--source", SRC]) == 0
        token = out.getvalue().strip()
        return token

    cfg = tmp_path / "config.json"
    write(cfg, {"store_dir": str(tmp_path / "store"), "authority_file": str(auth), "maintenance": False})
    return tmp_path, auth, cfg, mint


def post(client, token):
    return client.post(PREFIX + "/observations", json={"observations": [ITEM]},
                       headers={"authorization": f"Bearer {token}"})


# ---- off by default --------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("config", [None, "missing", "garbage", "no_authority", "unknown_key"])
def test_without_a_config_naming_an_authority_no_route_answers(tmp_path, config):
    path = None
    if config:
        path = str(tmp_path / "c.json")
        if config == "garbage":
            open(path, "w").write("{not json")
        elif config == "no_authority":
            write(path, {"store_dir": str(tmp_path / "s")})
        elif config == "unknown_key":
            write(path, {"store_dir": str(tmp_path / "s"), "authority_file": "x", "listen": "0.0.0.0"})
    with TestClient(build(path, clock=lambda: NOW)) as c:
        h = c.get("/healthz")
        assert h.status_code == 503 and h.json()["status"] == "off"
        assert post(c, "anything").status_code == 404
        assert c.get(PREFIX + "/federation/events").status_code == 404
        assert c.get("/version").json()["service"] == "mecon-coverage"
    assert not (tmp_path / "s").exists()  # nothing stored, no store created


def test_check_config_says_off_or_on(setup, monkeypatch, capsys):
    tmp, auth, cfg, mint = setup
    monkeypatch.delenv("MECON_COVERAGE_CONFIG", raising=False)
    assert entry.main(["--check-config"]) == 1 and capsys.readouterr().out.startswith("off:")
    monkeypatch.setenv("MECON_COVERAGE_CONFIG", str(cfg))
    assert entry.main(["--check-config"]) == 0 and capsys.readouterr().out.strip() == "on"


# ---- which build ------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("on", [False, True])
def test_version_names_the_build_whether_the_service_is_on_or_off(setup, monkeypatch, on):
    tmp, auth, cfg, mint = setup
    for k, v in {"MECON_BUILD_VERSION": "1.2.3", "MECON_BUILD_COMMIT": "a" * 40, "MECON_BUILD_AT": "2026-12-29T13:30:00Z"}.items():
        monkeypatch.setenv(k, v)
    with TestClient(build(str(cfg) if on else None, clock=lambda: NOW)) as c:
        assert c.get("/healthz").status_code == (200 if on else 503)
        r = c.get("/version")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json() == {"service": "mecon-coverage", "version": "1.2.3", "commit": "a" * 40,
                        "built_at": "2026-12-29T13:30:00Z"}


def test_a_deployments_own_version_variable_changes_nothing():
    generic = {"VERSION": "9.9.9", "REVISION": "f" * 40, "BUILT_AT": "2020-01-01T00:00:00Z"}
    assert build_info(generic) == build_info({})


def test_a_build_nobody_stamped_says_null():
    assert build_info({}) == {"service": "mecon-coverage", "version": None, "commit": None, "built_at": None}


# ---- on ----------------------------------------------------------------------------------------------------------------

def test_a_configured_service_takes_an_upload_with_a_minted_credential(setup):
    tmp, auth, cfg, mint = setup
    token = mint()
    with TestClient(build(str(cfg), clock=lambda: NOW)) as c:
        assert c.get("/healthz").json() == {"status": "ok"}
        r = post(c, token)
        assert r.status_code == 200 and r.json()["accepted"] == 1 and r.json()["durable"] is True
        assert post(c, "mcv_not-a-token").status_code == 401
        assert c.app.state.store.count_all() == 1


def test_the_authority_file_holds_no_token(setup):
    tmp, auth, cfg, mint = setup
    token = mint("adapter")
    text = auth.read_text()
    assert token not in text and token[4:] not in text and token_hash(token) in text
    assert oct(os.stat(auth).st_mode & 0o777) == "0o600"


def test_a_revocation_refuses_the_next_request_without_a_restart(setup, capsys):
    tmp, auth, cfg, mint = setup
    token = mint()
    with TestClient(build(str(cfg), clock=lambda: NOW)) as c:
        assert post(c, token).status_code == 200
        assert credentials.main(["revoke", "--file", str(auth), "--prefix", token_hash(token)[:12]]) == 0
        bump(auth)
        r = post(c, token)
        assert r.status_code == 401 and r.json()["code"] == "credential_revoked"


def test_a_broken_authority_file_refuses_every_credential_until_fixed(setup):
    tmp, auth, cfg, mint = setup
    token = mint()
    good = auth.read_text()
    a = FileAuthority(str(auth))
    assert a.authenticate(token, "native").__class__.__name__ == "Granted"
    auth.write_text("{broken")
    bump(auth)
    assert a.authenticate(token, "native").code == "unauthenticated"
    auth.write_text(good)
    bump(auth)
    assert a.authenticate(token, "native").__class__.__name__ == "Granted"
    os.remove(auth)
    assert a.authenticate(token, "native").code == "unauthenticated"


def test_an_atomic_replace_with_the_same_size_and_time_is_read_again(setup):
    tmp, auth, cfg, mint = setup
    token = mint()
    a = FileAuthority(str(auth))
    assert a.authenticate(token, "native").__class__.__name__ == "Granted"
    st = os.stat(auth)
    data = json.loads(auth.read_text())
    data["credentials"][0]["revoked"] = True
    new = tmp / "new.json"
    new.write_text(json.dumps(data))
    old_text = auth.read_text()
    pad = len(old_text) - len(new.read_text())
    new.write_text(json.dumps(data) + " " * pad)  # the same size
    os.utime(new, ns=(st.st_atime_ns, st.st_mtime_ns))  # and the same time
    os.replace(new, auth)
    assert os.stat(auth).st_size == st.st_size and os.stat(auth).st_mtime_ns == st.st_mtime_ns
    assert a.authenticate(token, "native").code == "credential_revoked"


@pytest.mark.parametrize("bad", [
    {"credentials": []},  # no deployment
    {"deployment_id": "d", "credentials": [{"sha256": "AB" * 32, "kind": "native"}]},  # upper-case hex
    {"deployment_id": "d", "credentials": [{"sha256": "ab" * 32, "kind": "admin"}]},
    {"deployment_id": "d", "credentials": [{"sha256": "ab" * 32, "kind": "native"}] * 2},
    {"deployment_id": "d", "sources": [{"contact_opt_in": True}]},
])
def test_a_file_that_does_not_hold_the_shape_is_refused(tmp_path, bad):
    p = tmp_path / "a.json"
    write(p, bad)
    assert FileAuthority(str(p)).authenticate("mcv_x", "native").code == "unauthenticated"


def test_the_kind_and_consent_rules_hold_through_the_file(setup):
    tmp, auth, cfg, mint = setup
    token = mint("adapter")
    a = FileAuthority(str(auth))
    assert a.authenticate(token, "native").code == "wrong_credential_kind"
    data = json.loads(auth.read_text())
    data["sources"][0]["consent_record"] = {**CONSENT, "withdrawn_at": NOW}
    write(auth, data)
    bump(auth)
    assert a.authenticate(token, "adapter").code == "consent_withdrawn"


def test_the_credential_tool_can_write_the_token_to_a_new_private_file_and_print_nothing(setup, capsys):
    tmp, auth, cfg, mint = setup
    out = tmp / "token.txt"
    assert credentials.main(["new", "--file", str(auth), "--kind", "adapter", "--source", SRC, "--out", str(out)]) == 0
    assert capsys.readouterr().out == ""
    token = out.read_text().strip()
    assert token.startswith("mcv_") and oct(os.stat(out).st_mode & 0o777) == "0o600"
    assert FileAuthority(str(auth)).authenticate(token, "adapter").__class__.__name__ == "Granted"
    n = len(json.loads(auth.read_text())["credentials"])
    with pytest.raises(SystemExit):  # never overwritten
        credentials.main(["new", "--file", str(auth), "--kind", "adapter", "--source", SRC, "--out", str(out)])
    assert out.read_text().strip() == token and len(json.loads(auth.read_text())["credentials"]) == n


def test_the_credential_tool_refuses_an_unknown_source_and_an_ambiguous_revoke(setup):
    tmp, auth, cfg, mint = setup
    with pytest.raises(SystemExit):
        credentials.main(["new", "--file", str(auth), "--kind", "native", "--source", "src_ffffffffffffffff"])
    with pytest.raises(SystemExit):
        credentials.main(["revoke", "--file", str(auth), "--prefix", "0123"])
    with pytest.raises(SystemExit):
        credentials.main(["new", "--file", str(auth), "--kind", "peer", "--source", SRC])
