"""The hand-written request validators agree with the OpenAPI schemas on a battery of bodies."""
import copy

import pytest

from jsonschema import Draft202012Validator, FormatChecker

from mecon_reader_backend import validation as v
from mecon_reader_backend.http_lookup import parse_date_time
from replay import READER


def schema_validator(name):
    """The document's schema with a date-time check: without rfc3339-validator jsonschema checks none, so the rule
    the facade applies (an RFC 3339 instant with an offset) stands in for it."""
    fc = FormatChecker()
    fc.checks("date-time")(lambda x: not isinstance(x, str) or parse_date_time(x) is not None)
    return Draft202012Validator({"$ref": f"urn:{READER.name}#/components/schemas/{name}"}, registry=READER._registry,
                                format_checker=fc)


def _variants(valid: dict) -> list:
    out = [valid, None, [], "x", {}]
    def walk(obj, path):
        for k in list(obj):
            for repl in (None, "", 1, "x" * 129, [], {}, "x" * 255 + "@x"):
                d = copy.deepcopy(valid)
                ref = d
                for p in path:
                    ref = ref[p]
                ref[k] = repl
                out.append(d)
            d = copy.deepcopy(valid)
            ref = d
            for p in path:
                ref = ref[p]
            del ref[k]
            out.append(d)
            d = copy.deepcopy(valid)
            ref = d
            for p in path:
                ref = ref[p]
            ref["extra"] = True
            out.append(d)
            if isinstance(obj[k], dict):
                walk(obj[k], path + [k])
    walk(valid, [])
    return out


SEND = {"client_draft_id": "d", "client_attempt_id": "a", "identity_id": "i",
        "target": {"kind": "contact", "id": "c"}, "content": {"kind": "text", "text": "t"}}
EXTRA = [dict(SEND, target={"kind": "room", "id": "c"}), dict(SEND, content={"kind": "image", "text": "t"}),
         dict(SEND, target={"kind": "channel", "id": "x" * 128})]

REPORT = dict(SEND, local_path="ble", status="transmitted", sent_at="2030-01-01T00:00:00Z")
REPORT_EXTRA = [dict(REPORT, packet_hash=h) for h in ("0123456789abcdef", "0123456789ABCDEF", "0123456789abcde",
                                                      "0123456789abcdeff", "0123456789abcdeg", "0123456789abcde\n")] \
    + [dict(REPORT, status=s) for s in ("transmitted", "acked", "timed_out", "failed", "unknown", "sent", "queued")] \
    + [dict(REPORT, local_path=p) for p in ("ble", "usb", "nfc")] \
    + [dict(REPORT, sent_at=t) for t in ("2030-01-01T00:00:00Z", "2030-01-01T00:00:00+02:00", "yesterday", "2030-01-01")] \
    + [dict(REPORT, scope_id="scp_1"), dict(REPORT, scope_id=""), dict(REPORT, target={"kind": "room", "id": "c"}),
       dict(REPORT, content={"kind": "text", "text": ""})]

BATTERIES = [
    ("LoginRequest", v.login_request, _variants({"email": "a@example.test"})
     + [{"email": "no-at-sign"}, {"email": "a" * 250 + "@x.t"}, {"email": "@"}]),
    ("ReadRequest", v.read_request, _variants({"up_to": "msg_1"}) + [{"up_to": "x" * 128}]),
    ("SendRequest", v.send_request, _variants(SEND) + EXTRA),
    ("LocalSendReport", v.local_send_report, _variants(REPORT) + REPORT_EXTRA),
]


@pytest.mark.parametrize("schema,fn,bodies", BATTERIES, ids=[b[0] for b in BATTERIES])
def test_validator_agrees_with_the_document(schema, fn, bodies):
    val = schema_validator(schema)
    disagreements = []
    for body in bodies:
        want = val.is_valid(body)
        try:
            fn(body)
            got = True
        except v.Invalid:
            got = False
        if want != got:
            disagreements.append((body, want, got))
    assert not disagreements, disagreements[:3]
    assert any(val.is_valid(b) for b in bodies) and not all(val.is_valid(b) for b in bodies)


@pytest.mark.parametrize("value,ok", [(None, True), ("1", True), ("200", True), ("0", False), ("201", False),
                                      ("-1", False), ("x", False), ("1.5", False), ("", False)])
def test_limit_follows_the_document(value, ok):
    try:
        v.limit_param(value)
        assert ok
    except v.Invalid:
        assert not ok
