"""The Reader API facade: a Starlette app over the SessionLookup and ReaderCore ports."""
from __future__ import annotations

import asyncio
import html
import ipaddress
import json
import logging
import re
import secrets
import time
from dataclasses import dataclass, field
import weakref
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable

from urllib.parse import parse_qsl

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from .accesslog import AccessLog
from .bodies import MAX_BODY_BYTES, MAX_DIAGNOSTICS_BYTES, BodyTooLarge, read_body, scalar_values_only
from . import validation as v
from .ports import (Caller, CoreError, Denied, EventCore, LoginPoll, ObservationScope, Page, ReaderCore, ReceptionStore,
                    SessionLookup, TokenCore, CoverageCore, DiagnosticsCore, NativePushCore, OperatorReadsCore)
from .logring import Ring
from .sessions import SessionResolver
from .sse import event_stream
from .version import build_info, version_route

log = logging.getLogger("mecon_reader_backend")
access_log = logging.getLogger("mecon_reader_backend.access")

PREFIX = "/api/reader/v1"
COOKIE = "__Host-mecon_session"
CONTRACT_VERSION = "1.0"

KIND_STATUS = {"not_found": 404, "forbidden": 403, "conflict": 409, "unavailable": 503, "invalid": 422,
               "gone": 410, "throttled": 429}

PAGE_OPERATIONS = frozenset({"openLoginLink", "confirmLoginLink", "getLoginLinkScript"})  # these answer HTML for a person

# The statuses each operation declares in openapi.yaml (tests/test_guards.py checks this table
# against the document). A core answer whose status an operation does not declare is not passed on.
DECLARED: dict[str, frozenset[int]] = {
    "getHealth": frozenset({200}),
    "startLogin": frozenset({202, 403, 422}),
    "pollLogin": frozenset({200}),
    "openLoginLink": frozenset({200}),
    "confirmLoginLink": frozenset({200, 303, 403, 404, 429, 503}),
    "confirmLogin": frozenset({204, 403, 404, 409, 422, 429, 503}),
    "getLoginLinkScript": frozenset({200}),
    "getSession": frozenset({200, 401, 503}),
    "logout": frozenset({204, 401, 403, 503}),
    "listDevices": frozenset({200, 401, 422, 429, 503}),
    "listIdentities": frozenset({200, 401, 429, 503}),
    "listConversations": frozenset({200, 401, 422, 429, 503}),
    "getConversation": frozenset({200, 401, 404, 429, 503}),
    "markConversationRead": frozenset({204, 401, 403, 404, 422, 429, 503}),
    "listMessages": frozenset({200, 401, 404, 422, 429, 503}),
    "listContacts": frozenset({200, 401, 422, 429, 503}),
    "listChannels": frozenset({200, 401, 429, 503}),
    "createSendAttempt": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "getSendAttempt": frozenset({200, 401, 404, 429, 503}),
    "getSendOptions": frozenset({200, 401, 404, 422, 429, 503}),
    "reportLocalSend": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "addContact": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "updateContact": frozenset({200, 401, 403, 404, 409, 422, 429, 503}),
    "removeContact": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "listChannelCatalogue": frozenset({200, 401, 404, 429, 503}),
    "addChannel": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "leaveChannel": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "createChannelInvite": frozenset({201, 401, 403, 404, 422, 429, 503}),
    "getDeviceWrite": frozenset({200, 401, 404, 429, 503}),
    "getPushKey": frozenset({200, 401, 404, 429, 503}),
    "listPushSubscriptions": frozenset({200, 401, 404, 429, 503}),
    "createPushSubscription": frozenset({200, 201, 401, 403, 404, 422, 429, 503}),
    "deletePushSubscription": frozenset({204, 401, 403, 404, 429, 503}),
    "testPushSubscription": frozenset({202, 401, 403, 404, 429, 503}),
    "getPushPreferences": frozenset({200, 401, 404, 429, 503}),
    "updatePushPreferences": frozenset({200, 401, 403, 404, 409, 422, 429, 503}),
    "registerNativePush": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "deregisterNativePush": frozenset({204, 401, 403, 404, 422, 429, 503}),
    "submitDiagnostics": frozenset({202, 401, 403, 404, 413, 422, 429, 503}),
    "createReport": frozenset({200, 201, 401, 403, 404, 422, 429, 503}),
    "listAssignmentOffers": frozenset({200, 401, 404, 429, 503}),
    "acceptAssignmentOffer": frozenset({200, 401, 403, 404, 409, 422, 429, 503}),
    "declineAssignmentOffer": frozenset({200, 401, 403, 404, 409, 422, 429, 503}),
    "listCoverageSources": frozenset({200, 401, 404, 429, 503}),
    "createCoverageSource": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "getCoverageSource": frozenset({200, 401, 404, 429, 503}),
    "recordCoverageConsent": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "withdrawCoverageConsent": frozenset({200, 401, 403, 404, 409, 422, 429, 503}),
    "rotateCoverageCredential": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),
    "revokeCoverageCredential": frozenset({200, 401, 403, 404, 429, 503}),
    "streamEvents": frozenset({200, 401, 410, 422, 429, 503}),
    "createLease": frozenset({200, 401, 403, 404, 422, 429, 503}),
    "listLeaseKeys": frozenset({200, 401, 404, 429, 503}),
}

# The operations with a limit of their own (429 `throttled`). Reader API draft 20 declares a 429 on every operation that
# reads or writes data through the session, for an agent token's `rate_limited`; on the others a `throttled` is a 503.
OWN_LIMIT = frozenset({"listConversations", "listMessages", "createSendAttempt", "reportLocalSend", "createChannelInvite",
                       "testPushSubscription", "createLease", "submitDiagnostics"})


@dataclass
class FacadeConfig:
    reader_origins: tuple[str, ...] = ("https://reader.example.test",)  # login Origin allow-list (the core's list)
    login_origin_precheck: bool = True  # the core checks the login Origin on its own either way
    contract_version: str = CONTRACT_VERSION
    heartbeat_s: float = 25.0
    observation_poll_s: float = 1.0  # how often an open observation stream reads and re-asks the scope
    lookup_cache_s: float = 5.0
    lookup_cache_max: int = 10_000
    lookup_timeout_s: float = 2.0
    core_timeout_s: float = 10.0
    max_body_bytes: int = MAX_BODY_BYTES  # a larger request body is refused with 413 (Issue #486)
    feed_down_close_s: float = 30.0  # open streams close once the revocation feed is down this long
    feed_retry_s: float = 1.0
    cookie_secure: bool = True  # off only with test_mode: create_app refuses it otherwise
    test_mode: bool = False  # a local test (plain-http cookies allowed); never in a deployment
    # Proxies (addresses or CIDR networks) whose X-Forwarded-For the facade believes, to derive the browser's
    # address for the core's per-client login limits. Empty: the connection's peer address is the client's. A
    # deployment behind the Proxy must list it, or every browser shares the Proxy's address and one limit; an
    # X-Forwarded-For from a peer not on the list is ignored and logged (at most once a minute).
    trusted_proxies: tuple[str, ...] = ()
    login_decoy_lifetime_s: int = 900  # the expires_at of the 202 answered when the core says rate_limited
    reader_home: str = "/"  # where a sign-in link's confirmation sends a browser it signed in (same origin)
    max_streams_per_user: int = 5  # concurrent GET /events streams per user; one more ends that user's oldest
    # Endpoint discovery (contracts/endpoint-discovery/v1, slice 1a): the two public routes under /.well-known/mecon/. Off
    # by default; on, the core must serve the two endpoint-discovery operations of reader-core draft 17 (a core that does
    # not answers 404 and so do the routes). The identity route answers at most this many requests a minute per source.
    endpoint_discovery: bool = False
    identity_rate_per_min: int = 600
    extra: dict[str, Any] = field(default_factory=dict)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Refusal(Exception):
    def __init__(self, status: int, code: str, message: str, retryable: bool = False,
                 clear_cookie: bool = False, headers: dict[str, str] | None = None,
                 extra: dict[str, Any] | None = None):
        self.status, self.code, self.message, self.retryable = status, code, message, retryable
        self.extra = extra or {}  # further members of the Error body (a send refusal's `budget`, `used_bytes`)
        self.clear_cookie, self.headers = clear_cookie, headers or {}


