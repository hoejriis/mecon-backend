"""One test per published Reader API case, replayed against the facade over the fake adapters.

A case either passes, or is one of the chat send extension cases (draft 12) and the contact and channel write cases (draft 13) and the Web Push cases (draft 14) and the device assignment offer cases (draft 16) the facade does not implement yet. Those are
recorded below as strict expected failures with their reason, never as passes: a listed case that passes fails the
suite (so the entry is removed when the facade catches up), and a case that fails without being listed fails it too.
A case the runner cannot express is not applicable, with its reason.
"""
import asyncio
import json

import pytest

from replay import CASES_DIR, NotApplicable, Replay, load_cases

CASES = load_cases()
EXTENSION_FILES = ("identities", "budget", "scope", "paths", "history", "compat", "relay", "contacts", "channels", "push", "offers")

NO_ROUTE = "GET /send-options is not served: the facade answers 404 where the extension answers 200 or its own refusal"
NO_REPORT = "POST /local-send-reports is not served: the facade answers 404 where the extension records the report"
NO_MEMBERS = "no chat send extension member is served (primary, send_authorization, paths) and no send_extensions capability is advertised"
NO_HISTORY = "the fake core does not enter an accepted send in the conversation's history, so the one message the case counts is absent"
NO_BUDGET = "no payload budget is enforced: a text over the budget is accepted (201) where the extension refuses it with over_budget"
NO_AUTH = "a send as an identity that may not send is answered 404 where the extension answers 403 identity_receive_only or identity_device_absent"
NO_LISTED = "the fake core does not list a transmitted send in the history, so the message the case counts (with its packet hash and heard evidence) is absent"
NO_SCOPE = "no region scope is known: a named scope is refused as an invalid member (422 invalid) where the extension answers scope_not_available"

NO_WRITES = "the contact and channel writes are not served: the facade answers 404 where the extension answers 201, 200 or its own refusal"
NO_WRITES_CAPABILITY = "the session does not advertise capabilities.contact_channel_writes, which the extension adds"
NO_PUSH = "Web Push is not served: the facade answers 404 where the extension answers 200, 201, 204, 202 or its own refusal"
NO_PUSH_CAPABILITY = "the session does not advertise capabilities.web_push, which the extension adds"
NO_OFFERS = "device assignment offers are not served: the facade answers 404 where the extension lists the offers or answers 200 or its own refusal"
NO_OFFERS_CAPABILITY = "the session does not advertise capabilities.assignment_offers, which the extension adds"
NO_WRITES_NODE = "the fake core lists no contact that only the fleet's observers heard, which the world's writes cases start from"

