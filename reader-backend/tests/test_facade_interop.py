"""The interop harness (`facade_interop.py`) against the stub cores, so it is tested and cannot rot.

Every Reader API case goes through the facade on a loopback socket, with `HttpSessionLookup` and `HttpReaderCore`
against the stub cores over the fake world. Its verdict must equal the in-process replay's (`test_cases.py`): a
listed expected failure fails here too, a not-applicable case is reported not applicable, and every other case
passes. Then the harness is shown to report what a real core would get wrong, rather than pass it.
"""
import asyncio
import json

import pytest

from facade_interop import InteropReplay, Report, StubDriver, main, replay_one
from replay import NotApplicable, load_cases
from test_cases import EXPECTED_FAILURES, NOT_APPLICABLE

CASES = [c for _, c in load_cases()]
BY_ID = {c["id"]: c for c in CASES}


def run(case, driver, **kw):
    return asyncio.run(replay_one(case, driver, **kw))


@pytest.mark.interop
@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_the_verdict_over_http_equals_the_in_process_replay(case, tmp_path):
    r = run(case, StubDriver(tmp_path))
    if case["id"] in NOT_APPLICABLE:
        assert r.outcome == "not_applicable", r.detail
    elif case["id"] in EXPECTED_FAILURES:
        assert r.outcome == "fail", f"{case['id']} passes over HTTP but is an expected failure in process"
    else:
        assert r.outcome == "pass", r.detail


class WrongCredential(StubDriver):
    """A core whose sign-in hands out a credential its own lookup does not know."""

    async def sign_in(self, user):
        await super().sign_in(user)
        return "made-up-credential-" + user


class CannotSwitch(StubDriver):
    async def set_switch(self, switch, value):
        raise NotApplicable("this core has no switch hook")


def test_a_core_that_breaks_a_case_is_reported_as_a_failure_with_its_detail(tmp_path):
    r = run(BY_ID["devices-01"], WrongCredential(tmp_path))
    assert r.outcome == "fail" and "devices-01" in r.detail and "status 401" in r.detail


def test_an_action_the_driver_cannot_express_is_not_applicable_never_passed(tmp_path):
    case = next(c for c in CASES if any(s.get("action") == "set-switch" for s in c["steps"]))
    r = run(case, CannotSwitch(tmp_path))
    assert r.outcome == "not_applicable" and "switch hook" in r.detail


def test_every_request_goes_over_the_socket_through_both_http_adapters(tmp_path):
    driver = StubDriver(tmp_path)
    replay = InteropReplay(BY_ID["devices-01"], driver)
    asyncio.run(replay.run())
    assert replay.socket_url.startswith("http://127.0.0.1:")
    assert driver.lookup_stub.requests and all(r["auth_present"] and r["auth_ok"] for r in driver.lookup_stub.requests)
    assert driver.core_stub.requests and all(r["auth_ok"] for r in driver.core_stub.requests)


def test_the_report_has_one_line_per_case_and_a_summary(tmp_path):
    out = tmp_path / "report.jsonl"
    assert main(["--driver", "stub", "--report", str(out), "--case", "session-01", "--case", "relay-02"]) == 0
    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert [r.get("id") for r in rows[:-1]] == ["session-01", "relay-02"]
    assert [r["outcome"] for r in rows[:-1]] == ["pass", "not_applicable"]
    assert rows[-1] == {"summary": {"pass": 1, "fail": 0, "not_applicable": 1}}


def test_a_driver_is_loaded_by_module_and_factory(tmp_path, monkeypatch):
    mod = tmp_path / "interop_driver_for_test.py"
    mod.write_text("import pathlib, tempfile\nfrom facade_interop import StubDriver\n"
                   "def make():\n    return StubDriver(pathlib.Path(tempfile.mkdtemp()))\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    out = tmp_path / "r.jsonl"
    assert main(["--driver", "interop_driver_for_test:make", "--report", str(out), "--case", "session-01"]) == 0
    assert json.loads(out.read_text(encoding="utf-8").splitlines()[-1]) == {"summary": {"pass": 1, "fail": 0,
                                                                                         "not_applicable": 0}}
    with pytest.raises(SystemExit):
        main(["--driver", "no_factory_named", "--report", str(out)])


def test_report_summary_counts_each_outcome():
    from facade_interop import Result
    rep = Report([Result("a", "pass"), Result("b", "fail", "x"), Result("c", "fail", "y"), Result("d", "not_applicable")])
    assert rep.summary() == {"pass": 1, "fail": 2, "not_applicable": 1}
    assert json.loads(rep.lines()[-1]) == {"summary": {"pass": 1, "fail": 2, "not_applicable": 1}}