def body_too_large() -> Refusal:
    """Any operation's answer to a body over the bound, as the proxy in front gives one: 413, and nothing was done."""
    return Refusal(413, "body_too_large", "the request body is too large")


def _base_headers() -> dict[str, str]:
    # Every answer is private or per-request: none may be stored by a cache.
    return {"Cache-Control": "no-store"}


def error_response(request_id: str, r: Refusal) -> Response:
    body = {"code": r.code, "message": r.message, "request_id": request_id, "retryable": r.retryable, **r.extra}
    headers = _base_headers() | r.headers
    resp = JSONResponse(body, status_code=r.status, headers=headers)
    if r.clear_cookie:
        _clear_cookie(resp)
    return resp


def _set_cookie(resp: Response, credential: str, expires_at: datetime | None, secure: bool) -> None:
    max_age = None
    if expires_at is not None:
        max_age = max(0, int((expires_at - datetime.now(timezone.utc)).total_seconds()))
    # Host-only: no Domain attribute. __Host- requires Secure and Path=/.
    resp.set_cookie(COOKIE, credential, max_age=max_age, path="/", secure=secure, httponly=True, samesite="strict")


# ---- the sign-in link pages (Reader API drafts 18 and 19) ----
# Plain HTML for a person: no inline script or style; the one script is the facade's own same-origin file, which moves
# the token from the URL fragment into the form's hidden field. The token is never logged, and the pages are never
# cached or sent on as a referrer.

LINK_FORM_MAX_BYTES = 4096
PAGE_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; form-action 'self'; "
                                           "frame-ancestors 'none'; base-uri 'none'"}
PAGE_TEXT = {
    200: ("Confirm sign-in", "Confirm that you want to sign in to the MECON Reader. If you did not ask for this, "
                             "close the page."),
    404: ("Link not valid", "This sign-in link is not valid. It may have been used already or have expired. "
                            "Ask for a new one from the Reader."),
    403: ("Not confirmed", "This confirmation did not come from the Reader's own page, so nothing was approved."),
    429: ("Too many attempts", "Too many sign-in confirmations came from here. Wait a while and open the link again."),
    503: ("Try again later", "Sign-in cannot be confirmed right now. Open the link again in a few minutes."),
}
ACTIVATED_TEXT = ("Account active", "Your account is active. Sign in from the MECON Reader with your address. "
                                    "This browser is not signed in.")
# The link page's script: the token is in the URL fragment, which no server or log sees; this moves it into the form
# and takes it out of the address bar. Served from the facade's own origin, so the page needs no inline script.
LINK_SCRIPT = (
    "(function () {\n"
    "  var m = /(?:^|&)token=([A-Za-z0-9_-]{16,128})(?:&|$)/.exec(location.hash.slice(1));\n"
    "  var field = document.getElementById('token');\n"
    "  if (m && field) { field.value = m[1]; document.getElementById('confirm').disabled = false; }\n"
    "  if (location.hash) { history.replaceState(null, '', location.pathname); }\n"
    "})();\n")


def approved_page(code: str, requested_at: datetime | None) -> HTMLResponse:
    when = f" It was started at {iso(requested_at)}." if requested_at else ""
    body = ('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<meta name="referrer" content="no-referrer"><title>Confirmation code</title></head><body><main>'
            '<h1>Confirmation code</h1><p>Type this code into the MECON Reader that asked to sign in:</p>'
            f'<p><strong>{html.escape(code)}</strong></p>'
            f'<p>{html.escape(when)} This browser is not signed in. If you did not ask to sign in, close this page '
            'and do not type the code anywhere.</p></main></body></html>')
    return HTMLResponse(body, status_code=200, headers=PAGE_HEADERS)


def html_page(status: int, title: str, text: str, form_token: str | None = None,
              headers: dict[str, str] | None = None) -> HTMLResponse:
    form = ""
    if form_token is not None:
        # The token arrives in the URL fragment; the page's script fills it in (an empty form approves nothing).
        form = (f'<form method="post" action="{PREFIX}/login/link">'
                f'<input type="hidden" id="token" name="token" value="{html.escape(form_token, quote=True)}">'
                '<button type="submit" id="confirm" disabled>Confirm sign-in</button></form>'
                f'<script src="{PREFIX}/login/link/script.js"></script>')
    body = ('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<meta name="referrer" content="no-referrer">'
            f'<title>{html.escape(title)}</title></head><body><main><h1>{html.escape(title)}</h1>'
            f'<p>{html.escape(text)}</p>{form}</main></body></html>')
    return HTMLResponse(body, status_code=status, headers=PAGE_HEADERS | (headers or {}))


def status_page(status: int, headers: dict[str, str] | None = None) -> HTMLResponse:
    return html_page(status, *PAGE_TEXT[status], headers=headers)


def _clear_cookie(resp: Response) -> None:
    resp.set_cookie(COOKIE, "", max_age=0, expires=0, path="/", secure=True, httponly=True, samesite="strict")


# An agent token (access-tokens v1) is presented as `Authorization: Bearer <token>` (RFC 6750's b64token). A header
# whose scheme is Bearer but which is not exactly that, or more than one Authorization header, is a malformed bearer.
BEARER = re.compile(r"[Bb][Ee][Aa][Rr][Ee][Rr] +([A-Za-z0-9._~+/-]+=*)")


def presented_bearer(request: Request) -> tuple[bool, str | None]:
    """(whether the request presents a bearer, its token when it is well formed). A header of another scheme is not a
    bearer and is ignored, as before."""
    values = request.headers.getlist("authorization")
    if not any(v.strip().lower().partition(" ")[0] == "bearer" for v in values):
        return False, None
    m = BEARER.fullmatch(values[0].strip()) if len(values) == 1 else None
    return True, (m[1] if m else None)


def is_bearer(request: Request) -> bool:
    """The request presented a bearer: no cookie is ever set or cleared on its answer."""
    return getattr(request.state, "bearer", False) is True


