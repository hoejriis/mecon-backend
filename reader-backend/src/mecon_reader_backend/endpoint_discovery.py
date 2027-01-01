"""The endpoint-discovery routes (contracts/endpoint-discovery/v1) mounted in the Reader facade, slice 1a.

Two public GET routes, served only while `FacadeConfig.endpoint_discovery` is on:

- `/.well-known/mecon/endpoints/v1/catalogue`: the signed catalogue. The full form goes only to a request that carries
  a valid session cookie of this facade (resolved read-only through the session lookup, no CSRF: it is a GET); every
  other request gets the public form. A `Mecon-Invite` header is not supported in this slice: it is neither read nor
  logged, and the public form is returned.
- `/.well-known/mecon/endpoints/v1/identity?nonce=`: a fresh signed answer to a challenge, for the host the request
  arrived for. At most `FacadeConfig.identity_rate_per_min` answers a minute per source address.

The facade holds no key: the core signs both documents (reader-core `endpointCatalogue` and `endpointIdentity`) and the
facade relays them after checking the form, the nonce and the host against the request and the answer against the
contract's schemas (the HTTP adapter does the schema check; a document that fails any check is a 503, never passed on).

Both routes are cross-origin by design (any origin, no credentials) and answer a Private Network Access preflight. The
identity route never reads or sets a cookie. The authenticated Reader API stays same-origin: this module adds no
header to any route but its own two.
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import math
import re
import secrets
import threading
import time
from typing import Any, Awaitable, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from . import validation as v
from .bodies import MAX_BODY_BYTES, BodyTooLarge, read_body, scalar_values_only
from .app import COOKIE, Refusal, _base_headers, _set_cookie, body_too_large, error_response, presented_bearer
from .core_schema import valid
from .ports import Caller, CoreError, ReaderCore
from .sessions import SessionResolver

log = logging.getLogger("mecon_reader_backend.endpoint_discovery")

CATALOGUE_PATH = "/.well-known/mecon/endpoints/v1/catalogue"
IDENTITY_PATH = "/.well-known/mecon/endpoints/v1/identity"
GRANT_PATH = "/api/endpoints/v1/grants"
EXCHANGE_PATH = "/api/endpoints/v1/exchange"
EXCHANGE_RATE_PER_MIN = 60  # per source address, on the exchange only (a grant needs a session, a CSRF token)
INSTANCE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
MAX_ORIGIN = 2048
# The codes a refusal of the exchange may carry from the core: any other is a core fault, answered 503.
GRANT_FORBIDDEN = frozenset({"authorization_stale"})
EXCHANGE_FORBIDDEN = frozenset({"origin_rejected", "foreign_deployment", "unknown_issuer", "bad_signature",
                                "wrong_audience", "grant_expired", "user_not_authorized", "authorization_stale"})
NONCE = re.compile(r"[A-Za-z0-9_-]{8,64}")
HOST = re.compile(r"[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?")
MAX_TRACKED_SOURCES = 100_000

# What every answer of these two routes carries. Any origin may read them and no credential travels with a request that
# does (no Allow-Credentials, never): a browser refuses to expose a credentialed response under `*`.
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Retry-After",
        "X-Content-Type-Options": "nosniff"}
PREFLIGHT_MAX_AGE_S = "600"


class FixedWindowLimiter:
    """At most `limit` admissions per `window_s` per key, counted in fixed windows aligned to the clock.

    `admit` answers None when the request may go on, else the seconds (at least 1) until the key may ask again."""

    def __init__(self, limit: int, window_s: float = 60.0, clock: Callable[[], float] | None = None):
        self.limit, self.window_s = limit, window_s
        self._clock = clock or (lambda: time.time())
        self._seen: dict[str, tuple[int, int]] = {}
        self._lock = threading.Lock()

    def admit(self, key: str) -> int | None:
        now = self._clock()
        window = int(now // self.window_s)
        with self._lock:
            if len(self._seen) > MAX_TRACKED_SOURCES:
                self._seen = {k: wn for k, wn in self._seen.items() if wn[0] == window}
            w, n = self._seen.get(key, (window, 0))
            if w != window:
                w, n = window, 0
            if n >= self.limit:
                return max(1, math.ceil((w + 1) * self.window_s - now))
            self._seen[key] = (w, n + 1)
            return None


def request_host(headers: Any) -> str | None:
    """The host name the request arrived for: the `Host` header, lower case, any port removed. None when it is not a
    plain host name (an IPv6 literal, a trailing dot, nothing). The facade has no rule that trusts a forwarded host, so
    this is the header the proxy passes on unchanged."""
    raw = headers.get("host")
    if not raw or len(raw) > 300:
        return None
    host = raw.strip().lower()
    if host.startswith("["):
        return None
    name, sep, port = host.rpartition(":")
    if sep:
        if not (port.isascii() and port.isdigit() and 1 <= len(port) <= 5):
            return None
        host = name
    return host if HOST.fullmatch(host) else None


_ORIGIN_HOST = re.compile(r"https://([^:/]+)(?::[0-9]{1,5})?")


def _address_literal(origin: str) -> bool:
    """True when the origin's host is an IP address, not a name."""
    m = _ORIGIN_HOST.fullmatch(origin)
    if m is None:
        return True  # not an origin the schema allows: treated as the worse case
    try:
        ipaddress.ip_address(m[1])
    except ValueError:
        return False
    return True


