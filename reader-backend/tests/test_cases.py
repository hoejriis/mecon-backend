"""One test per published Reader API case, replayed against the facade over the fake adapters.

A case either passes, or is one of the relay cases (draft 12), the device assignment offer cases (draft 16) or the request id and diagnostics cases (draft 29) the facade does not serve yet. The chat send extensions' routes (`GET /send-options`, `POST /local-send-reports`), the contact and channel writes (draft 13: all 66 cases of `contacts.json` and `channels.json`) Web Push (draft 14: the seven `/push` routes, all 40 cases of `push.json`) the native coverage credentials (draft 22: the seven `/coverage-sources` routes, all 29 cases of `native.json`) and the native push tokens (draft 28: `PUT` and `DELETE /push/native`, all 19 cases of `nativepush.json`) are served by forwarding to the core; the cases that remain here are the ones the fake core cannot express. Those are
recorded below as strict expected failures with their reason, never as passes: a listed case that passes fails the
suite (so the entry is removed when the facade catches up), and a case that fails without being listed fails it too.
A case the runner cannot express is not applicable, with its reason.
"""
import asyncio
import json

import pytest

from replay import CASES_DIR, NotApplicable, Replay, load_cases

CASES = load_cases()
EXTENSION_FILES = ("identities", "budget", "scope", "paths", "history", "compat", "relay", "contacts", "channels", "push", "offers", "native", "nativepush", "diagnostics")

NO_RELAY = "the fake core serves no relay path: paths.relay, relay_origin on an attempt and on a message are absent where the case reads them"

# Draft 29, contract only so far. The server parts are Issue #440 (the X-Request-Id header: diagnostics-09 to -11) and
# Issue #441 (POST /diagnostics: diagnostics-01 to -07). diagnostics-08 (signed out) passes: the facade's route answers
# 401 before anything else and 404 `not_found` to a session until the core stores the records.
NO_REQUEST_ID = "the facade sets no X-Request-Id header and does not take the request's as an error's request_id (Issue #440)"
NO_DIAGNOSTICS = "the facade does not serve POST /diagnostics (Issue #441)"

NO_OFFERS = "device assignment offers are not served: the facade answers 404 where the extension lists the offers or answers 200 or its own refusal"
NO_OFFERS_CAPABILITY = "the session does not advertise capabilities.assignment_offers, which the extension adds"

# case id -> why the facade does not pass it yet. Only the extension cases may be listed.
EXPECTED_FAILURES = {
    "relay-01": NO_RELAY,
    "offers-01": NO_OFFERS_CAPABILITY,
    **{f"diagnostics-{n:02d}": NO_DIAGNOSTICS for n in range(1, 8)},
    **{f"diagnostics-{n:02d}": NO_REQUEST_ID for n in range(9, 12)},
    **{f"offers-{n:02d}": NO_OFFERS for n in (2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19)},
}
# case id -> why the runner cannot express it for this target.
NOT_APPLICABLE = {
    "history-02": "action observe-echo is not mapped for reader-api",
    "history-06": "action observe-echo is not mapped for reader-api",
    "history-07": "action observe-ack is not mapped for reader-api",
    "history-08": "action observe-echo is not mapped for reader-api",
    "history-09": "action observe-echo is not mapped for reader-api",
    "paths-19": "action observe-outbound is not mapped for reader-api",
    "paths-20": "action observe-outbound is not mapped for reader-api",
    "paths-21": "action observe-outbound is not mapped for reader-api",
    "paths-22": "action observe-outbound is not mapped for reader-api",
    "paths-08": "action observe-outbound is not mapped for reader-api",
    "history-05": "unknown switch transmission",
    "paths-14": "action observe-outbound is not mapped for reader-api",
    "paths-15": "action observe-outbound is not mapped for reader-api",
    **{f"relay-{n:02d}": "action set-reachability is not mapped for a world that serves no contact and channel writes: the fake models a Companion offline only to queue those writes, and serves no relay" for n in range(2, 27)},
    "offers-11": "unknown switch assignment_offers",
}


def _extension_ids():
    ids = []
    for f in EXTENSION_FILES:
        ids += [c["id"] for c in json.loads((CASES_DIR / f"{f}.json").read_text(encoding="utf-8"))["cases"]]
    return ids


@pytest.mark.parametrize("case", [c for _, c in CASES], ids=[c["id"] for _, c in CASES])
def test_case(case):
    listed = EXPECTED_FAILURES.get(case["id"])
    na = NOT_APPLICABLE.get(case["id"])
    try:
        asyncio.run(Replay(case).run())
    except NotApplicable as e:
        assert na is not None, f"{case['id']} skipped but not listed as not applicable: {e}"
        pytest.skip(f"not applicable: {e}")
    except Exception as e:  # noqa: BLE001 - any unmet expectation or refusal of the replay is a failure of the case
        assert listed is not None, f"{case['id']} failed and is not a listed expected failure: {e}"
        pytest.xfail(f"expected failure: {listed}")
    assert listed is None, f"{case['id']} is listed as an expected failure but passes: remove it ({listed})"
    assert na is None, f"{case['id']} is listed as not applicable but ran"


def test_only_extension_cases_are_listed_and_every_entry_names_a_case():
    ext = set(_extension_ids())
    assert set(EXPECTED_FAILURES) <= ext
    assert set(NOT_APPLICABLE) <= ext
    assert not set(EXPECTED_FAILURES) & set(NOT_APPLICABLE)
    assert all(isinstance(v, str) and v for v in [*EXPECTED_FAILURES.values(), *NOT_APPLICABLE.values()])
