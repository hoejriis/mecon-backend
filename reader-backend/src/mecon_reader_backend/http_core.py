"""A ReaderCore adapter that speaks contracts/reader-core/v1 to a core over HTTP.

One port method is one operation of the contract: a `POST {base}/reader/...` whose JSON body carries the
`caller` reference (`{user_id, session_ref}`) and the arguments, or `GET {base}/reader/health`. Every request
carries the per-deployment service token as a bearer header. The token is read from its file by path, again
whenever the file changes, and is never logged or shown in a repr.

Every answer is checked against the contract's schema for its operation and status before it is used. A refusal
becomes the `CoreError` the fake core raises for the same refusal (kind from the status, the contract's `code`,
`retryable`, and `retry_after_s` on a 429), so the facade maps both the same way. Anything else becomes
`CoreError("unavailable", "core_unavailable")`, which the facade answers 503 `unavailable` and never as a
sign-out: a 503, a 401 `service_unauthorized`, a status the operation does not declare, a redirect (never
followed), a body that is not JSON or breaks the schema, a refusal code the status does not carry, a timeout or a
connection error. A 422 `malformed_request` means this adapter sent a body the contract refuses, a bug here and
never an answer about the caller: it is logged at ERROR once per operation and answered `core_unavailable` too.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Any

import httpx

from .accesslog import outgoing
from .core_schema import valid
from .http_lookup import parse_date_time
from .ports import (Caller, CoreError, DeviceWriteResult, EventBatch, ExchangedSession, LocalSendResult, LoginApproval, LoginConfirmed, LoginPoll, Page,
                    PushSubscriptionResult, ReportResult, SendResult)
from .reader_core_schemas import OPERATIONS

log = logging.getLogger("mecon_reader_backend.http_core")

MAX_ANSWER_BYTES = 8 * 1024 * 1024  # a page of 200 items is far below this; a larger answer is malformed
MAX_WAIT_S = 25.0  # EventsRequest.wait_s maximum
MAX_ORIGIN, MAX_SEC_FETCH_SITE = 2048, 32  # LoginStartRequest bounds

# A refusal's status gives the CoreError kind; the contract's code is kept.
STATUS_KIND = {403: "forbidden", 404: "not_found", 409: "conflict", 410: "gone", 422: "invalid", 429: "throttled",
               503: "unavailable"}
# The codes each refusal status carries (the operation's response descriptions); a code a status does not carry
# is a malformed answer. Overrides per operation, else the status's own code.
STATUS_CODES = {403: {"session_ended"}, 404: {"not_found"}, 409: {"conflict"}, 410: {"cursor_expired"},
                422: {"malformed_request"}, 429: {"throttled"}, 503: {"core_unavailable"}}
_PAGED_422 = {"malformed_request", "invalid"}
OPERATION_CODES: dict[tuple[str, int], set[str]] = {
    ("startLogin", 403): {"origin_rejected"},
    ("startLogin", 429): {"rate_limited"},
    ("pollLogin", 429): {"rate_limited"},
    ("approveLogin", 403): {"origin_rejected"},
    ("approveLogin", 429): {"rate_limited"},
    ("confirmLogin", 409): {"not_approved"},
    ("confirmLogin", 422): {"malformed_request", "code_rejected"},
    ("confirmLogin", 429): {"rate_limited"},
    ("listDevices", 422): _PAGED_422,
    ("listConversations", 422): _PAGED_422,
    ("listMessages", 422): _PAGED_422,
    ("listContacts", 422): _PAGED_422,
    ("markConversationRead", 422): {"malformed_request", "validation_failed"},
    ("createSendAttempt", 403): {"session_ended", "sending_disabled", "identity_receive_only", "identity_device_absent"},
    ("createSendAttempt", 422): {"malformed_request", "invalid", "over_budget", "scope_not_available"},
    ("createSendAttempt", 409): {"conflict", "path_conflict"},
    ("getSendOptions", 422): {"malformed_request", "scope_not_available"},
    ("reportLocalSend", 403): {"session_ended", "identity_receive_only", "identity_device_absent"},
    ("reportLocalSend", 409): {"conflict", "path_conflict"},
    ("reportLocalSend", 422): {"malformed_request", "invalid"},
    ("createLease", 503): {"core_unavailable", "lease_signing_unavailable"},
    # the session exchange (draft 18): a grant refused for what it is, or the instance being stale
    ("issueEndpointGrant", 403): {"session_ended", "authorization_stale"},
    ("issueEndpointGrant", 422): {"malformed_request", "invalid"},
    ("acceptEndpointGrant", 403): {"origin_rejected", "foreign_deployment", "unknown_issuer", "bad_signature",
                                   "wrong_audience", "grant_expired", "user_not_authorized", "authorization_stale"},
    ("acceptEndpointGrant", 409): {"grant_replayed"},
    # contact and channel writes (draft 10): the identity refusals, what a Companion does or does not hold or carry, and
    # a link that is not one. A code outside an operation's set is a malformed answer (503 to the browser).
    ("addContact", 403): {"session_ended", "identity_receive_only", "identity_device_absent"},
    ("addContact", 409): {"conflict", "already_held"},
    ("addContact", 422): {"malformed_request", "invalid", "invalid_link"},
    ("updateContact", 409): {"revision_conflict"},
    ("updateContact", 422): {"malformed_request", "invalid"},
    ("removeContact", 403): {"session_ended", "identity_receive_only", "identity_device_absent"},
    ("removeContact", 409): {"conflict", "not_held"},
    ("addChannel", 403): {"session_ended", "identity_receive_only", "identity_device_absent"},
    ("addChannel", 409): {"conflict", "already_member"},
    ("addChannel", 422): {"malformed_request", "invalid", "invalid_link"},
    ("leaveChannel", 403): {"session_ended", "identity_receive_only", "identity_device_absent", "public_channel_fixed"},
    ("leaveChannel", 409): {"conflict", "not_member"},
    ("createChannelInvite", 403): {"session_ended", "channel_not_shareable"},
    # Web Push (draft 11): an endpoint the core does not allow, a stale key, a muted id the caller cannot read, a stale
    # revision. The other 422s of the push operations are the default `malformed_request`.
    ("createPushSubscription", 422): {"malformed_request", "invalid", "push_endpoint_rejected"},
    ("updatePushPreferences", 409): {"revision_conflict"},
    ("updatePushPreferences", 422): {"malformed_request", "invalid"},
    # device assignment offers (drafts 22 and 23): why an offer cannot be answered; a decline has only the first four.
    ("acceptAssignmentOffer", 409): {"conflict", "offer_expired", "offer_answered", "offer_withdrawn", "offer_authority_lost",
                                     "device_assigned", "user_not_in_fleet", "assignment_limit", "device_busy"},
    ("declineAssignmentOffer", 409): {"conflict", "offer_expired", "offer_answered", "offer_withdrawn"},
}


# reader-core draft 15: an agent-token caller over its per-minute rate is answered 429 `rate_limited` (`retryable` true,
# `retry_after_s`) on every caller-scoped operation but logout. Health and the login operations carry no caller (their
# own 429s are above), and an agent token never logs out (the facade refuses that itself).
AGENT_RATE_OPS = frozenset(OPERATIONS) - {"getHealth", "startLogin", "pollLogin", "approveLogin", "confirmLogin",
                                          "logout", "endpointCatalogue", "endpointIdentity",
                                          "acceptEndpointGrant"}


def refusal_codes(op: str, status: int) -> set[str]:
    codes = OPERATION_CODES.get((op, status), STATUS_CODES.get(status, set()))
    return codes | {"rate_limited"} if status == 429 and op in AGENT_RATE_OPS else codes


class _Malformed(Exception):
    pass


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


def caller_ref(c: Caller) -> dict[str, str]:
    return {"user_id": c.user_id, "session_ref": c.session_ref}


class HttpReaderCore:
    """The ReaderCore port over HTTP, as contracts/reader-core/v1 describes it.

    `base_url` is the core on the deployment's private network, including any path prefix in front of `/reader/`.
    `token_file` is the mode-600 service token file. `timeout_s` bounds each call; `read_events` is bounded by its
    `wait_s` plus `events_margin_s`. `client` is for tests; without one the adapter makes its own, which ignores
    proxy settings from the environment.
    """

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 events_margin_s: float = 5.0, client: httpx.AsyncClient | None = None):
        self.base_url = base_url.rstrip("/")
        self._token_file = os.fspath(token_file)
        self.timeout_s = timeout_s
        self.events_margin_s = events_margin_s
        self._own_client = client is None
        self._client = client or httpx.AsyncClient(follow_redirects=False, trust_env=False)
        self._token_key: tuple | None = None
        self._token_value: str | None = None
        self.token_refused = False  # the core answered 401 service_unauthorized and has not answered since
        self._malformed_logged: set[str] = set()

    def __repr__(self) -> str:
        return f"HttpReaderCore({self.base_url!r}, token_file={self._token_file!r})"

    async def aclose(self) -> None:
        if self._own_client:
            await self._client.aclose()

    # ---- the service token ----

    def _token(self) -> str:
        """The token, re-read whenever the file's identity, size or modification time changes."""
        st = os.stat(self._token_file)
        key = (st.st_ino, st.st_size, st.st_mtime_ns)
        if key != self._token_key or self._token_value is None:
            with open(self._token_file, encoding="utf-8") as f:
                value = f.read().strip()
            if not value or any(c.isspace() for c in value):
                raise ValueError("the service token file holds no usable token")
            self._token_key, self._token_value = key, value
        return self._token_value

    def _set_refused(self, refused: bool) -> None:
        if refused and not self.token_refused:
            log.error("the core refuses this facade's service token (401 service_unauthorized): check the token "
                      "file; every core call answers core_unavailable until it is fixed")
        elif not refused and self.token_refused:
            log.error("the core accepts this facade's service token again")
        self.token_refused = refused

    # ---- one call ----

    async def _call(self, op: str, body: dict[str, Any] | None, timeout_s: float | None = None) -> tuple[int, Any]:
        """(status, parsed body) of a 2xx answer that matches the contract; every other answer raises CoreError."""
        timeout_s = self.timeout_s if timeout_s is None else timeout_s
        spec = OPERATIONS[op]
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._token(), **outgoing()}
            req = self._client.build_request(spec["method"], self.base_url + spec["path"], json=body, headers=headers,
                                             timeout=httpx.Timeout(timeout_s))
            status, raw, retry_after = await asyncio.wait_for(self._send(req), timeout_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a timeout, a refused connection, an unreadable token file
            log.warning("reader core %s failed: %s", op, type(exc).__name__,
                        extra={"operation": op, "error": type(exc).__name__})
            raise _unavailable() from None
        try:
            return self._answer(op, status, raw, retry_after)
        except CoreError:
            raise
        except Exception as exc:  # noqa: BLE001 - no answer, however built, may escape as anything but CoreError
            log.warning("reader core %s answer could not be read: %s", op, type(exc).__name__,
                        extra={"operation": op, "error": type(exc).__name__})
            raise _unavailable() from None

    async def _send(self, req: httpx.Request) -> tuple[int, bytes, str | None]:
        resp = await self._client.send(req, stream=True, follow_redirects=False)
        try:
            raw = bytearray()
            async for chunk in resp.aiter_bytes():
                raw.extend(chunk)
                if len(raw) > MAX_ANSWER_BYTES:
                    raise _Malformed("answer too large")
            return resp.status_code, bytes(raw), resp.headers.get("Retry-After")
        finally:
            await resp.aclose()

    def _answer(self, op: str, status: int, raw: bytes, retry_after: str | None = None) -> tuple[int, Any]:
        responses = OPERATIONS[op]["responses"]
        if status == 401:
            self._set_refused(True)  # our own token was refused: a configuration fault, never the caller's
            raise _unavailable()
        if status not in responses:
            log.warning("reader core %s answered %s, which the operation does not declare", op, status,
                        extra={"operation": op, "status": status})
            raise _unavailable()
        schema = responses[status]
        if 200 <= status < 300:
            if schema is None:
                self._set_refused(False)
                return status, None
            body = _json(raw)
            if body is _NOT_JSON or not valid(schema, body):
                log.warning("reader core %s answered %s with a body that breaks %s", op, status, schema,
                            extra={"operation": op, "status": status, "schema": schema})
                raise _unavailable()
            self._set_refused(False)
            return status, body
        body = _json(raw)
        if status == 429 and isinstance(body, dict) and "retry_after_s" not in body \
                and retry_after is not None and retry_after.isascii() and retry_after.isdigit():
            # A core that sends the wait only in the Retry-After header: the body's own value wins when present.
            body["retry_after_s"] = int(retry_after)
        if schema is None or body is _NOT_JSON or not valid(schema, body) \
                or body["code"] not in refusal_codes(op, status) \
                or (body["code"] == "rate_limited" and body["retryable"] is not True):  # rate_limited is retryable
            log.warning("reader core %s answered %s with a refusal the contract does not declare there", op, status,
                        extra={"operation": op, "status": status})
            raise _unavailable()
        self._set_refused(False)
        code = body["code"]
        if code == "malformed_request":
            # This adapter sent a body the contract refuses: our bug, never an answer about the caller.
            if op not in self._malformed_logged:
                self._malformed_logged.add(op)
                log.error("reader core refused this adapter's %s request as malformed_request: an adapter bug", op,
                          extra={"operation": op})
            raise _unavailable()
        if code == "core_unavailable":
            raise _unavailable()
        if code == "session_ended":
            # The facade's session-ended path: 401 with the cookie cleared, session_revoked on an open stream.
            raise CoreError("forbidden", "session_ended", retryable=False)
        # over_budget carries the budget and the bytes used; the facade relays both to the client unchanged.
        extra = {k: body[k] for k in ("budget", "used_bytes") if k in body} if code == "over_budget" else None
        if code == "code_rejected":
            if "attempts_left" not in body:
                raise _unavailable()
            extra = {"attempts_left": body["attempts_left"]}
        raise CoreError(STATUS_KIND[status], code, retryable=body["retryable"],
                        retry_after_s=body.get("retry_after_s"), extra=extra)

    # ---- the port ----

    async def health(self) -> dict[str, Any]:
        return (await self._call("getHealth", None))[1]

    async def start_login(self, email: str, *, origin: str | None, sec_fetch_site: str | None,
                          client_address: str) -> dict[str, Any]:
        # A header past its schema bound goes as absent: absent is never on the allow-list, never "same-origin".
        body = {"email": email,
                "origin": origin if origin is None or len(origin) <= MAX_ORIGIN else None,
                "sec_fetch_site": sec_fetch_site if sec_fetch_site is None
                or len(sec_fetch_site) <= MAX_SEC_FETCH_SITE else None,
                "client_address": client_address}
        return (await self._call("startLogin", body))[1]

    async def poll_login(self, request_id: str, *, client_address: str) -> LoginPoll:
        _, b = await self._call("pollLogin", {"request_id": request_id, "client_address": client_address})
        return LoginPoll(b["state"], poll_after_ms=b.get("poll_after_ms"))

    async def confirm_login(self, request_id: str, code: str, *, client_address: str) -> LoginConfirmed:
        _, b = await self._call("confirmLogin", {"request_id": request_id, "code": code,
                                                 "client_address": client_address})
        return LoginConfirmed(b["credential"], parse_date_time(b["expires_at"]))

    async def approve_link(self, token: str, *, origin: str | None, sec_fetch_site: str | None,
                           client_address: str) -> LoginApproval:
        body = {"token": token,
                "origin": origin if origin is None or len(origin) <= MAX_ORIGIN else None,
                "sec_fetch_site": sec_fetch_site if sec_fetch_site is None
                or len(sec_fetch_site) <= MAX_SEC_FETCH_SITE else None,
                "client_address": client_address}
        _, b = await self._call("approveLogin", body)
        return LoginApproval(b["outcome"], credential=b.get("credential"),
                             expires_at=parse_date_time(b["expires_at"]) if "expires_at" in b else None,
                             code=b.get("code"),
                             requested_at=parse_date_time(b["requested_at"]) if "requested_at" in b else None)

    async def logout(self, caller: Caller) -> None:
        await self._call("logout", {"caller": caller_ref(caller)})

    @staticmethod
    def _paged(caller: Caller, cursor: str | None, limit: int, **extra: Any) -> dict[str, Any]:
        body: dict[str, Any] = {"caller": caller_ref(caller), **extra, "limit": limit}
        if cursor is not None:
            body["cursor"] = cursor
        return body

    @staticmethod
    def _page(b: dict[str, Any]) -> Page:
        return Page(items=b["items"], next_cursor=b["next_cursor"], as_of=parse_date_time(b["as_of"]))

    async def list_devices(self, caller: Caller, cursor: str | None, limit: int) -> Page:
        return self._page((await self._call("listDevices", self._paged(caller, cursor, limit)))[1])

    async def list_identities(self, caller: Caller) -> Page:
        return self._page((await self._call("listIdentities", {"caller": caller_ref(caller)}))[1])

    async def list_conversations(self, caller: Caller, cursor: str | None, limit: int) -> Page:
        return self._page((await self._call("listConversations", self._paged(caller, cursor, limit)))[1])

    async def get_conversation(self, caller: Caller, conversation_id: str) -> dict[str, Any]:
        body = {"caller": caller_ref(caller), "conversation_id": conversation_id}
        return (await self._call("getConversation", body))[1]

    async def mark_read(self, caller: Caller, conversation_id: str, up_to: str) -> None:
        body = {"caller": caller_ref(caller), "conversation_id": conversation_id, "up_to": up_to}
        await self._call("markConversationRead", body)

    async def list_messages(self, caller: Caller, conversation_id: str, cursor: str | None, limit: int) -> Page:
        body = self._paged(caller, cursor, limit, conversation_id=conversation_id)
        return self._page((await self._call("listMessages", body))[1])

    async def list_contacts(self, caller: Caller, cursor: str | None, limit: int) -> Page:
        return self._page((await self._call("listContacts", self._paged(caller, cursor, limit)))[1])

    async def list_channels(self, caller: Caller) -> Page:
        return self._page((await self._call("listChannels", {"caller": caller_ref(caller)}))[1])

    async def create_send_attempt(self, caller: Caller, request: dict[str, Any]) -> SendResult:
        status, b = await self._call("createSendAttempt", {"caller": caller_ref(caller), "request": request})
        return SendResult(attempt=b, created=status == 201)

    async def get_send_attempt(self, caller: Caller, attempt_id: str) -> dict[str, Any]:
        return (await self._call("getSendAttempt", {"caller": caller_ref(caller), "attempt_id": attempt_id}))[1]

    async def get_send_options(self, caller: Caller, identity_id: str, target: dict[str, Any],
                               scope_id: str | None) -> dict[str, Any]:
        body: dict[str, Any] = {"caller": caller_ref(caller), "identity_id": identity_id, "target": target}
        if scope_id is not None:
            body["scope_id"] = scope_id
        return (await self._call("getSendOptions", body))[1]

    async def report_local_send(self, caller: Caller, report: dict[str, Any]) -> LocalSendResult:
        status, b = await self._call("reportLocalSend", {"caller": caller_ref(caller), "report": report})
        return LocalSendResult(record=b, created=status == 201)

    # ---- contact and channel writes (draft 10) ----
    # The channel `key` of addChannel travels in the request body to the core and is never read, logged or put in an
    # error here: every log line of this adapter names an operation and an exception type, never a body.

    async def add_contact(self, caller: Caller, idempotency_key: str, request: dict[str, Any]) -> DeviceWriteResult:
        status, b = await self._call("addContact", {"caller": caller_ref(caller), "idempotency_key": idempotency_key,
                                                    "request": request})
        return DeviceWriteResult(answer=b, created=status == 201)

    async def update_contact(self, caller: Caller, contact_id: str, request: dict[str, Any]) -> dict[str, Any]:
        return (await self._call("updateContact", {"caller": caller_ref(caller), "contact_id": contact_id,
                                                   "request": request}))[1]

    async def remove_contact(self, caller: Caller, contact_id: str, identity_id: str,
                             idempotency_key: str) -> DeviceWriteResult:
        status, b = await self._call("removeContact", {"caller": caller_ref(caller), "contact_id": contact_id,
                                                       "identity_id": identity_id, "idempotency_key": idempotency_key})
        return DeviceWriteResult(answer=b, created=status == 201)

    async def list_channel_catalogue(self, caller: Caller) -> Page:
        return self._page((await self._call("listChannelCatalogue", {"caller": caller_ref(caller)}))[1])

    async def add_channel(self, caller: Caller, idempotency_key: str, request: dict[str, Any]) -> DeviceWriteResult:
        status, b = await self._call("addChannel", {"caller": caller_ref(caller), "idempotency_key": idempotency_key,
                                                    "request": request})
        return DeviceWriteResult(answer=b, created=status == 201)

    async def leave_channel(self, caller: Caller, channel_id: str, identity_id: str,
                            idempotency_key: str) -> DeviceWriteResult:
        status, b = await self._call("leaveChannel", {"caller": caller_ref(caller), "channel_id": channel_id,
                                                      "identity_id": identity_id, "idempotency_key": idempotency_key})
        return DeviceWriteResult(answer=b, created=status == 201)

    async def create_channel_invite(self, caller: Caller, channel_id: str,
                                    request: dict[str, Any] | None) -> dict[str, Any]:
        body: dict[str, Any] = {"caller": caller_ref(caller), "channel_id": channel_id}
        if request is not None:
            body["request"] = request
        return (await self._call("createChannelInvite", body))[1]

    async def get_device_write(self, caller: Caller, write_id: str) -> dict[str, Any]:
        return (await self._call("getDeviceWrite", {"caller": caller_ref(caller), "write_id": write_id}))[1]

    # ---- Web Push (draft 11) ----
    # The subscription's endpoint and keys travel in the request body to the core and are never read, logged or put in an
    # error here: every log line of this adapter names an operation and an exception type, never a body.

    async def get_push_key(self, caller: Caller) -> dict[str, Any]:
        return (await self._call("getPushKey", {"caller": caller_ref(caller)}))[1]

    async def list_push_subscriptions(self, caller: Caller) -> Page:
        return self._page((await self._call("listPushSubscriptions", {"caller": caller_ref(caller)}))[1])

    async def create_push_subscription(self, caller: Caller, request: dict[str, Any]) -> PushSubscriptionResult:
        status, b = await self._call("createPushSubscription", {"caller": caller_ref(caller), "request": request})
        return PushSubscriptionResult(answer=b, created=status == 201)

    async def delete_push_subscription(self, caller: Caller, subscription_id: str) -> None:
        await self._call("deletePushSubscription", {"caller": caller_ref(caller), "subscription_id": subscription_id})

    async def test_push_subscription(self, caller: Caller, subscription_id: str) -> dict[str, Any]:
        return (await self._call("testPushSubscription", {"caller": caller_ref(caller),
                                                          "subscription_id": subscription_id}))[1]

    async def get_push_preferences(self, caller: Caller) -> dict[str, Any]:
        return (await self._call("getPushPreferences", {"caller": caller_ref(caller)}))[1]

    async def update_push_preferences(self, caller: Caller, request: dict[str, Any]) -> dict[str, Any]:
        return (await self._call("updatePushPreferences", {"caller": caller_ref(caller), "request": request}))[1]

    # ---- reports (draft 19) ----
    # The `note` travels in the request body to the core and is never read, logged or put in an error here.

    async def create_report(self, caller: Caller, request: dict[str, Any]) -> ReportResult:
        status, b = await self._call("createReport", {"caller": caller_ref(caller), "request": request})
        return ReportResult(answer=b, created=status == 201)

    async def list_assignment_offers(self, caller: Caller) -> Page:
        return self._page((await self._call("listAssignmentOffers", {"caller": caller_ref(caller)}))[1])

    async def accept_assignment_offer(self, caller: Caller, offer_id: str, idempotency_key: str) -> dict[str, Any]:
        body = {"caller": caller_ref(caller), "offer_id": offer_id, "idempotency_key": idempotency_key}
        return (await self._call("acceptAssignmentOffer", body))[1]

    async def decline_assignment_offer(self, caller: Caller, offer_id: str, idempotency_key: str) -> dict[str, Any]:
        body = {"caller": caller_ref(caller), "offer_id": offer_id, "idempotency_key": idempotency_key}
        return (await self._call("declineAssignmentOffer", body))[1]

    async def read_events(self, caller: Caller, cursor: str | None, wait_s: float) -> EventBatch:
        wait = min(max(float(wait_s), 0.0), MAX_WAIT_S)
        body = {"caller": caller_ref(caller), "cursor": cursor, "wait_s": wait}
        _, b = await self._call("readEvents", body, timeout_s=wait + self.events_margin_s)
        if any(e["kind"] == "session_revoked" for e in b["events"]):
            # The contract: the core never sends it; the facade frames it. One in a batch would sign the user out.
            log.warning("reader core readEvents answered a session_revoked envelope, which the contract forbids",
                        extra={"operation": "readEvents"})
            raise _unavailable()
        return EventBatch(events=b["events"], cursor=b["cursor"])

    async def create_lease(self, caller: Caller) -> dict[str, Any]:
        return (await self._call("createLease", {"caller": caller_ref(caller)}))[1]

    async def list_lease_keys(self, caller: Caller) -> dict[str, Any]:
        return (await self._call("listLeaseKeys", {"caller": caller_ref(caller)}))[1]

    # ---- endpoint discovery (draft 17): no caller; the answers are checked against the contract's schemas in _call ----

    async def endpoint_catalogue(self, form: str) -> dict[str, Any]:
        return (await self._call("endpointCatalogue", {"form": form}))[1]["catalogue"]

    async def endpoint_identity(self, nonce: str, host: str) -> dict[str, Any]:
        return (await self._call("endpointIdentity", {"nonce": nonce, "host": host}))[1]["identity"]

    # ---- the session exchange (draft 18) ----

    async def issue_endpoint_grant(self, caller: Caller, audience_instance_id: str) -> dict[str, Any]:
        body = {"caller": caller_ref(caller), "audience_instance_id": audience_instance_id}
        return (await self._call("issueEndpointGrant", body))[1]["grant"]

    async def accept_endpoint_grant(self, grant: dict[str, Any], origin: str | None) -> ExchangedSession:
        # An Origin past the schema's bound goes as absent: absent is never on the allow-list.
        body = {"grant": grant, "origin": origin if origin is None or len(origin) <= MAX_ORIGIN else None}
        s = (await self._call("acceptEndpointGrant", body))[1]["session"]
        return ExchangedSession(s["credential"], parse_date_time(s["expires_at"]))


_NOT_JSON = object()


def _json(raw: bytes) -> Any:
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):  # RecursionError: a body nested deeper than the parser goes
        return _NOT_JSON
