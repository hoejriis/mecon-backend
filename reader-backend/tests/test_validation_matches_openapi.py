"""The hand-written request validators agree with the OpenAPI schemas on a battery of bodies."""
import base64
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

# A real P-256 point, public and test-only: the private scalar is SHA-256("mecon-backend public test key: push
# subscription a") mod n, the key of contracts/reader-api/v1/cases/push.json.
P256DH = "BHNjNJgPWxZTziLOOZ0f2tinUnw0cYcR7mIY5-LAAhHwzu08Pd8tdalBcTFF7-YJvL2UprYsK_ALGrYbwOrW0Gk"
AUTH = "S" * 22
PUSH_CREATE = {"endpoint": "https://push.example.test/send/a-1", "keys": {"p256dh": P256DH, "auth": AUTH},
               "expiration_time": 1893456000000, "key_id": "vapid_1"}
PUSH_CREATE_EXTRA = [dict(PUSH_CREATE, endpoint=e) for e in ("x" * 8, "x" * 9, "x" * 2048, "x" * 2049, "https://a", 5)] \
    + [dict(PUSH_CREATE, keys=k) for k in (
        {"p256dh": P256DH[:-1], "auth": AUTH}, {"p256dh": P256DH + "A", "auth": AUTH}, {"p256dh": P256DH, "auth": AUTH[:-1]},
        {"p256dh": P256DH, "auth": AUTH + "A"}, {"p256dh": P256DH[:5] + "+" + P256DH[6:], "auth": AUTH},
        {"p256dh": P256DH, "auth": AUTH.replace("S", "=", 1)}, {"p256dh": P256DH, "auth": AUTH, "x": "y"}, {"p256dh": P256DH})] \
    + [dict(PUSH_CREATE, expiration_time=t) for t in (None, 0, -1, 1.5, 2.0, True, "1")] \
    + [{k: v for k, v in PUSH_CREATE.items() if k not in ("expiration_time", "key_id")}]
PUSH_PREFS = {"direct": True, "channels": False, "muted_conversation_ids": ["cnv_1", "cnv_2"], "expected_revision": 0}
PUSH_PREFS_EXTRA = [{"direct": False}, {"channels": True}, {"muted_conversation_ids": []}, {"expected_revision": 1},
                    {"direct": True, "expected_revision": 0}, {"direct": 1}, {"channels": "yes"}, {"channels": None},
                    {"muted_conversation_ids": ["a", "a"]}, {"muted_conversation_ids": ["a"] * 2},
                    {"muted_conversation_ids": ["c%d" % i for i in range(500)]},
                    {"muted_conversation_ids": ["c%d" % i for i in range(501)]}, {"muted_conversation_ids": [""]},
                    {"muted_conversation_ids": ["x" * 129]}, {"muted_conversation_ids": [1]}, {"muted_conversation_ids": "a"},
                    {"direct": True, "expected_revision": -1}, {"direct": True, "expected_revision": 1.5},
                    {"direct": True, "expected_revision": 2.0}, {"direct": True, "expected_revision": True}]

REPORT_MSG = {"target": "message", "conversation_id": "cnv_1", "message_id": "msg_1", "reason": "spam"}
REPORT_CON = {"target": "contact", "conversation_id": "cnv_1", "contact_id": "cnt_1", "reason": "abuse"}
REPORT_REQ_EXTRA = [REPORT_CON, dict(REPORT_MSG, note="x"), dict(REPORT_MSG, note="x" * 1000), dict(REPORT_MSG, note="x" * 1001),
                    dict(REPORT_MSG, note=""), dict(REPORT_MSG, note=None), dict(REPORT_MSG, note=5),
                    dict(REPORT_CON, note="y" * 1000), dict(REPORT_CON, note="y" * 1001)] \
    + [dict(REPORT_MSG, reason=r) for r in ("spam", "abuse", "harassment", "illegal", "other", "Spam", "", None, 1, "fraud")] \
    + [dict(REPORT_MSG, target=t) for t in ("contact", "conversation", "", None)] \
    + [dict(REPORT_CON, target=t) for t in ("conversation", "other", "")] \
    + [{"target": "other", "conversation_id": "cnv_1", "reason": "spam"}] \
    + [dict(REPORT_MSG, contact_id="cnt_1"), dict(REPORT_CON, message_id="msg_1"),
       {k: v for k, v in REPORT_MSG.items() if k != "message_id"}, {k: v for k, v in REPORT_CON.items() if k != "contact_id"},
       {k: v for k, v in REPORT_MSG.items() if k != "conversation_id"}, {k: v for k, v in REPORT_MSG.items() if k != "reason"},
       {k: v for k, v in REPORT_MSG.items() if k != "target"}, dict(REPORT_MSG, extra=1),
       dict(REPORT_MSG, message_id=""), dict(REPORT_MSG, message_id="x" * 128), dict(REPORT_MSG, message_id="x" * 129),
       dict(REPORT_MSG, conversation_id=5), dict(REPORT_CON, contact_id=None), {}]

