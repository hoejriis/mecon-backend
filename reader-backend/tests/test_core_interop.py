"""The facade against the public core (core/ in this repository) over HTTP: the Reader API session cases through
`facade_interop.py`, with the core-side driver `core/tests/interop_driver.py`.

The core serves sign-in, sessions, the session lookup and its revocation feed, and nothing else yet, so three
session cases are expected to fail, each at the step that needs what the core does not serve. Any other outcome,
a new failure or one of the three passing, fails this test, so the list is kept true.
"""
import asyncio
import pathlib
import sys

import pytest

CORE = pathlib.Path(__file__).resolve().parents[2] / "core"
for p in (CORE / "src", CORE / "tests"):
    if str(p) not in sys.path:
        sys.path.append(str(p))

from facade_interop import replay_one  # noqa: E402
from replay import load_cases  # noqa: E402

interop_driver = pytest.importorskip("interop_driver")

SESSION_CASES = [c for f, c in load_cases() if f == "session"]

# The first unmet expectation of each case the core cannot pass yet, and why.
EXPECTED = {
    # The core reports every capability unavailable: it serves no device route yet.
    "session-08": "CaseFailed: session-08 step 2: body /capabilities/devices is 'unavailable', expected 'available'",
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
