"""Guards: the replay covers every published case and operation, and the facade matches the document."""
import asyncio
import json

from mecon_reader_backend.app import DECLARED, PREFIX
from replay import CASE_FILES, CASES_DIR, OPS, READER, WORLDS, case_files_on_disk, load_cases, schema_validator

from mecon_reader_backend import create_app
from mecon_reader_backend.fakes import build


def test_every_case_file_on_disk_is_replayed():
    assert sorted(CASE_FILES) == case_files_on_disk()


def test_case_count_equals_the_files():
    on_disk = sum(len(json.loads((CASES_DIR / f"{f}.json").read_text())["cases"]) for f in case_files_on_disk())
    cases = load_cases()
    assert len(cases) == on_disk
    assert len({c["id"] for _, c in cases}) == on_disk


def test_every_operation_is_exercised_by_a_case():
    used = {s["request"]["operation"] for _, c in load_cases() for s in c["steps"] if "request" in s}
    assert used == set(OPS), sorted(set(OPS) ^ used)


def test_every_world_action_is_mapped():
    declared = set(WORLDS["actions"])
    used = {s["action"] for _, c in load_cases() for s in c["steps"] if "action" in s}
    assert used <= declared
    # `observe-outbound`, `observe-echo`, `observe-ack`, `transmit-pending`, `set-reachability` and `set-duty-cycle`
    # belong to the chat send extensions, and `expire-device-writes` and `expire-invites` to the contact and channel
    # writes, and `renew-session`, `receive-direct`, `receive-channel`, `push-service-gone` and `rotate-push-key` to Web
    # Push, and `advance-clock`, `expire-offers`, `withdraw-offer`, `lose-assign-right`, `leave-fleet` and `set-update` to the device assignment offers, which the
    # facade does not serve: they are unmapped here, and the cases that
    # use them are not applicable or fail as listed (tests/test_cases.py).
    assert declared == set(READER.actions) | {"observe-outbound", "observe-echo", "observe-echo-lower", "observe-ack", "transmit-pending", "set-reachability", "set-duty-cycle", "set-owner", "expire-held", "set-already-heard", "expire-device-writes", "expire-invites", "renew-session", "receive-direct", "receive-channel", "push-service-gone", "rotate-push-key", "advance-clock", "expire-offers", "withdraw-offer", "lose-assign-right", "leave-fleet", "set-update"}


def test_every_case_world_exists():
    assert {c["world"] for _, c in load_cases()} <= set(WORLDS["worlds"])


def test_the_facade_routes_every_operation_at_its_documented_path_and_method():
    world, lookup, core = build(WORLDS["worlds"]["two-fleets"])
    app = create_app(lookup, core)
    assert app.state.operations == {op: (o["method"], PREFIX + o["path"]) for op, o in OPS.items()}


def test_the_declared_status_table_matches_the_document():
    assert {op: set(s) for op, s in DECLARED.items()} == {op: o["statuses"] for op, o in OPS.items()}


def test_csrf_operations_are_exactly_the_writes():
    assert {op for op, o in OPS.items() if o["csrf"]} == {"logout", "markConversationRead", "createSendAttempt", "createLease", "reportLocalSend", "addContact", "updateContact", "removeContact", "addChannel", "leaveChannel", "createChannelInvite", "createPushSubscription", "deletePushSubscription", "testPushSubscription", "updatePushPreferences", "acceptAssignmentOffer", "declineAssignmentOffer", "createReport", "createCoverageSource", "recordCoverageConsent", "withdrawCoverageConsent", "rotateCoverageCredential", "revokeCoverageCredential", "registerNativePush", "deregisterNativePush", "submitDiagnostics"}


def test_the_contract_version_matches_the_document():
    from mecon_reader_backend.app import CONTRACT_VERSION
    from replay import OPENAPI
    major, minor = OPENAPI["info"]["version"].split("-")[0].split(".")[:2]
    assert CONTRACT_VERSION == f"{major}.{minor}"


def test_the_session_schema_requires_the_csrf_token_exactly_for_a_cookie_session():
    """Reader API draft 20: the facade's answers are checked against `Session`, which requires `csrf_token` when
    `credential` is absent (a cookie session) and forbids it with `credential: agent_token`."""
    v = schema_validator("Session")
    base = {"user": {"id": "usr_1", "display_name": "A"}, "contract_version": "1.0", "expires_at": "2030-01-31T00:00:00Z",
            "capabilities": {k: "available" for k in ("devices", "messaging", "send", "events", "observations")}}
    csrf = {"csrf_token": "c" * 16}
    assert not list(v.iter_errors({**base, **csrf}))
    assert not list(v.iter_errors({**base, "credential": "agent_token"}))
    assert list(v.iter_errors(base))  # a cookie session without its token
    assert list(v.iter_errors({**base, **csrf, "credential": "agent_token"}))  # a token with a CSRF token
    assert list(v.iter_errors({**base, **csrf, "credential": "session"}))  # no other credential is named
