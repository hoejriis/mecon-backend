"""The observation interop harness (`observation_interop.py`) against the facade, so it is tested and cannot rot.

Every observation case goes over a loopback socket to the facade's observation routes and must pass, as it does in
process (`test_observation_cases.py`). Then the harness is shown to catch what would make two implementations
differ: a scope that leaks another fleet's observer, observer ids that are not keyed per caller, and cursors that
never leave retention. Each broken server gives a different verdict on the case that guards the rule, and the
report comparison lists that case.
"""
import asyncio
import hashlib
import json

import pytest

from facade_interop import Report, Result
from observation_interop import FacadeDriver, compare, main, published_ids, read_report, replay_all, replay_one
from replay import OBSERVATIONS
from mecon_reader_backend.fakes.observations import OWN_PRECISION_M
from mecon_reader_backend.ports import ScopedObserver

CASES = [c for _, c in OBSERVATIONS.load_cases()]
BY_ID = {c["id"]: c for c in CASES}


def run(case, driver):
    return asyncio.run(replay_one(case, driver))


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_every_observation_case_passes_over_http(case):
    r = run(case, FacadeDriver())
    assert r.outcome == "pass", r.detail


class Broken(FacadeDriver):
    """The facade over a world whose fake has one rule broken by `prepare`, through the driver's own hook."""

class LeakyScope(Broken):
    """Another fleet's observers become visible, as if shared."""

    def prepare(self, world, ports):
        scope = ports["observation_scope"]
        honest = scope.visible_observers

        async def visible(caller):
            seen = list(await honest(caller))
            ids = {s.observer_id for s in seen}
            for name in world.observers:
                oid = world.observer_id(caller.user_id, name)
                if oid not in ids:
                    seen.append(ScopedObserver(oid, "shared_fleet", OWN_PRECISION_M))
            return seen
        scope.visible_observers = visible


class GlobalObserverIds(Broken):
    """An observer's id is the same for every caller."""

    def prepare(self, world, ports):
        world.observer_id = lambda user_id, name: "ob_" + hashlib.sha256(name.encode()).hexdigest()[:24]


class EndlessCursors(Broken):
    """A cursor stays valid after `age-out-events`."""

    def prepare(self, world, ports):
        world.age_out = lambda: None


BROKEN = [
    # (driver, the case that guards the rule, the start of its first failure: the step and the unmet expectation)
    (LeakyScope, "observations-02", "CaseFailed: observations-02 step 2: match {'/label': 'South hill (synthetic)'} counts 1, expected 0"),
    (GlobalObserverIds, "observations-12", "CaseFailed: observations-12 step 4: match {'/observer_id': '<id>'} counts 1, expected 0"),
    (EndlessCursors, "observations-08", "CaseFailed: observations-08 step 4: status 200, expected 410"),
]


@pytest.mark.parametrize("driver,guard,failure", BROKEN, ids=[d.__name__ for d, _, _ in BROKEN])
def test_a_broken_server_fails_the_case_that_guards_the_rule_at_its_step(driver, guard, failure, tmp_path):
    good = run(BY_ID[guard], FacadeDriver())
    bad = run(BY_ID[guard], driver())
    assert good.outcome == "pass", good.detail
    assert bad.outcome == "fail" and bad.first_failure == failure, bad.detail


@pytest.mark.interop
@pytest.mark.parametrize("driver,guard,failure", BROKEN, ids=[d.__name__ for d, _, _ in BROKEN])
def test_the_comparison_of_full_reports_lists_exactly_the_broken_rule(driver, guard, failure, tmp_path):
    left, right = tmp_path / "facade.jsonl", tmp_path / "broken.jsonl"
    assert main(["--driver", "facade", "--report", str(left)]) == 0
    report = asyncio.run(replay_all(driver()))
    right.write_text("\n".join(report.lines()) + "\n", encoding="utf-8")
    ids = published_ids()
    diffs = compare(read_report(left, require=ids), read_report(right, require=ids))
    assert guard in [d.id for d in diffs]
    assert next(d for d in diffs if d.id == guard).right == f"fail at {failure}"
    assert main(["--compare", str(left), str(right)]) == 1


