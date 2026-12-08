"""One test per published public map feed case (contracts/public-map/v1/cases), replayed against the feed's app.

Every case passes. A case listed in EXPECTED_FAILURES would be a strict expected failure with its reason; none is.
"""
import asyncio
import json

import pytest

from public_map_replay import ACTIONS, PUBLIC_MAP, PublicMapReplay, PublicMapWorld

CASES = PUBLIC_MAP.load_cases()
EXPECTED_FAILURES: dict[str, str] = {}


def _param(case):
    reason = EXPECTED_FAILURES.get(case["id"])
    marks = [pytest.mark.xfail(strict=True, reason=reason)] if reason else []
    return pytest.param(case, id=case["id"], marks=marks)


@pytest.mark.parametrize("case", [_param(c) for _, c in CASES])
def test_case(case, tmp_path):
    asyncio.run(PublicMapReplay(case, tmp_path).run())


def test_every_case_file_on_disk_is_replayed():
    assert sorted(PUBLIC_MAP.case_files) == PUBLIC_MAP.case_files_on_disk()


def test_case_count_equals_the_files():
    on_disk = sum(len(json.loads((PUBLIC_MAP.cases_dir / f"{f}.json").read_text())["cases"])
                  for f in PUBLIC_MAP.case_files_on_disk())
    assert len(CASES) == on_disk == len({c["id"] for _, c in CASES})


def test_every_world_action_is_mapped():
    declared = set(PUBLIC_MAP.worlds["actions"])
    used = {s["action"] for _, c in CASES for s in c["steps"] if "action" in s}
    assert used <= declared
    assert set(ACTIONS) == declared


def test_every_operation_is_exercised_and_routed(tmp_path):
    used = {s["request"]["operation"] for _, c in CASES for s in c["steps"] if "request" in s}
    assert used == set(PUBLIC_MAP.ops)
    world = PublicMapWorld(PUBLIC_MAP.worlds["worlds"]["public-map"], tmp_path)
    assert world.app.state.operations == {op: (o["method"], PUBLIC_MAP.prefix + o["path"])
                                          for op, o in PUBLIC_MAP.ops.items()}


def test_expected_failures_name_real_cases():
    assert set(EXPECTED_FAILURES) <= {c["id"] for _, c in CASES}