# case id -> why the facade does not pass it yet. Only the extension cases may be listed.
EXPECTED_FAILURES = {
    "identities-01": NO_MEMBERS,
    "identities-02": NO_HISTORY,
    "identities-03": NO_HISTORY,
    "identities-10": NO_MEMBERS,
    "identities-11": "a send through a Companion that does not hold the contact is accepted as queued where the extension ends it failed with contact_not_held",
    "identities-12": "the fake core lists only the contacts a fleet device holds by its first holder, and a send through a Companion that does not hold the contact is not failed",
    "identities-13": NO_ROUTE,
    "identities-14": NO_ROUTE,
    "identities-04": NO_AUTH,
    "identities-05": NO_AUTH,
    "identities-08": NO_AUTH,
    "budget-01": NO_ROUTE,
    "budget-02": NO_ROUTE,
    "budget-03": NO_BUDGET,
    "budget-04": NO_HISTORY,
    "budget-05": NO_BUDGET,
    "budget-06": NO_BUDGET,
    "budget-07": "GET /send-options is not served: the facade answers 404 where the extension answers 422 invalid",
    "scope-01": NO_ROUTE,
    "scope-02": NO_ROUTE,
    "scope-03": NO_ROUTE,
    "scope-04": NO_ROUTE,
    "scope-05": NO_SCOPE,
    "scope-06": NO_ROUTE,
    "scope-07": NO_ROUTE,
    "scope-08": NO_ROUTE,
    "paths-01": NO_ROUTE,
    "paths-02": NO_ROUTE,
    "paths-03": NO_ROUTE,
    "paths-04": NO_REPORT,
    "paths-05": NO_REPORT,
    "paths-06": NO_REPORT,
    "paths-07": NO_REPORT,
    "paths-09": NO_REPORT,
    "paths-10": NO_REPORT,
    "paths-11": NO_REPORT,
    "history-01": NO_LISTED,
    "history-02": NO_LISTED,
    "history-03": NO_REPORT,
    "history-04": NO_LISTED,
    "history-06": NO_LISTED,
    "history-07": NO_LISTED,
    "history-08": NO_LISTED,
    "identities-09": "with sending switched off the facade answers 403 sending_disabled before it asks the core, so a foreign identity is not a 404 as the extension requires",
    "history-09": NO_LISTED,
    "paths-10": NO_REPORT,
    "paths-12": NO_REPORT,
    "paths-13": NO_REPORT,
    "paths-17": NO_REPORT,
    "paths-18": NO_REPORT,
    "paths-19": NO_REPORT,
    "paths-20": NO_REPORT,
    "paths-21": NO_REPORT,
    "paths-22": NO_REPORT,
    "scope-09": NO_ROUTE,
    "scope-10": NO_ROUTE,
    "scope-11": NO_ROUTE,
    "compat-01": NO_HISTORY,
    "compat-02": NO_MEMBERS,
    "relay-01": NO_ROUTE,
    "contacts-01": NO_WRITES_CAPABILITY,
    "contacts-03": NO_WRITES_NODE,
    "contacts-04": NO_WRITES,
    "contacts-05": NO_WRITES,
    "contacts-06": NO_WRITES_NODE,
    "contacts-07": NO_WRITES,
    "contacts-08": NO_WRITES,
    "contacts-09": NO_WRITES,
    "contacts-10": NO_WRITES,
    "contacts-11": NO_WRITES_NODE,
    "contacts-12": NO_WRITES,
    "contacts-13": NO_WRITES_NODE,
    "contacts-16": NO_WRITES_NODE,
    "contacts-17": NO_WRITES,
    "contacts-18": NO_WRITES,
    "contacts-19": NO_WRITES,
    "contacts-20": NO_WRITES_NODE,
    "contacts-21": NO_WRITES,
    "contacts-22": NO_WRITES,
    "contacts-23": NO_WRITES,
    "contacts-24": NO_WRITES,
    "contacts-25": NO_WRITES,
    "contacts-26": NO_WRITES,
    "contacts-27": NO_WRITES,
    "contacts-28": NO_WRITES_NODE,
    "contacts-29": NO_WRITES_NODE,
    "contacts-30": NO_WRITES_NODE,
    "contacts-31": NO_WRITES,
    "contacts-32": NO_WRITES_NODE,
    "contacts-33": NO_WRITES,
    "channels-02": NO_WRITES,
    "channels-03": NO_WRITES,
    "channels-04": NO_WRITES,
    "channels-05": NO_WRITES,
    "channels-06": NO_WRITES,
    "channels-07": NO_WRITES,
    "channels-08": NO_WRITES,
    "channels-09": NO_WRITES,
    "channels-10": NO_WRITES,
    "channels-11": NO_WRITES,
    "channels-12": NO_WRITES,
    "channels-13": NO_WRITES,
    "channels-15": NO_WRITES,
    "channels-16": NO_WRITES,
    "channels-17": NO_WRITES,
    "channels-18": NO_WRITES,
    "channels-19": NO_WRITES,
    "channels-20": NO_WRITES,
    "channels-21": NO_WRITES,
    "channels-22": NO_WRITES,
    "channels-23": NO_WRITES,
    "channels-24": NO_WRITES,
    "channels-25": NO_WRITES,
    "channels-26": NO_WRITES,
    "channels-27": NO_WRITES,
    "channels-28": NO_WRITES,
    "channels-29": NO_WRITES,
    "channels-33": NO_WRITES,
    "push-01": NO_PUSH_CAPABILITY,
    **{f"push-{n:02d}": NO_PUSH for n in range(3, 41) if n != 32},
    "offers-01": NO_OFFERS_CAPABILITY,
    **{f"offers-{n:02d}": NO_OFFERS for n in (2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15)},
}
# case id -> why the runner cannot express it for this target.
NOT_APPLICABLE = {
    "paths-08": "action observe-outbound is not mapped for reader-api",
    "history-05": "unknown switch transmission",
    "paths-14": "action observe-outbound is not mapped for reader-api",
    "paths-15": "action observe-outbound is not mapped for reader-api",
    **{f"relay-{n:02d}": "action set-reachability is not mapped for reader-api" for n in range(2, 27)},
    "contacts-02": "unknown switch contact_channel_writes",
    "contacts-14": "action set-reachability is not mapped for reader-api",
    "contacts-15": "action set-reachability is not mapped for reader-api",
    "channels-01": "unknown switch contact_channel_writes",
    "channels-14": "unknown switch invite_max_uses",
    "channels-30": "unknown switch invite_max_uses",
    "channels-31": "unknown switch invite_max_uses",
    "channels-32": "unknown switch invite_throttle",
    "push-02": "unknown switch web_push",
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