def catalogue_answer_ok(doc: Any, form: str) -> bool:
    """The answer is a catalogue of exactly the form asked, and a public one lists no pinned key and no address
    literal (rule cat-forms). The schema check has already passed in the HTTP adapter."""
    if not isinstance(doc, dict) or doc.get("form") != form:
        return False
    if form == "public":
        for e in doc.get("endpoints", []):
            if e.get("tls", {}).get("mode") != "public_ca" or _address_literal(e.get("origin", "")):
                return False
    return True


def identity_answer_ok(doc: Any, nonce: str, host: str) -> bool:
    """The answer names the nonce and host this request carried: another one is a replay or a bug."""
    return isinstance(doc, dict) and doc.get("nonce") == nonce and doc.get("host") == host


def discovery_routes(sessions: SessionResolver, core: ReaderCore, *, core_timeout_s: float, rate_per_min: int,
                     address_of: Callable[[Request], str],
                     limiter: FixedWindowLimiter | None = None) -> list[Route]:
    limiter = limiter or FixedWindowLimiter(rate_per_min)

    def cors_response(resp: Response) -> Response:
        for k, val in CORS.items():
            resp.headers[k] = val
        return resp

    def preflight(allow_headers: str | None):
        async def handler(request: Request) -> Response:
            h = {"Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Max-Age": PREFLIGHT_MAX_AGE_S,
                 "Vary": "Access-Control-Request-Private-Network", "Cache-Control": "no-store"}
            if allow_headers:
                h["Access-Control-Allow-Headers"] = allow_headers
            if request.headers.get("access-control-request-private-network", "").lower() == "true":
                h["Access-Control-Allow-Private-Network"] = "true"
            return cors_response(Response(status_code=204, headers=h))
        return handler

    def endpoint(name: str, fn: Callable[[Request], Awaitable[Response]]):
        async def handler(request: Request) -> Response:
            rid = "req_" + secrets.token_hex(8)
            try:
                resp = await fn(request)
            except Refusal as r:
                resp = error_response(rid, r)
            except Exception:  # noqa: BLE001
                log.exception("unhandled error in %s", name, extra={"operation": name, "request_id": rid})
                resp = error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
            return cors_response(resp)
        handler.__name__ = name
        return handler

    async def from_core(fn: Awaitable[Any]) -> Any:
        try:
            return await asyncio.wait_for(fn, core_timeout_s)
        except CoreError as e:
            if e.kind == "not_found":
                raise Refusal(404, "not_found", "endpoint discovery is not configured") from None
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None

    async def has_session(request: Request) -> bool:
        """True for a cookie that resolves to a live session of this facade. Any denial, a lookup that cannot
        answer or no cookie at all is False: the public form, never an error and never a cleared cookie. A bearer is no
        session cookie and is ignored."""
        cookie = request.cookies.get(COOKIE)
        if not cookie:
            return False
        try:
            answer = await sessions.resolve(cookie, "read", origin=request.headers.get("origin"),
                                            sec_fetch_site=request.headers.get("sec-fetch-site"),
                                            credential_kind="cookie")
        except Exception:  # noqa: BLE001 - fail closed to the public form
            return False
        return isinstance(answer, Caller)

    async def get_catalogue(request: Request) -> Response:
        # `Mecon-Invite` is not supported in this slice: the header is not read.
        form = "full" if await has_session(request) else "public"
        doc = (await from_core(core.endpoint_catalogue(form)))
        if not catalogue_answer_ok(doc, form):
            log.warning("the core answered a catalogue that is not the %s form asked", form, extra={"form": form})
            raise Refusal(503, "unavailable", "core unavailable", retryable=True)
        # The form depends on the cookie: never shared (`private`), never reused unrevalidated (`no-cache`).
        return JSONResponse(doc, headers={"Cache-Control": "private, no-cache", "Vary": "Cookie"})

    async def get_identity(request: Request) -> Response:
        wait = limiter.admit(address_of(request))
        if wait is not None:
            raise Refusal(429, "throttled", "too many requests from this address", retryable=True,
                          headers={"Retry-After": str(wait)})
        nonce = request.query_params.get("nonce")
        if nonce is None or NONCE.fullmatch(nonce) is None or len(request.query_params.getlist("nonce")) != 1:
            raise Refusal(400, "invalid", "nonce must be 8 to 64 characters of A-Z a-z 0-9 _ -")
        host = request_host(request.headers)
        if host is None:
            raise Refusal(400, "invalid", "the request's Host is not a plain host name")
        doc = await from_core(core.endpoint_identity(nonce, host))
        if not identity_answer_ok(doc, nonce, host):
            log.warning("the core answered an identity that does not name this nonce and host")
            raise Refusal(503, "unavailable", "core unavailable", retryable=True)
        return JSONResponse(doc, headers={"Cache-Control": "no-store"})

    return [
        Route(CATALOGUE_PATH, endpoint("getEndpointCatalogue", get_catalogue), methods=["GET"]),
        Route(CATALOGUE_PATH, endpoint("preflightEndpointCatalogue", preflight("Mecon-Invite")), methods=["OPTIONS"]),
        Route(IDENTITY_PATH, endpoint("getEndpointIdentity", get_identity), methods=["GET"]),
        Route(IDENTITY_PATH, endpoint("preflightEndpointIdentity", preflight(None)), methods=["OPTIONS"]),
    ]