def login_origin_allowed(origin: str | None, sec_fetch_site: str | None, allow: tuple[str, ...]) -> bool:
    """The core's login Origin rule, mirrored so the pre-check never refuses what the core accepts:
    the Origin (any trailing "/" stripped) is on the allow-list, OR Sec-Fetch-Site is "same-origin"."""
    return (origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"


def _ip(s: str | None):
    try:
        return ipaddress.ip_address(s.strip()) if s else None
    except ValueError:
        return None


def client_address(peer: str | None, forwarded_for: str | None, trusted: tuple) -> str:
    """The browser's IP address. The peer is the client unless it is a trusted proxy; then X-Forwarded-For is read
    from the right, past trusted proxies, and the first other address is the client. A hop that is not an IP
    literal stops the walk at the last address known good. With no usable peer the answer is 0.0.0.0, so such
    clients share one login limit rather than escape it."""
    def is_trusted(a) -> bool:
        return any(a in net for net in trusted)
    addr = _ip(peer)
    if addr is None:
        return "0.0.0.0"
    if not is_trusted(addr) or not forwarded_for:
        return str(addr)
    for hop in reversed(forwarded_for.split(",")):
        a = _ip(hop)
        if a is None:
            break
        addr = a
        if not is_trusted(a):
            break
    return str(addr)


def _page(p: Page) -> dict[str, Any]:
    return {"items": p.items, "next_cursor": p.next_cursor, "as_of": iso(p.as_of)}



def create_app(lookup: SessionLookup, core: ReaderCore, config: FacadeConfig | None = None, *,
               observation_scope: ObservationScope | None = None,
               reception_store: ReceptionStore | None = None,
               token_core: TokenCore | None = None,
               operator_reads_core: OperatorReadsCore | None = None,
               coverage_core: CoverageCore | None = None,
               native_push_core: NativePushCore | None = None,
               event_core: EventCore | None = None, log_ring: Ring | None = None,
               diagnostics_core: DiagnosticsCore | None = None) -> Starlette:
    """The Reader API app. Given both observation ports it also serves contracts/observations/v1; given a token core,
    the access-token routes of contracts/access-tokens/v1; given an event core and this process's log ring, readEvents of
    contracts/admin-api/v1. `operator_reads_core` mounts the job, enrolment and broker status reads
    (`operator_reads.py`)."""
    cfg = config or FacadeConfig()
    if not cfg.cookie_secure and not cfg.test_mode:
        raise ValueError("cookie_secure is off outside test mode: the session cookie must be Secure")
    trusted = tuple(ipaddress.ip_network(n, strict=False) for n in cfg.trusted_proxies)
    untrusted_xff = {"logged_at": None}
    open_streams: dict[str, list[asyncio.Event]] = {}  # user_id -> its open GET /events streams, oldest first
    sessions = SessionResolver(lookup, cache_s=cfg.lookup_cache_s, cache_max=cfg.lookup_cache_max, timeout_s=cfg.lookup_timeout_s,
                               feed_retry_s=cfg.feed_retry_s)

    def refuse_denial(d: Denied) -> Refusal:
        if d.reason in ("expired", "revoked", "unknown"):
            return Refusal(401, "unauthenticated", "no valid session", clear_cookie=True)
        if d.reason == "csrf_failed":
            return Refusal(403, "csrf_failed", "missing or wrong CSRF token")
        if d.reason == "origin_rejected":
            return Refusal(403, "origin_rejected", "origin not allowed")
        if d.reason == "authorization_stale":  # session lookup draft 11: a write on an exchanged session, core stale
            return Refusal(403, "authorization_stale", "this endpoint cannot confirm your authorization right now")
        if d.reason == "out_of_scope":  # session lookup draft 9: a write with a read agent token; no cookie to touch
            return Refusal(403, "forbidden", "outside the token's scope")
        # core_unavailable, and anything unexpected: never serve on a lookup error.
        return Refusal(503, "unavailable", "session lookup unavailable", retryable=True)

    async def authenticate(request: Request, purpose: str) -> Caller:
        presented, bearer = presented_bearer(request)
        cookie = request.cookies.get(COOKIE)
        if presented:
            request.state.bearer = True  # from here on no answer to this request sets or clears a cookie
            if cookie:
                # Both a cookie and a bearer: refused, so the credential a request acts with is never ambiguous.
                raise Refusal(401, "unauthenticated", "present one credential: a session cookie or a bearer token")
            if bearer is None:
                raise Refusal(401, "unauthenticated", "malformed bearer token")
            credential, kind = bearer, "agent_token"
        else:
            if not cookie:
                raise Refusal(401, "unauthenticated", "no session")
            credential, kind = cookie, "cookie"
        request.state.credential = (credential, kind)  # an observation stream resolves it again on every read
        # Every lookup carries the request's Origin and Sec-Fetch-Site; a write with a cookie also carries its CSRF
        # token. A bearer's lookup checks neither (the resolver sends it no CSRF token).
        answer = await sessions.resolve(credential, purpose,
                                        csrf_token=request.headers.get("x-csrf-token") if purpose == "write" else None,
                                        origin=request.headers.get("origin"),
                                        sec_fetch_site=request.headers.get("sec-fetch-site"),
                                        credential_kind=kind)
        if isinstance(answer, Denied):
            raise refuse_denial(answer)
        request.state.account = answer.user_id  # for the access line
        return answer

    async def json_body(request: Request) -> Any:
        return parsed(await read_body(request, cfg.max_body_bytes))

    def parsed(raw: bytes) -> Any:
        try:
            return scalar_values_only(json.loads(raw))
        except (ValueError, UnicodeDecodeError):
            raise v.Invalid("body") from None

    async def call_core(op: str, fn: Awaitable[Any]) -> Any:
        try:
            return await asyncio.wait_for(fn, cfg.core_timeout_s)
        except CoreError as e:
            if e.code == "session_ended":
                # The session ended after the lookup answered (a cached Caller): as a session that no longer resolves.
                raise Refusal(401, "unauthenticated", "no valid session", clear_cookie=True) from None
            if e.code == "core_unavailable":
                raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None
            if e.code == "rate_limited" and 429 in DECLARED[op]:
                # An agent token over its per-minute limit: Reader API draft 20 declares it on every route that reads
                # or writes data through the session. Where it is not declared (logout) it is a 503, below.
                raise Refusal(429, "rate_limited", "too many requests", retryable=True,
                              headers={"Retry-After": str(e.retry_after_s or 60)}) from None
            if e.kind == "not_found" and 404 not in DECLARED[op] and 403 in DECLARED[op]:
                # A send to an identity or target the caller cannot use: refused, never an existence oracle.
                raise Refusal(403, "forbidden", "not permitted") from None
            status = KIND_STATUS[e.kind]
            if status not in DECLARED[op] or (e.kind == "throttled" and op not in OWN_LIMIT):
                if e.kind in ("forbidden", "not_found") and 404 in DECLARED[op]:
                    status, code = 404, "not_found"  # never an existence oracle
                    raise Refusal(404, code, "not found") from None
                log.warning("core answered %s for %s, which does not declare it", e.kind, op,
                            extra={"operation": op, "code": e.kind})
                raise Refusal(503, "unavailable", "temporarily unavailable", retryable=True) from None
            headers = {"Retry-After": str(e.retry_after_s)} if e.kind == "throttled" and e.retry_after_s else None
            raise Refusal(status, e.code, e.message, e.retryable, headers=headers, extra=e.extra) from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None

    def endpoint(op: str, fn: Callable[[Request], Awaitable[Response]]):
        async def handler(request: Request) -> Response:
            rid = request.state.request_id
            try:
                resp = await fn(request)
            except Refusal as r:
                if is_bearer(request):
                    r.clear_cookie = False  # a bearer has no cookie: nothing is cleared for it
                return error_response(rid, r)
            except BodyTooLarge:
                return error_response(rid, body_too_large())
            except v.Invalid as e:
                return error_response(rid, Refusal(422, "invalid", f"request failed validation at {e.where}"))
            except Exception:  # noqa: BLE001
                log.exception("unhandled error in %s", op, extra={"operation": op, "request_id": rid})
                return error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
            for k, val in _base_headers().items():
                resp.headers.setdefault(k, val)
            return resp
        handler.__name__ = op
        return handler

    def page_endpoint(op: str, fn: Callable[[Request], Awaitable[Response]]):
        """An operation that answers HTML pages: never a JSON error, never the token in a log line."""
        async def handler(request: Request) -> Response:
            try:
                return await fn(request)
            except Exception as exc:  # noqa: BLE001
                log.warning("unhandled error in %s: %s", op, type(exc).__name__,
                            extra={"operation": op, "error": type(exc).__name__, "request_id": request.state.request_id})
                return status_page(503)
        handler.__name__ = op
        return handler

    def address_of(request: Request) -> str:
        peer = request.client.host if request.client else None
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            p = _ip(peer)
            if p is None or not any(p in net for net in trusted):
                now = time.monotonic()
                if untrusted_xff["logged_at"] is None or now - untrusted_xff["logged_at"] >= 60:
                    untrusted_xff["logged_at"] = now
                    log.warning("X-Forwarded-For from a peer that is not a trusted proxy was ignored; behind a "
                                "proxy, list it in trusted_proxies, or every browser shares one login limit")
        return client_address(peer, forwarded, trusted)

    def reserve_stream(user_id: str) -> tuple[asyncio.Event, Callable[[], None]]:
        """Count one GET /events stream against the user's cap. Over the cap the user's oldest stream is told to
        end (its event is set), so the newest wins and nothing is refused. The returned release is idempotent."""
        ended = asyncio.Event()
        streams = open_streams.setdefault(user_id, [])
        streams.append(ended)
        while len(streams) > cfg.max_streams_per_user:
            streams.pop(0).set()

        def release() -> None:
            mine = open_streams.get(user_id)
            if mine is not None and ended in mine:
                mine.remove(ended)
                if not mine:
                    del open_streams[user_id]
        return ended, release

    async def capped(gen, release):
        try:
            async for chunk in gen:
                yield chunk
        finally:
            release()

    def ok(body: Any, status: int = 200) -> Response:
        return JSONResponse(body, status_code=status)

    # ---- session ----

    build = build_info()

    async def get_health(request: Request) -> Response:
        try:
            h = await asyncio.wait_for(core.health(), cfg.core_timeout_s)
            body = {"status": h.get("status", "degraded"), "commit": h.get("commit")}
            if body["status"] not in ("ok", "degraded"):
                body["status"] = "degraded"
        except Exception:  # noqa: BLE001 - the facade is up; the core is not
            body = {"status": "degraded", "commit": None}
        # A lookup adapter that tracks its state (HttpSessionLookup) reports it; Health allows extra members.
        # /health is unauthenticated, so only unknown, ok or unavailable: a refused service token (a configuration
        # fault, logged at ERROR by the adapter) shows here as unavailable and is never named.
        lookup_state = getattr(lookup, "health_state", None)
        if isinstance(lookup_state, str):
            body["session_lookup"] = lookup_state if lookup_state in ("unknown", "ok") else "unavailable"
        # `commit` is the core's; this is the facade's own build, which a proxy that forwards only the API still shows.
        body["facade_commit"] = build["commit"]
        return ok(body)

    async def start_login(request: Request) -> Response:
        # Pre-session, so no lookup: the core checks the Origin against its own allow-list. The facade's
        # pre-check only refuses early, before the core is reached.
        if cfg.login_origin_precheck and not login_origin_allowed(
                request.headers.get("origin"), request.headers.get("sec-fetch-site"), cfg.reader_origins):
            raise Refusal(403, "origin_rejected", "origin not allowed")
        body = v.login_request(await json_body(request))

        async def start() -> dict[str, Any]:
            try:
                return await core.start_login(body["email"], origin=request.headers.get("origin"),
                                              sec_fetch_site=request.headers.get("sec-fetch-site"),
                                              client_address=address_of(request))
            except CoreError as e:
                if e.kind != "throttled":
                    raise
                # Over the core's limit for this address: the same 202, no mail (no throttling oracle).
                expires = datetime.now(timezone.utc) + timedelta(seconds=cfg.login_decoy_lifetime_s)
                return {"request_id": secrets.token_urlsafe(24), "poll_after_ms": 2000, "expires_at": iso(expires)}
        return ok(await call_core("startLogin", start()), 202)

    async def poll_login(request: Request) -> Response:
        rid = request.path_params["request_id"]
        if not v.login_request_id(rid):
            return ok({"state": "expired"})  # malformed ids read expired at once
        async def poll_once():
            try:
                return await core.poll_login(rid, client_address=address_of(request))
            except CoreError as e:
                if e.kind != "throttled":
                    raise
                return LoginPoll("pending", poll_after_ms=2000)  # over the limit reads pending (no oracle)
        poll = await call_core("pollLogin", poll_once())
        body: dict[str, Any] = {"state": poll.state}
        if poll.poll_after_ms is not None:
            body["poll_after_ms"] = poll.poll_after_ms
        return ok(body)  # never a cookie: confirm_login releases the session on the code

    async def confirm_login(request: Request) -> Response:
        rid = request.path_params["request_id"]
        origin, site = request.headers.get("origin"), request.headers.get("sec-fetch-site")
        if cfg.login_origin_precheck and not login_origin_allowed(origin, site, cfg.reader_origins):
            raise Refusal(403, "origin_rejected", "origin not allowed")
        body = await json_body(request)
        if not isinstance(body, dict) or set(body) != {"code"} or not isinstance(body["code"], str) \
                or not 1 <= len(body["code"]) <= 32:
            raise v.Invalid("body.code")
        if not v.login_request_id(rid):
            raise Refusal(404, "not_found", "no login to confirm")

        async def confirm():
            try:
                return await core.confirm_login(rid, body["code"], client_address=address_of(request))
            except CoreError as e:
                if e.kind == "throttled":
                    raise Refusal(429, "throttled", "too many attempts", retryable=True,
                                  headers={"Retry-After": str(e.retry_after_s or 60)}) from None
                raise
        done = await call_core("confirmLogin", confirm())
        resp = Response(status_code=204)
        _set_cookie(resp, done.credential, done.expires_at, cfg.cookie_secure)
        return resp

    async def open_login_link(request: Request) -> Response:
        # Approves nothing and reaches no core: a mail scanner or a link preview that fetches the link changes nothing.
        # The token is in the URL fragment, which the browser never sends: a `token` query parameter is ignored.
        return html_page(200, *PAGE_TEXT[200], form_token="")

    async def link_script(request: Request) -> Response:
        return Response(LINK_SCRIPT, media_type="text/javascript",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    async def link_form_token(request: Request) -> str | None:
        """The one `token` of a urlencoded form within LINK_FORM_MAX_BYTES; None for anything else."""
        media = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if media != "application/x-www-form-urlencoded":
            return None
        try:
            raw = await read_body(request, LINK_FORM_MAX_BYTES)
        except BodyTooLarge:
            return None
        try:
            pairs = parse_qsl(raw.decode("ascii"), keep_blank_values=True, strict_parsing=True,
                              max_num_fields=4)
        except (UnicodeDecodeError, ValueError):
            return None
        if len(pairs) != 1 or pairs[0][0] != "token" or not v.link_token(pairs[0][1]):
            return None
        return pairs[0][1]

    async def confirm_login_link(request: Request) -> Response:
        origin, site = request.headers.get("origin"), request.headers.get("sec-fetch-site")
        if cfg.login_origin_precheck and not login_origin_allowed(origin, site, cfg.reader_origins):
            return status_page(403)
        token = await link_form_token(request)
        if token is None:
            return status_page(404)
        try:
            approval = await asyncio.wait_for(
                core.approve_link(token, origin=origin, sec_fetch_site=site, client_address=address_of(request)),
                cfg.core_timeout_s)
        except CoreError as e:
            if e.kind == "not_found":
                return status_page(404)
            if e.kind == "forbidden" and e.code == "origin_rejected":
                return status_page(403)
            if e.kind == "throttled":
                return status_page(429, {"Retry-After": str(e.retry_after_s or 60)})
            return status_page(503)
        except (asyncio.TimeoutError, ConnectionError, OSError):
            return status_page(503)
        if approval.outcome == "approved" and approval.credential is None and approval.code:
            return approved_page(approval.code, approval.requested_at)
        if approval.outcome == "activated" and approval.credential is None:
            return html_page(200, *ACTIVATED_TEXT)
        if approval.outcome == "signed_in" and approval.credential:
            resp = Response(status_code=303, headers={"Location": cfg.reader_home, "Cache-Control": "no-store",
                                                      "Referrer-Policy": "no-referrer"})
            _set_cookie(resp, approval.credential, approval.expires_at, cfg.cookie_secure)
            return resp
        log.warning("core answered a link approval the facade cannot use")
        return status_page(503)

    async def get_session(request: Request) -> Response:
        c = await authenticate(request, "session")
        body = {"user": {"id": c.user_id, "display_name": c.display_name},
                "capabilities": dict(c.capabilities), "contract_version": cfg.contract_version,
                "csrf_token": c.csrf_token, "expires_at": iso(c.expires_at)}
        if c.credential == "agent_token":
            # Reader API draft 20: an agent token's session names its credential and carries no CSRF token (its
            # lookup returns none, and a bearer request is not checked for one).
            del body["csrf_token"]
            body["credential"] = "agent_token"
        return ok(body)

    async def logout(request: Request) -> Response:
        c = await authenticate(request, "write")
        if c.credential == "agent_token":
            # A token ends by its minter's revoke (POST /api/tokens/v1/tokens/{id}/revoke), never by a sign-out.
            raise Refusal(403, "forbidden", "a token is not signed out; its minter revokes it")
        await call_core("logout", core.logout(c))
        sessions.revoke_local(c.session_ref)
        resp = Response(status_code=204)
        _clear_cookie(resp)
        return resp

    # ---- reads ----

    def paged(op: str, method: str):
        async def h(request: Request) -> Response:
            c = await authenticate(request, "read")
            cursor = v.cursor_param(request.query_params.get("cursor"))
            limit = v.limit_param(request.query_params.get("limit"))
            return ok(_page(await call_core(op, getattr(core, method)(c, cursor, limit))))
        return h

    def whole(op: str, method: str):
        async def h(request: Request) -> Response:
            c = await authenticate(request, "read")
            return ok(_page(await call_core(op, getattr(core, method)(c))))
        return h

    async def get_conversation(request: Request) -> Response:
        c = await authenticate(request, "read")
        cid = v.opaque_id(request.path_params["conversation_id"], "path.conversation_id")
        return ok(await call_core("getConversation", core.get_conversation(c, cid)))

    async def list_messages(request: Request) -> Response:
        c = await authenticate(request, "read")
        cid = v.opaque_id(request.path_params["conversation_id"], "path.conversation_id")
        cursor = v.cursor_param(request.query_params.get("cursor"))
        limit = v.limit_param(request.query_params.get("limit"))
        return ok(_page(await call_core("listMessages", core.list_messages(c, cid, cursor, limit))))

    async def mark_read(request: Request) -> Response:
        c = await authenticate(request, "write")
        cid = v.opaque_id(request.path_params["conversation_id"], "path.conversation_id")
        body = v.read_request(await json_body(request))
        await call_core("markConversationRead", core.mark_read(c, cid, body["up_to"]))
        return Response(status_code=204)

    # ---- sends ----

    async def create_send(request: Request) -> Response:
        c = await authenticate(request, "write")
        body = v.send_request(await json_body(request))
        key = request.headers.get("idempotency-key")
        if key is None:
            raise v.Invalid("header.Idempotency-Key")
        v.opaque_id(key, "header.Idempotency-Key")
        if key != body["client_attempt_id"]:
            raise v.Invalid("header.Idempotency-Key (must equal client_attempt_id)")
        res = await call_core("createSendAttempt", core.create_send_attempt(c, body))
        return ok(res.attempt, 201 if res.created else 200)

    async def get_send(request: Request) -> Response:
        c = await authenticate(request, "read")
        aid = v.opaque_id(request.path_params["attempt_id"], "path.attempt_id")
        return ok(await call_core("getSendAttempt", core.get_send_attempt(c, aid)))

    # ---- chat send extensions ----
    # Served only while the session's lookup says `capabilities.send_extensions` is `available`; otherwise the facade
    # answers what a Backend without the extensions answers (404 `not_found`, after the session). The facade validates
    # the request against the Reader API's schema, checks `Idempotency-Key` as it does for a send, forwards, and maps the
    # status: scope, switches and throttles are the core's.

    def require_send_extensions(c: Caller) -> None:
        if c.capabilities.get("send_extensions") != "available":
            raise Refusal(404, "not_found", "the chat send extensions are not served")

    async def get_send_options(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_send_extensions(c)
        q = v.send_options_query(request.query_params)
        res = await call_core("getSendOptions", core.get_send_options(
            c, q["identity_id"], {"kind": q["target_kind"], "id": q["target_id"]}, q.get("scope_id")))
        return ok(res)

    async def report_local_send(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_send_extensions(c)
        body = v.local_send_report(await json_body(request))
        key = request.headers.get("idempotency-key")
        if key is None:
            raise v.Invalid("header.Idempotency-Key")
        v.opaque_id(key, "header.Idempotency-Key")
        if key != body["client_attempt_id"]:
            raise v.Invalid("header.Idempotency-Key (must equal client_attempt_id)")
        res = await call_core("reportLocalSend", core.report_local_send(c, body))
        return ok(res.record, 201 if res.created else 200)

    # ---- contact and channel writes ----
    # Served only while the session's lookup says `capabilities.contact_channel_writes` is `available`; otherwise the
    # facade answers what a Backend without them answers (404 `not_found`, after the session, before the body is read).
    # It validates the request against the Reader API's schema, checks `Idempotency-Key` where the Reader API requires
    # one, forwards, and maps the status: authorization, the device rules, the queue and the invite limits are the core's.
    # A channel key is passed to the core and nowhere else: no message, log line or answer of the facade holds it.

    def require_contact_channel_writes(c: Caller) -> None:
        if c.capabilities.get("contact_channel_writes") != "available":
            raise Refusal(404, "not_found", "the contact and channel writes are not served")

    def idempotency_key(request: Request) -> str:
        key = request.headers.get("idempotency-key")
        if key is None:
            raise v.Invalid("header.Idempotency-Key")
        return v.opaque_id(key, "header.Idempotency-Key")

    async def add_contact(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_contact_channel_writes(c)
        body = v.contact_add(await json_body(request))
        res = await call_core("addContact", core.add_contact(c, idempotency_key(request), body))
        return ok(res.answer, 201 if res.created else 200)

    async def update_contact(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_contact_channel_writes(c)
        cid = v.opaque_id(request.path_params["contact_id"], "path.contact_id")
        body = v.contact_update(await json_body(request))
        return ok(await call_core("updateContact", core.update_contact(c, cid, body)))

    async def remove_contact(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_contact_channel_writes(c)
        cid = v.opaque_id(request.path_params["contact_id"], "path.contact_id")
        identity = v.required_query_id(request.query_params, "identity_id")
        res = await call_core("removeContact", core.remove_contact(c, cid, identity, idempotency_key(request)))
        return ok(res.answer, 201 if res.created else 200)

    async def list_channel_catalogue(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_contact_channel_writes(c)
        return ok(_page(await call_core("listChannelCatalogue", core.list_channel_catalogue(c))))

    async def add_channel(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_contact_channel_writes(c)
        body = v.channel_add(await json_body(request))
        res = await call_core("addChannel", core.add_channel(c, idempotency_key(request), body))
        return ok(res.answer, 201 if res.created else 200)

    async def leave_channel(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_contact_channel_writes(c)
        chid = v.opaque_id(request.path_params["channel_id"], "path.channel_id")
        identity = v.required_query_id(request.query_params, "identity_id")
        res = await call_core("leaveChannel", core.leave_channel(c, chid, identity, idempotency_key(request)))
        return ok(res.answer, 201 if res.created else 200)

    async def create_channel_invite(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_contact_channel_writes(c)
        chid = v.opaque_id(request.path_params["channel_id"], "path.channel_id")
        raw = await read_body(request, cfg.max_body_bytes)
        asked = v.channel_invite_request(parsed(raw)) if raw else None  # the body is optional
        return ok(await call_core("createChannelInvite", core.create_channel_invite(c, chid, asked)), 201)

    async def get_device_write(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_contact_channel_writes(c)
        wid = v.opaque_id(request.path_params["write_id"], "path.write_id")
        return ok(await call_core("getDeviceWrite", core.get_device_write(c, wid)))

    # ---- Web Push ----
    # Served only while the session's lookup says `capabilities.web_push` is `available`; otherwise the facade answers what
    # a Backend without Web Push answers (404 `not_found`, after the session, before the body is read). It validates the
    # request against the Reader API's schema, forwards and maps the status: the push service allowlist, the check of an
    # endpoint, the binding to the session, the preferences and the test push with its throttle are the core's. The facade
    # delivers no push. A subscription's endpoint and keys are passed to the core and nowhere else: no message, log line
    # or answer of the facade holds them.

    def require_web_push(c: Caller) -> None:
        if c.capabilities.get("web_push") != "available":
            raise Refusal(404, "not_found", "Web Push operations are not served")

    async def get_push_key(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_web_push(c)
        return ok(await call_core("getPushKey", core.get_push_key(c)))

    async def list_push_subscriptions(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_web_push(c)
        return ok(_page(await call_core("listPushSubscriptions", core.list_push_subscriptions(c))))

    async def create_push_subscription(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_web_push(c)
        body = v.push_subscription_create(await json_body(request))
        res = await call_core("createPushSubscription", core.create_push_subscription(c, body))
        return ok(res.answer, 201 if res.created else 200)

    async def delete_push_subscription(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_web_push(c)
        sid = v.opaque_id(request.path_params["subscription_id"], "path.subscription_id")
        await call_core("deletePushSubscription", core.delete_push_subscription(c, sid))
        return Response(status_code=204)

    async def test_push_subscription(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_web_push(c)
        sid = v.opaque_id(request.path_params["subscription_id"], "path.subscription_id")
        return ok(await call_core("testPushSubscription", core.test_push_subscription(c, sid)), 202)

    async def get_push_preferences(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_web_push(c)
        return ok(await call_core("getPushPreferences", core.get_push_preferences(c)))

    async def update_push_preferences(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_web_push(c)
        body = v.push_preferences_update(await json_body(request))
        return ok(await call_core("updatePushPreferences", core.update_push_preferences(c, body)))

    # ---- native push tokens ----
    # Served only while the session's lookup says `capabilities.push_native` is `available` (and a core is wired);
    # otherwise 404 `not_found` after the session, before the body is read. The facade checks the body's shape against
    # the Reader API's schema and forwards it; the platform, the token's shape, who holds the token and the binding to
    # the session are the core's. The facade sends nothing. The token is passed to the core and nowhere else: no message,
    # log line or answer of the facade carries it.

    def require_native_push(c: Caller) -> NativePushCore:
        if native_push_core is None or c.capabilities.get("push_native") != "available":
            raise Refusal(404, "not_found", "native push tokens are not served")
        return native_push_core

    async def register_native_push(request: Request) -> Response:
        c = await authenticate(request, "write")
        npc = require_native_push(c)
        body = v.native_push_request(await json_body(request))
        res = await call_core("registerNativePush", npc.register(c, body))
        return ok(res.body, res.status)

    async def deregister_native_push(request: Request) -> Response:
        c = await authenticate(request, "write")
        npc = require_native_push(c)
        body = v.native_push_request(await json_body(request))
        await call_core("deregisterNativePush", npc.deregister(c, body))
        return Response(status_code=204)

    # ---- app diagnostics ----
    # In the contract's order: the session, CSRF and Origin; no agent token (403); 404 with no core wired, before the
    # body is read; 64 KiB (413 `payload_too_large`, this operation's own bound and code); the schema (422). The core
    # stores the batch and holds the hourly limit; a core that does not serve the operation answers the same 404.

    async def submit_diagnostics(request: Request) -> Response:
        c = await authenticate(request, "write")
        if is_bearer(request):
            raise Refusal(403, "forbidden", "an agent token cannot send diagnostics")
        if diagnostics_core is None:
            raise Refusal(404, "not_found", "diagnostics are not served")
        try:
            raw = await read_body(request, min(MAX_DIAGNOSTICS_BYTES, cfg.max_body_bytes))
        except BodyTooLarge:
            raise Refusal(413, "payload_too_large", "the batch is over 64 KiB") from None
        body = v.diagnostics_batch(parsed(raw))
        return ok({"accepted": await call_core("submitDiagnostics", diagnostics_core.submit(c, body))}, 202)

    # ---- native coverage credentials ----
    # Served only while the session's lookup says `capabilities.coverage_sources` is `available` (and a core is wired);
    # otherwise 404 `not_found` after the session, before anything else is read. The core judges the rest in the
    # contract's order (an agent token on a write, the key, the source, the body, the replay, the state), so the facade
    # forwards the request as it arrived: the key and path members as sent (cut to a bound), the body parsed or None.
    # A credential's value passes through to the one answer that issues it and appears in no log line.

    def require_coverage_sources(c: Caller) -> CoverageCore:
        if coverage_core is None or c.capabilities.get("coverage_sources") != "available":
            raise Refusal(404, "not_found", "native coverage credentials are not served")
        return coverage_core

    async def lenient_body(request: Request) -> Any:
        raw = await read_body(request, cfg.max_body_bytes)
        try:
            return scalar_values_only(json.loads(raw))
        except (ValueError, UnicodeDecodeError, RecursionError):
            return None

    def coverage_answer(res: Any) -> Response:
        return ok(res.body, res.status)

    async def list_coverage_sources(request: Request) -> Response:
        c = await authenticate(request, "read")
        cc = require_coverage_sources(c)
        return coverage_answer(await call_core("listCoverageSources", cc.list_sources(c)))

    async def create_coverage_source(request: Request) -> Response:
        c = await authenticate(request, "write")
        cc = require_coverage_sources(c)
        key, body = request.headers.get("idempotency-key"), await lenient_body(request)
        return coverage_answer(await call_core("createCoverageSource", cc.create_source(c, key, body)))

    async def get_coverage_source(request: Request) -> Response:
        c = await authenticate(request, "read")
        cc = require_coverage_sources(c)
        return coverage_answer(await call_core("getCoverageSource",
                                               cc.get_source(c, request.path_params["source_id"])))

    async def record_coverage_consent(request: Request) -> Response:
        c = await authenticate(request, "write")
        cc = require_coverage_sources(c)
        body = await lenient_body(request)
        return coverage_answer(await call_core("recordCoverageConsent",
                                               cc.record_consent(c, request.path_params["source_id"], body)))

    async def withdraw_coverage_consent(request: Request) -> Response:
        c = await authenticate(request, "write")
        cc = require_coverage_sources(c)
        body = await lenient_body(request)
        return coverage_answer(await call_core("withdrawCoverageConsent",
                                               cc.withdraw_consent(c, request.path_params["source_id"], body)))

    async def rotate_coverage_credential(request: Request) -> Response:
        c = await authenticate(request, "write")
        cc = require_coverage_sources(c)
        return coverage_answer(await call_core("rotateCoverageCredential", cc.rotate_credential(
            c, request.path_params["source_id"], request.headers.get("idempotency-key"))))

    async def revoke_coverage_credential(request: Request) -> Response:
        c = await authenticate(request, "write")
        cc = require_coverage_sources(c)
        return coverage_answer(await call_core("revokeCoverageCredential", cc.revoke_credential(
            c, request.path_params["source_id"], request.path_params["credential_id"])))

    # ---- reports ----
    # Served only while the session's lookup says `capabilities.reports` is `available`; otherwise the facade answers what a
    # Backend without reports answers (404 `not_found`, after the session, before the body is read). It validates the request
    # against the Reader API's schema, forwards it with the caller and maps the status: whether the caller can read the target
    # (404, never 403), the one report per user and target (201, then 200) and what is stored are the core's. The note is
    # passed to the core and nowhere else: no message, log line or answer of the facade holds it.

    def require_reports(c: Caller) -> None:
        if c.capabilities.get("reports") != "available":
            raise Refusal(404, "not_found", "reports are not served")

    async def create_report(request: Request) -> Response:
        c = await authenticate(request, "write")
        require_reports(c)
        body = v.report_request(await json_body(request))
        res = await call_core("createReport", core.create_report(c, body))
        return ok(res.answer, 201 if res.created else 200)

    # ---- device assignment offers ----
    # Served only while the session's lookup says `capabilities.assignment_offers` is `available`; otherwise the facade answers
    # what a Backend without offers answers (404 `not_found`, after the session). The contract's order (`offer-order`) puts the
    # capability before CSRF and Origin, so an answer to an offer resolves the session as a read first and as a write next.
    # Then the `Idempotency-Key` (422 `invalid`), and the rest is the core's: whose offer it is (404, never 403), the replay by
    # key, the clock, the offerer's authority and the rules of an assignment (409, each with its own code).

    def require_assignment_offers(c: Caller) -> None:
        if c.capabilities.get("assignment_offers") != "available":
            raise Refusal(404, "not_found", "device assignment offers are not served")

    async def list_assignment_offers(request: Request) -> Response:
        c = await authenticate(request, "read")
        require_assignment_offers(c)
        page = await call_core("listAssignmentOffers", core.list_assignment_offers(c))
        return ok(_page(page))

    async def offer_answer(request: Request) -> tuple[Caller, str, str]:
        require_assignment_offers(await authenticate(request, "read"))
        c = await authenticate(request, "write")
        key = idempotency_key(request)
        return c, v.opaque_id(request.path_params["offer_id"], "path.offer_id"), key

    async def accept_assignment_offer(request: Request) -> Response:
        c, offer_id, key = await offer_answer(request)
        return ok(await call_core("acceptAssignmentOffer", core.accept_assignment_offer(c, offer_id, key)))

    async def decline_assignment_offer(request: Request) -> Response:
        c, offer_id, key = await offer_answer(request)
        return ok(await call_core("declineAssignmentOffer", core.decline_assignment_offer(c, offer_id, key)))

    # ---- events ----

    async def stream_events(request: Request) -> Response:
        c = await authenticate(request, "stream")
        header = request.headers.get("last-event-id")
        cursor = header if header is not None else request.query_params.get("cursor")
        v.cursor_param(cursor)
        ended, release = reserve_stream(c.user_id)
        try:
            first = await call_core("streamEvents", core.read_events(c, cursor, 0.0))
        except BaseException:
            release()
            raise
        # Ended by the cap (`ended` set) the stream closes cleanly with no frame: the Reader API has none for it, and
        # session_revoked would sign the user out.
        gen = capped(event_stream(core, sessions, c, first, heartbeat_s=cfg.heartbeat_s,
                                  feed_down_close_s=cfg.feed_down_close_s, superseded=ended), release)
        weakref.finalize(gen, release)  # a stream whose body never started still frees its place
        return StreamingResponse(gen, media_type="text/event-stream",
                                 headers=_base_headers() | {"X-Accel-Buffering": "no"})

    # ---- leases ----

    async def create_lease(request: Request) -> Response:
        c = await authenticate(request, "write")
        if await read_body(request, cfg.max_body_bytes):
            raise Refusal(422, "invalid", "a lease request has no body")
        return ok(await call_core("createLease", core.create_lease(c)))

    async def list_lease_keys(request: Request) -> Response:
        c = await authenticate(request, "read")
        return ok(await call_core("listLeaseKeys", core.list_lease_keys(c)))

    table = [
        ("/health", "GET", "getHealth", get_health),
        ("/login", "POST", "startLogin", start_login),
        # The link routes come first: "link" would match {request_id}.
        ("/login/link/script.js", "GET", "getLoginLinkScript", link_script),
        ("/login/link", "GET", "openLoginLink", open_login_link),
        ("/login/link", "POST", "confirmLoginLink", confirm_login_link),
        ("/login/{request_id}", "GET", "pollLogin", poll_login),
        ("/login/{request_id}/confirm", "POST", "confirmLogin", confirm_login),
        ("/session", "GET", "getSession", get_session),
        ("/logout", "POST", "logout", logout),
        ("/devices", "GET", "listDevices", paged("listDevices", "list_devices")),
        ("/identities", "GET", "listIdentities", whole("listIdentities", "list_identities")),
        ("/conversations", "GET", "listConversations", paged("listConversations", "list_conversations")),
        ("/conversations/{conversation_id}", "GET", "getConversation", get_conversation),
        ("/conversations/{conversation_id}/read", "POST", "markConversationRead", mark_read),
        ("/conversations/{conversation_id}/messages", "GET", "listMessages", list_messages),
        ("/contacts", "GET", "listContacts", paged("listContacts", "list_contacts")),
        ("/reports", "POST", "createReport", create_report),
        ("/channels", "GET", "listChannels", whole("listChannels", "list_channels")),
        ("/send-attempts", "POST", "createSendAttempt", create_send),
        ("/send-attempts/{attempt_id}", "GET", "getSendAttempt", get_send),
        ("/send-options", "GET", "getSendOptions", get_send_options),
        ("/local-send-reports", "POST", "reportLocalSend", report_local_send),
        ("/contacts", "POST", "addContact", add_contact),
        ("/contacts/{contact_id}", "PATCH", "updateContact", update_contact),
        ("/contacts/{contact_id}", "DELETE", "removeContact", remove_contact),
        ("/channel-catalogue", "GET", "listChannelCatalogue", list_channel_catalogue),
        ("/channels", "POST", "addChannel", add_channel),
        ("/channels/{channel_id}", "DELETE", "leaveChannel", leave_channel),
        ("/channels/{channel_id}/invites", "POST", "createChannelInvite", create_channel_invite),
        ("/device-writes/{write_id}", "GET", "getDeviceWrite", get_device_write),
        ("/push/key", "GET", "getPushKey", get_push_key),
        ("/push/subscriptions", "GET", "listPushSubscriptions", list_push_subscriptions),
        ("/push/subscriptions", "POST", "createPushSubscription", create_push_subscription),
        ("/push/subscriptions/{subscription_id}", "DELETE", "deletePushSubscription", delete_push_subscription),
        ("/push/subscriptions/{subscription_id}/test", "POST", "testPushSubscription", test_push_subscription),
        ("/push/preferences", "GET", "getPushPreferences", get_push_preferences),
        ("/push/preferences", "PATCH", "updatePushPreferences", update_push_preferences),
        ("/push/native", "PUT", "registerNativePush", register_native_push),
        ("/push/native", "DELETE", "deregisterNativePush", deregister_native_push),
        ("/diagnostics", "POST", "submitDiagnostics", submit_diagnostics),
        ("/assignment-offers", "GET", "listAssignmentOffers", list_assignment_offers),
        ("/assignment-offers/{offer_id}/accept", "POST", "acceptAssignmentOffer", accept_assignment_offer),
        ("/assignment-offers/{offer_id}/decline", "POST", "declineAssignmentOffer", decline_assignment_offer),
        ("/coverage-sources", "GET", "listCoverageSources", list_coverage_sources),
        ("/coverage-sources", "POST", "createCoverageSource", create_coverage_source),
        ("/coverage-sources/{source_id}", "GET", "getCoverageSource", get_coverage_source),
        ("/coverage-sources/{source_id}/consent", "POST", "recordCoverageConsent", record_coverage_consent),
        ("/coverage-sources/{source_id}/consent/withdraw", "POST", "withdrawCoverageConsent", withdraw_coverage_consent),
        ("/coverage-sources/{source_id}/credentials", "POST", "rotateCoverageCredential", rotate_coverage_credential),
        ("/coverage-sources/{source_id}/credentials/{credential_id}/revoke", "POST", "revokeCoverageCredential", revoke_coverage_credential),
        ("/events", "GET", "streamEvents", stream_events),
        ("/leases", "POST", "createLease", create_lease),
        ("/leases/keys", "GET", "listLeaseKeys", list_lease_keys),
    ]
    routes = [Route(PREFIX + path, page_endpoint(op, fn) if op in PAGE_OPERATIONS else endpoint(op, fn),
                    methods=[method], name=op) for path, method, op, fn in table]
    operations = {op: (method, PREFIX + path) for path, method, op, _ in table}
    if (observation_scope is None) != (reception_store is None):
        raise ValueError("observations need both ports: an ObservationScope and a ReceptionStore")
    if observation_scope is not None and reception_store is not None:
        from . import observations as obs

        routes += obs.observation_routes(authenticate, sessions, observation_scope, reception_store,
                                         heartbeat_s=cfg.heartbeat_s, poll_s=cfg.observation_poll_s,
                                         core_timeout_s=cfg.core_timeout_s, feed_down_close_s=cfg.feed_down_close_s)
    observation_count = len(routes) - len(table)
    if token_core is not None:
        from . import tokens

        routes += tokens.token_routes(authenticate, token_core, core_timeout_s=cfg.core_timeout_s)
    token_end = len(routes)

    if operator_reads_core is not None:
        from . import operator_reads

        routes += operator_reads.operator_read_routes(authenticate, operator_reads_core,
                                                      core_timeout_s=cfg.core_timeout_s)
    if (event_core is None) != (log_ring is None):
        raise ValueError("the log events need both: an EventCore and this process's log ring")
    if event_core is not None and log_ring is not None:
        from . import admin_events

        routes += admin_events.event_routes(authenticate, event_core, log_ring, core_timeout_s=cfg.core_timeout_s)

    if cfg.endpoint_discovery:
        from . import endpoint_discovery as discovery

        routes += discovery.discovery_routes(sessions, core, core_timeout_s=cfg.core_timeout_s,
                                             rate_per_min=cfg.identity_rate_per_min, address_of=address_of)
        routes += discovery.exchange_routes(authenticate, core, cookie_secure=cfg.cookie_secure,
                                            max_body_bytes=cfg.max_body_bytes,
                                            core_timeout_s=cfg.core_timeout_s, address_of=address_of)

    async def not_found(request: Request, exc: Exception) -> Response:
        status = getattr(exc, "status_code", 404)
        code = "not_found" if status == 404 else "invalid"
        return error_response(request.state.request_id, Refusal(status, code, "no such operation"))

    app = Starlette(routes=[*routes, version_route(build)], exception_handlers={404: not_found, 405: not_found})
    app.middleware_stack = AccessLog(app.build_middleware_stack(), access_log)  # outside everything Starlette answers itself
    app.state.sessions = sessions
    app.state.config = cfg
    app.state.operations = operations
    if observation_scope is not None:
        app.state.observation_operations = {r.name: ("GET", r.path)
                                            for r in routes[len(table):len(table) + observation_count]}
    if token_core is not None:
        app.state.token_operations = {r.name: (next(iter(r.methods - {"HEAD"})), r.path)
                                      for r in routes[len(table) + observation_count:token_end]}
    return app