NATIVE = {"platform": "apns", "token": "a1" * 32, "app_id": "com.example.reader", "environment": "production"}
NATIVE_EXTRA = [dict(NATIVE, environment="sandbox"), dict(NATIVE, environment="staging"), dict(NATIVE, environment=""),
                dict(NATIVE, platform="fcm"), dict(NATIVE, platform="x" * 32), dict(NATIVE, platform="x" * 33),
                dict(NATIVE, token="x" * 512), dict(NATIVE, token="x" * 513), dict(NATIVE, token="short"),
                dict(NATIVE, app_id="a"), dict(NATIVE, app_id="a" * 155), dict(NATIVE, app_id="a" * 156),
                dict(NATIVE, app_id="com.example reader"), dict(NATIVE, app_id="com.example/reader"),
                dict(NATIVE, app_id="com_example"),
                dict(NATIVE, extra="x")]

DIAG_RECORD = {"at": "2030-01-01T00:00:00Z", "kind": "request", "path": "/conversations/{id}", "status": 200,
               "duration_ms": 120, "error_class": "URLError.timedOut", "request_id": "00000000-0000-4000-8000-000000000001",
               "app_version": "1.0.0", "app_build": "100"}


def _diag(**kw):
    return {"records": [{**DIAG_RECORD, **kw}]}


DIAG = [{"records": r} for r in ([], [DIAG_RECORD] * 200, [DIAG_RECORD] * 201, [DIAG_RECORD, {}], {}, None)] \
    + [{"records": [DIAG_RECORD], "extra": 1}, {}, [], None] \
    + [{"records": [r]} for r in _variants(DIAG_RECORD)] \
    + [_diag(at=t) for t in ("2030-01-01T00:00:00.123456789+01:00", "2030-01-01t00:00:00z", "2030-01-01", "2030-01-01T00:00:00",
                             "2030-13-01T00:00:00Z", "0001-01-01T00:00:00+23:59", "9999-12-31T23:59:59-23:59", "2030-01-01 00:00:00Z")] \
    + [_diag(kind=k) for k in ("phase", "stall", "error", "Phase", "other")] \
    + [_diag(path=p) for p in ("/events", "/v1/devices/{device_id}", "/v123/x", "/conversations/12345", "/conversations/", "events", "/a?b=c",
                               "/Fay", "/abcdefab-abcd-", "/abcdefab-abcd-abcd", "/" + "a" * 40, "/" + "a" * 41,
                               ("/" + "a" * 31) * 8, ("/" + "a" * 31) * 8 + "/a", "/{Id}", "/{id", "/a//b")] \
    + [_diag(status=n) for n in (None, 99, 100, 599, 600, 200.0, 200.5, True)] \
    + [_diag(duration_ms=n) for n in (0, -1, 600000, 600001, 1.0, 1.5, False)] \
    + [_diag(error_class=e) for e in ("E", "E" * 64, "E" * 65, "a b", "1E", None)] \
    + [_diag(request_id=r) for r in ("ABCDEFAB-0000-4000-8000-00000000000F", "0" * 32, None)] \
    + [_diag(app_version=t) for t in ("1" * 32, "1" * 33, "\u00e9" * 32)] + [_diag(app_build=t) for t in ("1" * 32, "1" * 33)]