def test_the_comparison_lists_differing_failures_and_missing_cases_only():
    f1, f2 = ("fail", "CaseFailed: x step 2: status 200, expected 410"), ("fail", "CaseFailed: x step 3: status 401, expected 200")
    diffs = compare({"a": ("pass", None), "b": f1, "c": ("pass", None), "e": f1},
                    {"a": ("pass", None), "b": ("pass", None), "d": ("not_applicable", None), "e": f2})
    assert [(d.id, d.left, d.right) for d in diffs] == [
        ("b", f"fail at {f1[1]}", "pass"), ("c", "pass", "missing"), ("d", "missing", "not_applicable"),
        ("e", f"fail at {f1[1]}", f"fail at {f2[1]}")]
    assert compare({"a": f1}, {"a": f1}) == []


def write(p, rows):
    p.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")


def test_a_damaged_report_is_refused_never_read_as_agreement(tmp_path):
    p = tmp_path / "r.jsonl"
    write(p, [{"summary": {"pass": 0, "fail": 0, "not_applicable": 0}}])
    with pytest.raises(ValueError, match="no case"):
        read_report(p)  # an empty run never compares as equal
    write(p, [{"id": "observations-01", "outcome": "fail", "detail": ""}])
    with pytest.raises(ValueError, match="without its failure"):
        read_report(p)
    write(p, [{"id": "observations-01", "outcome": "pass"}])
    with pytest.raises(ValueError, match="does not cover"):
        read_report(p, require=published_ids())  # a filtered run is not a comparison of the published cases
    p.write_text(json.dumps({"id": "a", "outcome": "passed"}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError):
        read_report(p)
    p.write_text(json.dumps({"id": "a", "outcome": "pass"}) + "\n" + json.dumps({"id": "a", "outcome": "fail"}) + "\n",
                 encoding="utf-8")
    with pytest.raises(ValueError):
        read_report(p)


@pytest.mark.interop
def test_the_command_compares_full_reports_and_refuses_filtered_ones_and_unknown_ids(tmp_path, capsys):
    a, b, part = tmp_path / "a.jsonl", tmp_path / "b.jsonl", tmp_path / "part.jsonl"
    assert main(["--driver", "facade", "--report", str(a)]) == 0
    assert main(["--driver", "facade", "--report", str(b)]) == 0
    assert set(read_report(a, require=published_ids())) == published_ids()
    assert main(["--compare", str(a), str(b)]) == 0
    assert capsys.readouterr().out.strip().endswith('{"differences": 0}')
    assert main(["--driver", "facade", "--report", str(part), "--case", "observations-01"]) == 0
    assert main(["--compare", str(part), str(part)]) == 2  # two runs filtered alike are not agreement
    with pytest.raises(SystemExit, match="observations-99"):
        main(["--driver", "facade", "--report", str(part), "--case", "observations-99"])
    with pytest.raises(SystemExit):
        main(["--report", str(a)])


def test_a_failing_run_exits_one(tmp_path, monkeypatch):
    mod = tmp_path / "obs_broken_driver_for_test.py"
    mod.write_text("from test_observation_interop import EndlessCursors\ndef make():\n    return EndlessCursors()\n",
                   encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    assert main(["--driver", "obs_broken_driver_for_test:make", "--report", str(tmp_path / "r.jsonl"),
                 "--case", "observations-08"]) == 1


def test_the_harness_waits_after_end_session_and_the_waits_are_options(monkeypatch, tmp_path):
    slept = []
    real_sleep = asyncio.sleep

    async def spy(s, *a, **k):
        slept.append(s)
        await real_sleep(0)
    monkeypatch.setattr("observation_interop.asyncio.sleep", spy)
    assert main(["--driver", "facade", "--report", str(tmp_path / "r.jsonl"), "--case", "observations-09",
                 "--revocation-settle-s", "1.25"]) == 0
    assert 1.25 in slept


def test_an_action_this_harness_does_not_map_is_not_applicable(monkeypatch):
    monkeypatch.setattr(OBSERVATIONS, "actions", OBSERVATIONS.actions + ("new-action",))
    case = {**BY_ID["observations-01"], "steps": [{"action": "new-action"}, *BY_ID["observations-01"]["steps"]]}
    r = run(case, FacadeDriver())
    assert r.outcome == "not_applicable" and "not mapped by this harness" in r.detail


def test_a_result_list_builds_the_same_report_format_as_the_reader_harness():
    rep = Report([Result("observations-01", "pass")])
    assert json.loads(rep.lines()[-1]) == {"summary": {"pass": 1, "fail": 0, "not_applicable": 0}}
