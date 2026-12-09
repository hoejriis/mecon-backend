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

PK = "0f" * 32
KEY = "9f" * 16
CONTACT_ADD = {"identity_id": "idn_1", "source": {"kind": "contact", "contact_id": "cnt_1"}}
CONTACT_ADD_EXTRA = [dict(CONTACT_ADD, source=src) for src in (
    {"kind": "public_key", "public_key": PK, "name": "Fay"}, {"kind": "public_key", "public_key": PK, "name": ""},
    {"kind": "public_key", "public_key": PK, "name": "n" * 32}, {"kind": "public_key", "public_key": PK, "name": "n" * 33},
    {"kind": "public_key", "public_key": PK.upper(), "name": "Fay"}, {"kind": "public_key", "public_key": PK[:-1], "name": "Fay"},
{"kind": "public_key", "public_key": PK},
    {"kind": "link", "link": "mecon-contact:v1?key=" + PK + "&name=Fay"}, {"kind": "link", "link": ""},
    {"kind": "link", "link": "x" * 512}, {"kind": "link", "link": "x" * 513}, {"kind": "node", "id": "x"},
    {"kind": "contact"}, {"kind": "contact", "contact_id": "cnt_1", "extra": 1}, "cnt_1", {})]
CONTACT_UPDATE = {"label": "Bobby", "favourite": True, "expected_revision": 0}
CONTACT_UPDATE_EXTRA = [{"label": None}, {"label": ""}, {"label": "l" * 64}, {"label": "l" * 65}, {"favourite": False},
                        {"favourite": "yes"}, {"expected_revision": 1}, {"label": "a", "expected_revision": -1},
                        {"label": "a", "expected_revision": 1.5}, {"label": "a", "expected_revision": True}, {},
                        {"label": "a", "display_name": "x"}]
CHANNEL_ADD = {"identity_id": "idn_1", "source": {"kind": "catalogue", "channel_id": "chn_1"}}
CHANNEL_ADD_EXTRA = [dict(CHANNEL_ADD, source=src) for src in (
    {"kind": "key", "name": "Ops", "key": KEY}, {"kind": "key", "name": "", "key": KEY},
    {"kind": "key", "name": "n" * 33, "key": KEY}, {"kind": "key", "name": "Ops", "key": KEY.upper()},
    {"kind": "key", "name": "Ops", "key": KEY[:-1]},
    {"kind": "key", "name": "Ops", "key": KEY, "slot": 3}, {"kind": "key", "name": "Ops"},
    {"kind": "invite", "invite": "mecon-channel:v1?invite=" + "A" * 22}, {"kind": "invite", "invite": ""},
    {"kind": "invite", "invite": "x" * 512}, {"kind": "invite", "invite": "x" * 513}, {"kind": "invite"},
    {"kind": "key"}, {"kind": "catalogue"}, {})]
INVITE_REQUEST = {"expires_in_s": 3600, "max_uses": 2}
INVITE_EXTRA = [{}, {"expires_in_s": 0}, {"expires_in_s": 1}, {"expires_in_s": 604800}, {"expires_in_s": 604801},
                {"expires_in_s": 1.5}, {"expires_in_s": True}, {"max_uses": 0}, {"max_uses": 1}, {"max_uses": 10 ** 6},
                {"max_uses": "2"}, {"max_uses": 2.0}]

BATTERIES = [
    ("LoginRequest", v.login_request, _variants({"email": "a@example.test"})
     + [{"email": "no-at-sign"}, {"email": "a" * 250 + "@x.t"}, {"email": "@"}]),
    ("ReadRequest", v.read_request, _variants({"up_to": "msg_1"}) + [{"up_to": "x" * 128}]),
    ("SendRequest", v.send_request, _variants(SEND) + EXTRA),
    ("LocalSendReport", v.local_send_report, _variants(REPORT) + REPORT_EXTRA),
    ("ContactAdd", v.contact_add, _variants(CONTACT_ADD) + CONTACT_ADD_EXTRA),
    ("ContactUpdate", v.contact_update, _variants(CONTACT_UPDATE) + CONTACT_UPDATE_EXTRA),
    ("ChannelAdd", v.channel_add, _variants(CHANNEL_ADD) + CHANNEL_ADD_EXTRA),
    ("ChannelInviteRequest", v.channel_invite_request, _variants(INVITE_REQUEST) + INVITE_EXTRA),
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


def test_a_key_with_a_trailing_newline_is_refused_though_python_jsonschema_lets_a_dollar_match_before_it():
    for body in (dict(CONTACT_ADD, source={"kind": "public_key", "public_key": PK + "\n", "name": "Fay"}),
                 dict(CHANNEL_ADD, source={"kind": "key", "name": "Ops", "key": KEY + "\n"})):
        fn = v.contact_add if "public_key" in body["source"] else v.channel_add
        with pytest.raises(v.Invalid):
            fn(body)