BATTERIES = [
    ("DiagnosticsBatch", v.diagnostics_batch, DIAG),
    ("ReportRequest", v.report_request, _variants(REPORT_MSG) + REPORT_REQ_EXTRA),
    ("LoginRequest", v.login_request, _variants({"email": "a@example.test"})
     + [{"email": "no-at-sign"}, {"email": "a" * 250 + "@x.t"}, {"email": "@"}]),
    ("ReadRequest", v.read_request, _variants({"up_to": "msg_1"}) + [{"up_to": "x" * 128}]),
    ("SendRequest", v.send_request, _variants(SEND) + EXTRA),
    ("LocalSendReport", v.local_send_report, _variants(REPORT) + REPORT_EXTRA),
    ("ContactAdd", v.contact_add, _variants(CONTACT_ADD) + CONTACT_ADD_EXTRA),
    ("ContactUpdate", v.contact_update, _variants(CONTACT_UPDATE) + CONTACT_UPDATE_EXTRA),
    ("ChannelAdd", v.channel_add, _variants(CHANNEL_ADD) + CHANNEL_ADD_EXTRA),
    ("ChannelInviteRequest", v.channel_invite_request, _variants(INVITE_REQUEST) + INVITE_EXTRA),
    ("PushSubscriptionCreate", v.push_subscription_create, _variants(PUSH_CREATE) + PUSH_CREATE_EXTRA),
    ("PushPreferencesUpdate", v.push_preferences_update, _variants(PUSH_PREFS) + PUSH_PREFS_EXTRA),
    ("NativePushRequest", v.native_push_request, _variants(NATIVE) + NATIVE_EXTRA),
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


def test_a_subscription_key_with_a_trailing_newline_is_refused_though_python_jsonschema_lets_a_dollar_match_before_it():
    for keys in ({"p256dh": P256DH + "\n", "auth": AUTH}, {"p256dh": P256DH, "auth": AUTH + "\n"}):
        with pytest.raises(v.Invalid):
            v.push_subscription_create(dict(PUSH_CREATE, keys=keys))



def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


_P256 = base64.urlsafe_b64decode(P256DH + "=")
_FIELD = 2**256 - 2**224 + 2**192 + 2**96 - 1
# (0, y0) is on P-256. Its x written as 0 + p names the same point reduced, an encoding a push service refuses.
_Y0 = pow(0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B, (_FIELD + 1) // 4, _FIELD)
X0_POINT = _b64u(b"\x04" + bytes(32) + _Y0.to_bytes(32, "big"))
NOT_A_POINT = {
    "the prefix 0x05": _b64u(b"\x05" + _P256[1:]),
    "the compressed prefix 0x02 on 65 bytes": _b64u(b"\x02" + _P256[1:]),
    "a point off the curve": _b64u(_P256[:-1] + bytes([_P256[-1] ^ 1])),
    "an x coordinate not below the field prime": _b64u(b"\x04" + _FIELD.to_bytes(32, "big") + _Y0.to_bytes(32, "big")),
}


def test_a_p256dh_must_be_an_uncompressed_p256_point_which_the_document_pattern_cannot_say():
    val = schema_validator("PushSubscriptionCreate")
    assert v.is_p256_point(P256DH) and v.is_p256_point(X0_POINT)
    for why, key in NOT_A_POINT.items():
        body = dict(PUSH_CREATE, keys={"p256dh": key, "auth": AUTH})
        assert len(key) == 87 and val.is_valid(body), why  # the schema's pattern lets it through ...
        assert not v.is_p256_point(key), why
        with pytest.raises(v.Invalid) as e:  # ... and the facade refuses it, naming the field and never the key
            v.push_subscription_create(body)
        assert e.value.where == "body.keys.p256dh" and key not in str(e.value), why


def test_an_app_id_with_a_trailing_newline_is_refused_though_python_jsonschema_lets_a_dollar_match_before_it():
    body = dict(NATIVE, app_id="com.example.reader\n")
    assert schema_validator("NativePushRequest").is_valid(body)  # the python library's reading of `$`
    with pytest.raises(v.Invalid):
        v.native_push_request(body)
