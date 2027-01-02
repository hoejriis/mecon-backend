"""No request body is read past its bound, 1 MiB unless configured (Issue #486): 413 on every operation that takes JSON.

A declared Content-Length over the bound is refused before anything is read. The bytes are counted too, so a wrong
length or none (a chunked body) changes nothing.
"""
import asyncio
import dataclasses
import json
import pathlib
import re

import pytest

import mecon_reader_backend
from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.bodies import MAX_BODY_BYTES
from mecon_reader_backend.endpoint_discovery import EXCHANGE_PATH, GRANT_PATH
from mecon_reader_backend.fakes import FakeTokenCore, build
from mecon_reader_backend.ports import Caller
from mecon_reader_backend.tokens import PREFIX as TOKENS_PREFIX
from replay import BASE, SAME_ORIGIN, WORLDS
from test_body_unicode import RecordingCoverage

BOUND = 2000
TOO_LARGE = {"code": "body_too_large", "message": "the request body is too large", "retryable": False}


def world(bound=BOUND):
    w, lookup, core = build(WORLDS["worlds"]["two-fleets"])
    w.reader_origins = (SAME_ORIGIN,)
    app = create_app(WithWrites(lookup), core, FacadeConfig(reader_origins=(SAME_ORIGIN,), max_body_bytes=bound, endpoint_discovery=True),
                     token_core=FakeTokenCore(w), coverage_core=RecordingCoverage())
    return w, app


async def ask(app, path, chunks, headers=(), method="POST"):
    """One request in the server's own terms: (status, body, how many chunks were read)."""
    left, sent = list(chunks), []

    async def receive():
        chunk = left.pop(0)
        return {"type": "http.request", "body": chunk, "more_body": bool(left)}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "https", "path": path,
             "raw_path": path.encode(), "root_path": "", "query_string": b"", "client": ("192.0.2.1", 1), "server": ("reader.example.test", 443),
             "headers": [(k.lower().encode(), val.encode()) for k, val in (("host", BASE.split("//")[1]), *headers)]}
    await app(scope, receive, send)
    raw = b"".join(m.get("body", b"") for m in sent)
    return sent[0]["status"], json.loads(raw) if raw[:1] == b"{" else raw, len(chunks) - len(left)


async def signed_in(w, app, user="alice"):
    cookie = (("cookie", f"{COOKIE}={w.mint_session(user).credential}"), ("origin", SAME_ORIGIN))
    _, session, _ = await ask(app, PREFIX + "/session", [b""], cookie, "GET")
    return (*cookie, ("x-csrf-token", session["csrf_token"]), ("content-type", "application/json"), ("idempotency-key", "att_b1"))


def padded(size):
    """A sign-in request of exactly `size` bytes: JSON may end in spaces."""
    return json.dumps({"email": "nobody@example.test"}).encode().ljust(size)


def login(chunks, *headers, bound=BOUND):
    _, app = world(bound)
    return asyncio.run(ask(app, PREFIX + "/login", chunks, (("origin", SAME_ORIGIN), *headers)))


def refused(answer):
    status, body, _ = answer
    return status == 413 and {k: body[k] for k in TOO_LARGE} == TOO_LARGE and set(body) == {*TOO_LARGE, "request_id"}


@pytest.mark.parametrize("size", [100, BOUND])
def test_a_body_up_to_the_bound_is_served(size):
    assert login([padded(size)], ("content-length", str(size)))[0] == 202
    assert login([padded(size)[:60], padded(size)[60:]])[0] == 202  # chunked: no length


def test_one_byte_over_is_refused_unread():
    answer = login([padded(BOUND + 1)], ("content-length", str(BOUND + 1)))
    assert refused(answer) and answer[2] == 0


def test_the_default_bound_is_one_mebibyte():
    assert MAX_BODY_BYTES == FacadeConfig().max_body_bytes == 1024 * 1024


@pytest.mark.parametrize("declared", [[], ["5"], [str(BOUND)], ["-1"], ["x"], ["\u00b2"]])
def test_the_bytes_count_whatever_the_length_says(declared):
    chunks = [b" " * 1000] * 5
    answer = login(chunks, *(("content-length", d) for d in declared))
    assert refused(answer) and answer[2] == 3  # stops at the chunk that passes the bound


def test_a_length_of_very_many_digits_is_refused_unread():
    answer = login([padded(100)], ("content-length", "9" * 5000))
    assert refused(answer) and answer[2] == 0


class WithWrites:
    """The lookup, with the optional writes used here available, so each route gets as far as its body."""

    def __init__(self, inner):
        self.inner = inner

    def __getattr__(self, name):
        return getattr(self.inner, name)

    async def resolve(self, *args, **kw):
        c = await self.inner.resolve(*args, **kw)
        names = ("contact_channel_writes", "coverage_sources")
        return dataclasses.replace(c, capabilities={**c.capabilities, **{n: "available" for n in names}}) if isinstance(c, Caller) else c


SIGNED_IN = [  # one route for each way a handler reads its body
    ("POST", PREFIX + "/send-attempts"), ("PATCH", PREFIX + "/contacts/ct_1"), ("POST", PREFIX + "/channels/ch_1/invites"),
    ("POST", PREFIX + "/leases"), ("POST", PREFIX + "/coverage-sources"), ("POST", GRANT_PATH), ("POST", EXCHANGE_PATH),
]


@pytest.mark.parametrize("method,path", SIGNED_IN)
@pytest.mark.parametrize("declared", [True, False])
def test_every_route_with_a_body_has_the_bound(method, path, declared):
    w, app = world()

    async def go():
        headers = await signed_in(w, app)
        length = (("content-length", "5000"),) if declared else ()
        return await ask(app, path, [b" " * 1000] * 5, (*headers, *length), method)

    answer = asyncio.run(go())
    assert refused(answer), answer
    assert answer[2] == (0 if declared else 3)


def test_a_mint_keeps_its_own_smaller_bound_and_answer():
    w, app = world(MAX_BODY_BYTES)

    async def go():
        return await ask(app, TOKENS_PREFIX + "/tokens", [b" " * 10_000] * 5, await signed_in(w, app, "dora"))

    status, body, read = asyncio.run(go())
    assert (status, body["code"], read) == (422, "invalid_value", 2)


def test_no_other_code_reads_a_body():
    src = pathlib.Path(mecon_reader_backend.__file__).parent
    readers = {p.name for p in src.rglob("*.py") if re.search(r"request\.(body|stream|json|form)\(", p.read_text(encoding="utf-8"))}
    assert readers == {"bodies.py"}