def exchange_routes(authenticate: Callable[[Request, str], Awaitable[Caller]], core: ReaderCore, *, cookie_secure: bool,
                    core_timeout_s: float, address_of: Callable[[Request], str],
                    limiter: FixedWindowLimiter | None = None, max_body_bytes: int = MAX_BODY_BYTES) -> list[Route]:
    """`POST /api/endpoints/v1/grants` and `POST /api/endpoints/v1/exchange` (contracts/endpoint-discovery/v1, rules
    `wire-grant` and `wire-exchange`; reader-core `issueEndpointGrant` and `acceptEndpointGrant`).

    The grant route is an ordinary state-changing request with the session cookie: the Reader API's cookie, CSRF token
    and Origin rule through `authenticate(request, "write")`. A bearer is refused (403 `forbidden`) before anything is
    looked up: an agent token never makes a session, so it never has a grant. The exchange route has no cookie and no
    CSRF token: the signed grant is the credential, the core checks the request's Origin against its allow-list (the
    facade sends it as it came), at most `EXCHANGE_RATE_PER_MIN` requests a minute per source address. The new session
    is set as the cookie of a sign-in; its credential is in no body, no log and no header but `Set-Cookie`. Nothing of a
    grant is logged: not the grant, not its `jti`.

    Both are same-origin routes: no CORS header, no preflight."""
    limiter = limiter or FixedWindowLimiter(EXCHANGE_RATE_PER_MIN)

    def endpoint(name: str, fn: Callable[[Request], Awaitable[Response]]):
        async def handler(request: Request) -> Response:
            rid = "req_" + secrets.token_hex(8)
            try:
                resp = await fn(request)
            except Refusal as r:
                return error_response(rid, r)
            except BodyTooLarge:
                return error_response(rid, body_too_large())
            except v.Invalid as e:
                return error_response(rid, Refusal(422, "invalid", f"request failed validation at {e.where}"))
            except Exception:  # noqa: BLE001 - never the grant or the session in a log line
                log.warning("unhandled error in %s", name, extra={"operation": name, "request_id": rid})
                return error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
            for k, val in _base_headers().items():
                resp.headers.setdefault(k, val)
            return resp
        handler.__name__ = name
        return handler

    async def call(fn: Awaitable[Any], forbidden: frozenset[str], *, replayed: bool = False, invalid: bool = False,
                   session: bool = False) -> Any:
        """The core's answer, or the facade's refusal for what the core refused. A refusal the operation does not
        declare (`forbidden` codes, `replayed`, `invalid`) is a core fault: 503, never passed on. `session`: the
        operation has a caller, so a session that ended after the lookup is a 401 that clears the cookie."""
        try:
            return await asyncio.wait_for(fn, core_timeout_s)
        except CoreError as e:
            if session and e.code == "session_ended":  # the session ended after the lookup answered
                raise Refusal(401, "unauthenticated", "no valid session", clear_cookie=True) from None
            if e.kind == "forbidden" and e.code in forbidden:
                raise Refusal(403, e.code, e.code.replace("_", " ")) from None
            if replayed and e.kind == "conflict" and e.code == "grant_replayed":
                raise Refusal(409, "grant_replayed", "grant replayed") from None
            if e.kind == "not_found" and e.code == "not_found":
                raise Refusal(404, "not_found", "endpoint discovery is not configured") from None
            if invalid and e.kind == "invalid" and e.code == "invalid":
                raise Refusal(422, "invalid", "not an instance of this deployment") from None
            if e.code != "core_unavailable":
                log.warning("the core refused an exchange step with %s, which the contract does not declare", e.kind,
                            extra={"code": e.kind})
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None

    async def json_object(request: Request, member: str) -> dict:
        raw = await read_body(request, max_body_bytes)
        try:
            body = scalar_values_only(json.loads(raw))
        except (ValueError, UnicodeDecodeError, RecursionError):
            raise v.Invalid("body") from None
        if not isinstance(body, dict) or set(body) != {member}:
            raise v.Invalid("body")
        return body

    async def post_grant(request: Request) -> Response:
        if presented_bearer(request)[0]:
            raise Refusal(403, "forbidden", "a grant is for a session, not an access token")
        caller = await authenticate(request, "write")
        body = await json_object(request, "audience_instance_id")
        audience = body["audience_instance_id"]
        if not isinstance(audience, str) or INSTANCE_ID.fullmatch(audience) is None:
            raise v.Invalid("body.audience_instance_id")
        grant = await call(core.issue_endpoint_grant(caller, audience), GRANT_FORBIDDEN,
                           invalid=True, session=True)
        if not valid("EndpointGrantDocument", grant):
            log.warning("the core answered a grant that breaks the contract")
            raise Refusal(503, "unavailable", "core unavailable", retryable=True)
        return JSONResponse(grant)

    async def post_exchange(request: Request) -> Response:
        retry_in = limiter.admit(address_of(request))
        if retry_in is not None:
            raise Refusal(429, "throttled", "too many exchanges from this address", retryable=True,
                          headers={"Retry-After": str(retry_in)})
        body = await json_object(request, "grant")
        grant = body["grant"]
        if not valid("EndpointGrantDocument", grant):
            raise v.Invalid("body.grant")
        origin = request.headers.get("origin")
        done = await call(core.accept_endpoint_grant(grant, origin if origin is None or len(origin) <= MAX_ORIGIN
                                                     else None), EXCHANGE_FORBIDDEN,
                          replayed=True)
        resp = JSONResponse({"expires": int(done.expires_at.timestamp())})
        _set_cookie(resp, done.credential, done.expires_at, cookie_secure)
        return resp

    return [Route(GRANT_PATH, endpoint("postEndpointGrant", post_grant), methods=["POST"]),
            Route(EXCHANGE_PATH, endpoint("postEndpointExchange", post_exchange), methods=["POST"])]
