"""The public core (core/ in this repository) over HTTP, through its driver `core/tests/interop_driver.py`:

- the Reader API session cases through the facade (`facade_interop.py`). The core serves sign-in, sessions, the
  session lookup and its revocation feed, `listDevices` and `readEvents`, and nothing else yet, so the session cases
  that read conversations are expected to fail, each at the step that needs what the core does not serve;
- the reader-core cases the core serves, replayed raw against it (`core_replay.DriverReplay`): every one must pass.

Any other outcome, a new failure or an expected failure passing, fails this test, so the lists are kept true.
"""
import asyncio
import pathlib
import sys

import pytest

CORE = pathlib.Path(__file__).resolve().parents[2] / "core"
for p in (CORE / "src", CORE / "tests"):
    if str(p) not in sys.path:
        sys.path.append(str(p))

from core_replay import DriverReplay  # noqa: E402
from facade_interop import replay_one  # noqa: E402
from replay import load_cases  # noqa: E402
from stub_reader_core import CORE as READER_CORE  # noqa: E402

interop_driver = pytest.importorskip("interop_driver")

SESSION_CASES = [c for f, c in load_cases() if f == "session"]

# The first unmet expectation of each case the core cannot pass yet, and why.
EXPECTED = {
    # These read conversations, which the core does not serve yet (the facade answers 503).
    "session-17": "CaseFailed: session-17 step 2: status 503, expected 200",
    "session-18": "CaseFailed: session-18 step 2: status 503, expected 200",
}


@pytest.mark.interop
@pytest.mark.parametrize("case", SESSION_CASES, ids=[c["id"] for c in SESSION_CASES])
def test_the_session_cases_against_the_core(case):
    r = asyncio.run(replay_one(case, interop_driver.make_driver()))
    if case["id"] in EXPECTED:
        assert r.outcome == "fail" and r.first_failure == EXPECTED[case["id"]], r.detail
    else:
        assert r.outcome == "pass", r.detail


# The reader-core cases the core serves today (Issue #12: listDevices and readEvents). reads-10 also needs
# listConversations and listContacts, which the core does not serve; its listDevices step is in the core's own tests.
CORE_CASES = ["reads-01", "reads-11", "transport-04", "transport-05", "transport-07",
              "events-03", "events-04", "events-05", "events-07", "events-08", "events-09"]
BY_ID = {c["id"]: c for _, c in READER_CORE.load_cases()}


def test_the_listed_reader_core_cases_exist():
    assert set(CORE_CASES) <= set(BY_ID)


@pytest.mark.interop
@pytest.mark.parametrize("case_id", CORE_CASES)
def test_the_reader_core_cases_the_core_serves(case_id):
    asyncio.run(asyncio.wait_for(DriverReplay(BY_ID[case_id], interop_driver.make_driver()).run(), 60))


@pytest.mark.interop
def test_the_core_replay_fails_a_case_whose_expectation_is_not_met():
    """A self-test: events-09 expecting the former assignee to get the device's status after the reassignment."""
    import copy
    case = copy.deepcopy(BY_ID["events-09"])
    step = next(s for s in reversed(case["steps"]) if s.get("expect", {}).get("match")
                and s["request"]["body"]["cursor"] == "${a_cur}")
    step["expect"]["match"][0]["count"] = 1
    with pytest.raises(AssertionError, match=r"events-09 \[core\] step 26: match .* counts 0, expected 1"):
        asyncio.run(asyncio.wait_for(DriverReplay(case, interop_driver.make_driver()).run(), 60))
