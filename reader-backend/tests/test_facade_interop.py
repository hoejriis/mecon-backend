"""The interop harness (`facade_interop.py`) against the stub cores, so it is tested and cannot rot.

Every Reader API case goes through the facade on a loopback socket, with `HttpSessionLookup` and `HttpReaderCore`
against the stub cores over the fake world. Its verdict must equal the in-process replay's (`test_cases.py`): a
listed expected failure fails here too, a not-applicable case is reported not applicable, and every other case
passes. Then the harness is shown to report what a real core would get wrong, rather than pass it.
"""
import asyncio
import json

import pytest

from facade_interop import InteropReplay, Report, StubDriver, failure_signature, main, replay_one
from replay import READER, NotApplicable, Replay, load_cases
from test_cases import EXPECTED_FAILURES, NOT_APPLICABLE

CASES = [c for _, c in load_cases()]
BY_ID = {c["id"]: c for c in CASES}


# Push cases that need a core-side event (a received message, a rotated key, a renewed session, a gone endpoint) or an
# observation of the stand-in push service. Only the fake world can do those, so over HTTP a real core reports them not
# applicable, as it does the observe-* cases; the in-process replay runs them all.
PUSH_NOT_APPLICABLE_OVER_HTTP = {f"push-{n}" for n in (
    "06", 15, 17, 18, 20, 21, 22, 23, 24, 25, 26, 27, 33, 34, 35, 36, 37, 38, 39, 40)} | {
    "unread-02", "packethash-01", "packethash-02", "packethash-03"}  # a channel message received after the sign-in (receive-channel, receive-channel-hash), likewise a core-side event


def in_process_failure(case):
    try:
        asyncio.run(Replay(case).run())
    except Exception as e:  # noqa: BLE001 - the in-process replay's failure, whatever it is
        return failure_signature(f"{type(e).__name__}: {e}")
    return None


def run(case, driver, **kw):
    return asyncio.run(replay_one(case, driver, **kw))


@pytest.mark.interop
@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_the_verdict_over_http_equals_the_in_process_replay(case, tmp_path):
    r = run(case, StubDriver(tmp_path))
    if case["id"] in NOT_APPLICABLE or case["id"] in PUSH_NOT_APPLICABLE_OVER_HTTP:
        assert r.outcome == "not_applicable", r.detail
    elif case["id"] in EXPECTED_FAILURES:
        # Not any failure: the same step and the same unmet expectation as in process, so a harness fault (a lost
        # cookie, a broken stream read, a refused connection) cannot hide behind an expected failure.
        assert r.outcome == "fail", f"{case['id']} passes over HTTP but is an expected failure in process"
        assert r.first_failure == in_process_failure(case), r.detail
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


def test_failure_signatures_mask_fresh_ids_and_times_only():
    a = "CaseFailed: x-02 step 8: match {'/attempt_id': 'att_a34a6019afa9c793', '/at': '2026-12-07T21:47:58Z'} counts 0\nlog"
    b = "CaseFailed: x-02 step 8: match {'/attempt_id': 'att_39fc931c3eededd0', '/at': '2026-12-07T21:48:01.5Z'} counts 0"
    assert failure_signature(a) == failure_signature(b)
    assert failure_signature(a) != failure_signature(a.replace("step 8", "step 9"))
    assert failure_signature(a) != failure_signature(a.replace("counts 0", "counts 2"))
    # error codes and field names are not ids: a failure that differs only in one is a different failure
    c = "CaseFailed: x-03 step 4: expected code path_conflict, got rate_limited"
    assert failure_signature(c) == c
    assert failure_signature(c) != failure_signature(c.replace("rate_limited", "auth_required"))
    assert failure_signature(a.replace("/at", "/last_seen_at")) != failure_signature(a)
    assert failure_signature("send_authorization 'msg_l12'") == "send_authorization 'msg_l12'"


def test_a_harness_fault_on_an_expected_failure_does_not_match_the_in_process_failure(tmp_path):
    case = BY_ID["offers-02"]
    expected = in_process_failure(case)
    assert expected is not None and "step " in expected
    assert run(case, WrongCredential(tmp_path)).first_failure != expected


class NoReachability(StubDriver):
    """A driver written before the set-reachability hook existed."""

    def __getattribute__(self, name):
        if name == "set_reachability":
            raise AttributeError(name)
        return super().__getattribute__(name)


def test_an_action_whose_hook_the_driver_lacks_is_not_applicable_never_a_crash(tmp_path):
    r = run(BY_ID["contacts-14"], NoReachability(tmp_path))
    assert r.outcome == "not_applicable", r.detail
    assert "the driver has no set_reachability" in r.detail


def test_every_mapped_action_names_a_method_of_the_driver_protocol():
    from facade_interop import DRIVER_METHODS, Driver
    assert set(DRIVER_METHODS) <= set(READER.actions)
    assert all(callable(getattr(Driver, m, None)) for m in DRIVER_METHODS.values())


def test_an_action_this_harness_does_not_map_is_not_applicable(tmp_path, monkeypatch):
    monkeypatch.setattr(READER, "actions", READER.actions + ("new-action",))
    case = {**BY_ID["devices-01"], "steps": [{"action": "new-action"}, *BY_ID["devices-01"]["steps"]]}
    r = run(case, StubDriver(tmp_path))
    assert r.outcome == "not_applicable" and "not mapped by this harness" in r.detail


def test_a_failing_run_exits_one_and_unknown_case_ids_are_refused(tmp_path, monkeypatch):
    mod = tmp_path / "interop_wrong_driver_for_test.py"
    mod.write_text("import pathlib, tempfile\nfrom test_facade_interop import WrongCredential\n"
                   "def make():\n    return WrongCredential(pathlib.Path(tempfile.mkdtemp()))\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    out = tmp_path / "r.jsonl"
    assert main(["--driver", "interop_wrong_driver_for_test:make", "--report", str(out), "--case", "devices-01"]) == 1
    row = json.loads(out.read_text(encoding="utf-8").splitlines()[0])
    assert row["outcome"] == "fail" and row["first_failure"].startswith("CaseFailed: devices-01 step")
    with pytest.raises(SystemExit, match="no-such-case"):
        main(["--driver", "stub", "--report", str(out), "--case", "no-such-case"])


def test_the_waits_are_options(tmp_path, monkeypatch):
    seen = {}
    real = InteropReplay.__init__

    def spy(self, case, driver, **kw):
        seen.update(kw)
        real(self, case, driver, **kw)
    monkeypatch.setattr(InteropReplay, "__init__", spy)
    main(["--driver", "stub", "--report", str(tmp_path / "r.jsonl"), "--case", "session-01",
          "--stream-bound-s", "7.5", "--revocation-settle-s", "1.25"])
    assert seen == {"stream_bound_s": 7.5, "revocation_settle_s": 1.25}
