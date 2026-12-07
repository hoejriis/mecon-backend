"""The observation interop harness (`observation_interop.py`) against the facade, so it is tested and cannot rot.

Every observation case goes over a loopback socket to the facade's observation routes and must pass, as it does in
process (`test_observation_cases.py`). Then the harness is shown to catch what would make two implementations
differ: a scope that leaks another fleet's observer, observer ids that are not keyed per caller, and cursors that
never leave retention. Each broken server gives a different verdict on the case that guards the rule, and the
report comparison lists that case.
"""
import asyncio
import contextlib
import hashlib
import json

import pytest

from facade_interop import Report, Result
from observation_interop import FacadeDriver, compare, main, read_report, replay_one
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
    """The facade over a world whose fake has one rule broken, set up by `breaking(world)` after the world is built."""

    def breaking(self, world, ports):
        raise NotImplementedError

    @contextlib.asynccontextmanager
    async def case(self, world_name, world):
        build = OBSERVATIONS.build

        def broken_build(desc):
            w, lookup, core, ports = build(desc)
            self.breaking(w, ports)
            return w, lookup, core, ports
        OBSERVATIONS.build = broken_build
        try:
            async with super().case(world_name, world) as url:
                yield url
        finally:
            OBSERVATIONS.build = build


class LeakyScope(Broken):
    """Another fleet's observers become visible, as if shared."""

    def breaking(self, world, ports):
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

    def breaking(self, world, ports):
        world.observer_id = lambda user_id, name: "ob_" + hashlib.sha256(name.encode()).hexdigest()[:24]


class EndlessCursors(Broken):
    """A cursor stays valid after `age-out-events`."""

    def breaking(self, world, ports):
        world.age_out = lambda: None


@pytest.mark.parametrize("driver,guard", [(LeakyScope, "observations-02"), (GlobalObserverIds, "observations-12"),
                                          (EndlessCursors, "observations-08")])
def test_a_broken_server_gets_a_different_verdict_on_the_case_that_guards_the_rule(driver, guard, tmp_path):
    good = run(BY_ID[guard], FacadeDriver())
    bad = run(BY_ID[guard], driver())
    assert (good.outcome, bad.outcome) == ("pass", "fail"), bad.detail
    left, right = tmp_path / "good.jsonl", tmp_path / "bad.jsonl"
    left.write_text("\n".join(Report([good]).lines()) + "\n", encoding="utf-8")
    right.write_text("\n".join(Report([bad]).lines()) + "\n", encoding="utf-8")
    assert main(["--compare", str(left), str(right)]) == 1


def test_the_comparison_lists_differing_and_missing_cases_only():
    diffs = compare({"a": "pass", "b": "fail", "c": "pass"}, {"a": "pass", "b": "pass", "d": "not_applicable"})
    assert [(d.id, d.left, d.right) for d in diffs] == [("b", "fail", "pass"), ("c", "pass", "missing"),
                                                        ("d", "missing", "not_applicable")]
    assert compare({"a": "pass"}, {"a": "pass"}) == []


def test_a_damaged_report_is_refused_never_read_as_agreement(tmp_path):
    p = tmp_path / "r.jsonl"
    p.write_text(json.dumps({"id": "a", "outcome": "passed"}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError):
        read_report(p)
    p.write_text(json.dumps({"id": "a", "outcome": "pass"}) + "\n" + json.dumps({"id": "a", "outcome": "fail"}) + "\n",
                 encoding="utf-8")
    with pytest.raises(ValueError):
        read_report(p)


def test_the_command_writes_a_report_and_two_equal_reports_compare_clean(tmp_path, capsys):
    a, b = tmp_path / "a.jsonl", tmp_path / "b.jsonl"
    assert main(["--driver", "facade", "--report", str(a), "--case", "observations-01"]) == 0
    assert main(["--driver", "facade", "--report", str(b), "--case", "observations-01"]) == 0
    assert read_report(a) == {"observations-01": "pass"}
    assert main(["--compare", str(a), str(b)]) == 0
    assert capsys.readouterr().out.strip().endswith('{"differences": 0}')
    with pytest.raises(SystemExit):
        main(["--report", str(a)])


def test_a_result_list_builds_the_same_report_format_as_the_reader_harness():
    rep = Report([Result("observations-01", "pass")])
    assert json.loads(rep.lines()[-1]) == {"summary": {"pass": 1, "fail": 0, "not_applicable": 0}}
