"""The ports the facade calls: session lookup, the Reader core and the core's access-token operations.

The facade owns HTTP: cookies, Origin and CSRF plumbing, request validation, status mapping,
error bodies, caching headers and the event stream framing. Everything about who a caller is and
what that caller may see belongs behind these ports. Every core call carries the resolved
`Caller`; the core decides what that caller sees.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, AsyncIterator, Literal, Mapping, Protocol, Sequence, Union, runtime_checkable

Purpose = Literal["read", "write", "stream", "session"]
CapabilityState = Literal["available", "unavailable", "forbidden"]
CAPABILITY_NAMES = ("devices", "messaging", "send", "events", "observations")
# Optional members: the session roles (session lookup draft 4, Reader API draft 15) and `send_extensions` (session lookup
# draft 5, Reader API draft 12). A core may omit them; the facade then omits them from GET /session, which a client
# reads as `unavailable`. The roles are advisory: the facade authorizes nothing on them. `send_extensions` gates two
# routes: the facade serves GET /send-options and POST /local-send-reports only while the session's lookup says `available`.
# `contact_channel_writes` (session lookup draft 6, Reader API draft 13) gates eight: the contact and channel writes, the
# channel catalogue and the device writes are served only while the lookup says `available`. `web_push` (session lookup
# draft 7, Reader API draft 14) gates seven: the key, the subscriptions and the preferences of Web Push.
# `coverage_sources` (session lookup draft 10, Reader API draft 22) gates seven: the native coverage credential operations
# are served only while the lookup says `available`. `reports` (session lookup draft 12, Reader API draft 27) gates one:
# `POST /reports` is served only while the lookup says `available`. `push_native` (session lookup draft 13, Reader API
# draft 28) gates two: `PUT` and `DELETE /push/native` are served only while the lookup says `available`.
# `assignment_offers` (session lookup draft 14, Reader API draft 16) gates three: the caller's device assignment offers are
# listed, accepted and declined only while the lookup says `available`.
OPTIONAL_CAPABILITY_NAMES = ("fleet", "admin", "send_extensions", "contact_channel_writes", "web_push", "coverage_sources",
                             "reports", "push_native", "assignment_offers")
CAPABILITY_STATES = ("available", "unavailable", "forbidden")
Role = Literal["instance_admin", "user"]

# Denial reasons. The first three mean "no valid session" (401, cookie cleared); core_unavailable
# means the lookup could not answer (503, retryable, cookie kept); csrf_failed and origin_rejected are write checks
# the lookup makes for the facade (403); out_of_scope (session lookup draft 9) is a write with a read agent token (403).
DENIAL_REASONS = ("expired", "revoked", "unknown", "core_unavailable", "csrf_failed", "origin_rejected", "out_of_scope",
                  "authorization_stale")
# What a lookup's credential is (session lookup draft 9): a session cookie, or the bearer of an agent token.
CREDENTIAL_KINDS = ("cookie", "agent_token")
CALLER_CREDENTIALS = ("session", "agent_token")


@dataclass(frozen=True)
class Caller:
    """A resolved session. Scope is not here: it stays in the core, which every call reaches with this."""

    session_ref: str  # the core's stored session reference (a hash), never the cookie value; revocations name it
    user_id: str  # opaque
    display_name: str
    role: Role
    break_glass: bool
    capabilities: Mapping[str, str]
    expires_at: datetime  # timezone-aware
    csrf_token: str | None = None  # derived by the core; only on a `session` lookup (the one serving GET /session)
    credential: str | None = None  # session lookup draft 9: "session" or "agent_token"; absent means a session
    exchanged: bool = False  # session lookup draft 11: the session came from an endpoint-discovery exchange


@dataclass(frozen=True)
class Denied:
    reason: str  # one of DENIAL_REASONS


@dataclass(frozen=True)
class Revocation:
    session_ref: str
    reason: str = "revoked"


@dataclass(frozen=True)
class Subscribed:
    """The first item of a revocation feed: the core has confirmed the subscription."""


@runtime_checkable
class SessionLookup(Protocol):
    async def resolve(self, credential: str, purpose: Purpose, *, csrf_token: str | None = None,
                      origin: str | None = None, sec_fetch_site: str | None = None,
                      credential_kind: str = "cookie") -> Union[Caller, Denied]:
        """Resolve the raw session cookie value, or with credential_kind="agent_token" an agent token (draft 9).

        For purpose="write" the facade passes the request's X-CSRF-Token, Origin and Sec-Fetch-Site values
        (None when absent). The lookup checks them: the Origin rule (an allow-listed Origin, trailing "/"
        stripped, or Sec-Fetch-Site "same-origin") and the CSRF token, answering Denied("origin_rejected")
        or Denied("csrf_failed"). `origin` and `sec_fetch_site` travel on every lookup (None when absent).
        purpose="session" is a read that serves GET /session: only it returns `Caller.csrf_token`. The token is
        stable for the session's life (derived from the session, not stored), and the facade may cache it with the
        Caller for up to its cache bound. A core that ever changes a live session's token must first end that
        session with a revocation, so no cached Caller can serve the old one.
        """
        ...

    def revocations(self) -> AsyncIterator[Union[Subscribed, Revocation]]:
        """The revocation feed.

        It first yields one `Subscribed` once the core has confirmed the subscription, then one
        `Revocation` per revoked session, as they happen. A user-wide revocation (a disabled user, a
        removed grant) arrives as one `Revocation` per `session_ref` of that user. Ending or raising
        means the feed is down; until the next `Subscribed` the facade caches nothing.
        """
        ...


# ---- core ----

CoreErrorKind = Literal["not_found", "forbidden", "conflict", "unavailable", "invalid", "gone", "throttled"]
DEFAULT_CODES = {"not_found": "not_found", "forbidden": "forbidden", "conflict": "conflict",
                 "unavailable": "unavailable", "invalid": "validation_failed", "gone": "cursor_expired",
                 "throttled": "throttled"}
DEFAULT_RETRYABLE = {"unavailable": True, "throttled": True}


class CoreError(Exception):
    """A typed refusal from the core. The facade maps `kind` to a status and keeps `code`."""

    def __init__(self, kind: CoreErrorKind, code: str | None = None, message: str | None = None,
                 retryable: bool | None = None, retry_after_s: int | None = None,
                 extra: dict[str, Any] | None = None):
        self.kind = kind
        self.code = code or DEFAULT_CODES[kind]
        self.message = message or self.code.replace("_", " ")
        self.retryable = DEFAULT_RETRYABLE.get(kind, False) if retryable is None else retryable
        self.retry_after_s = retry_after_s
        self.extra = extra or {}  # members a refusal adds to its body (`budget`, `used_bytes` on over_budget)
        super().__init__(f"{kind}:{self.code}")


@dataclass(frozen=True)
class LoginPoll:
    state: Literal["pending", "approved", "delivered", "expired"]
    poll_after_ms: int | None = None
    credential: str | None = None  # never sent since reader-core draft 13 (confirm_login releases the session)
    expires_at: datetime | None = None


@dataclass(frozen=True)
class LoginApproval:
    """What confirming a sign-in link did (reader-core draft 12)."""
    outcome: Literal["approved", "activated", "signed_in"]
    # approved: a login link; its page shows `code`, which the Reader that asked sends to confirm_login.
    # activated: a mailed invitation; no session. signed_in: a printed bearer link; a session for this browser.
    credential: str | None = None  # only with "signed_in": the confirming browser's new session cookie value
    expires_at: datetime | None = None  # the new session's expiry, with the credential
    code: str | None = None  # only with "approved"
    requested_at: datetime | None = None  # only with "approved": when the login was started


@dataclass(frozen=True)
class LoginConfirmed:
    """The session a correct confirmation code releases, once (reader-core draft 13)."""
    credential: str
    expires_at: datetime


@dataclass(frozen=True)
class ExchangedSession:
    """The session a grant exchange creates (reader-core draft 18): released once, as a sign-in releases one."""
    credential: str
    expires_at: datetime  # the end of the session; `expires` on the wire is the same moment as Unix seconds


@dataclass(frozen=True)
class Page:
    items: list[dict[str, Any]]
    next_cursor: str | None
    as_of: datetime


@dataclass(frozen=True)
class SendResult:
    attempt: dict[str, Any]
    created: bool  # False: an idempotent repeat of an existing attempt


@dataclass(frozen=True)
class LocalSendResult:
    record: dict[str, Any]  # the Reader API's LocalSendRecord
    created: bool  # False: an idempotent repeat of an existing record


@dataclass(frozen=True)
class DeviceWriteResult:
    answer: dict[str, Any]  # the Reader API's ContactWrite or ChannelWrite
    created: bool  # False: an idempotent repeat of a write already accepted under this key


@dataclass(frozen=True)
class PushSubscriptionResult:
    answer: dict[str, Any]  # the Reader API's PushSubscription: never the endpoint's path or a key
    created: bool  # False: the caller's existing subscription for this endpoint, keys replaced


@dataclass(frozen=True)
class ReportResult:
    answer: dict[str, Any]  # the Reader API's Report: never the note
    created: bool  # False: the caller's existing report of this target, as first made


@dataclass(frozen=True)
class EventBatch:
    events: list[dict[str, Any]] = field(default_factory=list)  # EventEnvelope dicts, oldest first
    cursor: str = ""  # where the next read continues; event_id of an envelope is also a cursor


@runtime_checkable
class ReaderCore(Protocol):
    async def health(self) -> dict[str, Any]: ...

    async def start_login(self, email: str, *, origin: str | None, sec_fetch_site: str | None,
                          client_address: str) -> dict[str, Any]:
        """Start a magic-link login. The core checks `origin` (and `Sec-Fetch-Site`, when sent) against
        its own allow-list and refuses with CoreError("forbidden", "origin_rejected"); None means absent.
        `client_address` is the browser's IP address as the facade derives it; the core keys its per-client
        login limits on it and refuses over a limit with CoreError("throttled", "rate_limited", retry_after_s=...)."""
        ...

    async def poll_login(self, request_id: str, *, client_address: str) -> LoginPoll:
        """Poll a login request; over the limit for `client_address`, CoreError("throttled", "rate_limited")."""
        ...

    async def approve_link(self, token: str, *, origin: str | None, sec_fetch_site: str | None,
                           client_address: str) -> LoginApproval:
        """Confirm a sign-in link (reader-core draft 12). The token is used whatever it confirms. Refusals:
        CoreError("throttled", "rate_limited") over the per-source limit, ("forbidden", "origin_rejected") by the
        login Origin rule, ("not_found", "not_found") for a token that approves nothing."""
        ...

    async def confirm_login(self, request_id: str, code: str, *, client_address: str) -> LoginConfirmed:
        """Release the session of an approved login on its confirmation code (reader-core draft 13). Refusals:
        ("not_found") unknown, expired, ended or delivered; ("conflict", "not_approved") before the link is confirmed;
        ("invalid", "code_rejected", extra={"attempts_left": n}); ("throttled", "rate_limited")."""
        ...

    async def logout(self, caller: Caller) -> None: ...

    async def list_devices(self, caller: Caller, cursor: str | None, limit: int) -> Page: ...

    async def list_identities(self, caller: Caller) -> Page: ...

    async def list_conversations(self, caller: Caller, cursor: str | None, limit: int) -> Page: ...

    async def get_conversation(self, caller: Caller, conversation_id: str) -> dict[str, Any]: ...

    async def mark_read(self, caller: Caller, conversation_id: str, up_to: str) -> None: ...

    async def list_messages(self, caller: Caller, conversation_id: str, cursor: str | None, limit: int) -> Page: ...

    async def list_contacts(self, caller: Caller, cursor: str | None, limit: int) -> Page: ...

    async def list_channels(self, caller: Caller) -> Page: ...

    async def create_send_attempt(self, caller: Caller, request: dict[str, Any]) -> SendResult:
        """Idempotent by `client_attempt_id`: same body returns the existing attempt, a different one is conflict."""
        ...

    async def get_send_attempt(self, caller: Caller, attempt_id: str) -> dict[str, Any]: ...

    async def get_send_options(self, caller: Caller, identity_id: str, target: dict[str, Any],
                               scope_id: str | None) -> dict[str, Any]:
        """The Reader API's SendOptions for one identity and target (chat send extensions). Reads, sends nothing.
        `scope_id` None asks for the default scope; one the identity and target do not list is
        CoreError("invalid", "scope_not_available")."""
        ...

    async def report_local_send(self, caller: Caller, report: dict[str, Any]) -> LocalSendResult:
        """Records a send the caller's own device made over Bluetooth or USB (chat send extensions); a record, never a
        send. Idempotent by `client_attempt_id`: the same report returns the existing record, another report is
        conflict, a key that holds a Backend attempt is CoreError("conflict", "path_conflict")."""
        ...

    # ---- contact and channel writes (reader-core draft 10) ----
    # Each creating operation carries the Reader API's `Idempotency-Key` as `idempotency_key`, scoped to the caller: the
    # same key and request is `created=False` with the existing answer, the same key and another request is
    # CoreError("conflict", "conflict"). Refusals are the core's: 404 `not_found` is one answer for an identity that is
    # not the caller's, a contact or channel the caller cannot see and an invite that is unknown, expired or used up;
    # 403 `identity_receive_only` / `identity_device_absent`; 422 `invalid_link` / `invalid`; 409 `already_held`,
    # `not_held`, `already_member`, `not_member`, `revision_conflict`; 403 `public_channel_fixed`, `channel_not_shareable`.

    async def add_contact(self, caller: Caller, idempotency_key: str, request: dict[str, Any]) -> DeviceWriteResult: ...

    async def update_contact(self, caller: Caller, contact_id: str, request: dict[str, Any]) -> dict[str, Any]: ...

    async def remove_contact(self, caller: Caller, contact_id: str, identity_id: str,
                             idempotency_key: str) -> DeviceWriteResult: ...

    async def list_channel_catalogue(self, caller: Caller) -> Page: ...

    async def add_channel(self, caller: Caller, idempotency_key: str, request: dict[str, Any]) -> DeviceWriteResult: ...

    async def leave_channel(self, caller: Caller, channel_id: str, identity_id: str,
                            idempotency_key: str) -> DeviceWriteResult: ...

    async def create_channel_invite(self, caller: Caller, channel_id: str,
                                    request: dict[str, Any] | None) -> dict[str, Any]:
        """A new invite on every call; `request` is what the caller asked of it (None: nothing)."""
        ...

    async def get_device_write(self, caller: Caller, write_id: str) -> dict[str, Any]: ...

    # ---- Web Push (reader-core draft 11) ----
    # The core delivers every push itself; the facade only relays these operations. The subscription's `endpoint` and
    # `keys` go to the core in `create_push_subscription` and are never returned, logged or put in an error. Refusals
    # are the core's: 404 `not_found` is one answer for a subscription of another user and one that does not exist;
    # 422 `invalid` for a stale `key_id` or a muted id the caller cannot read, `push_endpoint_rejected` for an endpoint the
    # core does not allow; 409 `revision_conflict`; 429 `throttled` (with `retry_after_s`) on a test push.

    async def get_push_key(self, caller: Caller) -> dict[str, Any]: ...

    async def list_push_subscriptions(self, caller: Caller) -> Page: ...

    async def create_push_subscription(self, caller: Caller, request: dict[str, Any]) -> PushSubscriptionResult: ...

    async def delete_push_subscription(self, caller: Caller, subscription_id: str) -> None: ...

    async def test_push_subscription(self, caller: Caller, subscription_id: str) -> dict[str, Any]: ...

    async def get_push_preferences(self, caller: Caller) -> dict[str, Any]: ...

    async def update_push_preferences(self, caller: Caller, request: dict[str, Any]) -> dict[str, Any]: ...

    # ---- reports (reader-core draft 19) ----
    # The facade validates the request against the Reader API's `ReportRequest` and forwards it with the caller; whether the
    # caller can read the target, the one report per user and target, and what is stored are the core's. Refusals are the
    # core's: 404 `not_found` is one answer for a conversation, message or contact the caller cannot read and one that does
    # not exist; 422 `malformed_request` for a body the core's own check refuses. The note is passed on and never logged.

    async def create_report(self, caller: Caller, request: dict[str, Any]) -> ReportResult:
        """Records the caller's report of a message or a contact: `created=True` for a new report, `created=False` with the
        caller's existing report of the same target, whose reason and time are as first made."""
        ...

    # ---- device assignment offers (reader-core drafts 22 and 23) ----
    # The facade checks the session, CSRF and Origin, the capability and the `Idempotency-Key`, and forwards. Which offers are
    # the caller's, the replay by key, the clock, the offerer's authority and the rules of an assignment are the core's. An
    # offer to another account is the 404 `not_found` of one that does not exist; every other refusal is a 409 with its reason.

    async def list_assignment_offers(self, caller: Caller) -> Page:
        """The pending offers made to the caller, newest first; not paged."""
        ...

    async def accept_assignment_offer(self, caller: Caller, offer_id: str, idempotency_key: str) -> dict[str, Any]:
        """Accepts the offer: the device is assigned to the caller. Answers the offer, now `accepted`; a repeat of the same
        key and request answers the first answer."""
        ...

    async def decline_assignment_offer(self, caller: Caller, offer_id: str, idempotency_key: str) -> dict[str, Any]:
        """Declines the offer and assigns nothing. Answers the offer, now `declined`; a repeat as for an accept."""
        ...

    async def read_events(self, caller: Caller, cursor: str | None, wait_s: float) -> EventBatch:
        """Events after `cursor` (None: from now) the caller may see.

        Returns at once when any are held, else waits up to `wait_s` for one. An expired or unknown
        cursor raises CoreError("gone").
        """
        ...

    async def create_lease(self, caller: Caller) -> dict[str, Any]: ...

    async def list_lease_keys(self, caller: Caller) -> dict[str, Any]: ...

    # ---- endpoint discovery (reader-core draft 17) ----
    # No caller: the two documents are public. The core signs them (the facade holds no key) and a core with no endpoint
    # discovery configured raises CoreError("not_found"). The facade decides who may have the full form; the core
    # answers whatever form it is asked.

    async def endpoint_catalogue(self, form: str) -> dict[str, Any]:
        """The signed catalogue document (contracts/endpoint-discovery/v1) in `form`, "public" or "full"."""
        ...

    async def endpoint_identity(self, nonce: str, host: str) -> dict[str, Any]:
        """One fresh signed identity document naming exactly this `nonce` (8 to 64 of A-Za-z0-9_-) and `host`."""
        ...

    # ---- the session exchange (reader-core draft 18) ----

    async def issue_endpoint_grant(self, caller: Caller, audience_instance_id: str) -> dict[str, Any]:
        """One signed one-use grant for `audience_instance_id` (reader-core `issueEndpointGrant`). Refusals:
        ("not_found") no endpoint discovery, or the caller is not a session; ("forbidden", "authorization_stale");
        ("forbidden", "session_ended"); ("invalid") an audience that is not an instance of the catalogue."""
        ...

    async def accept_endpoint_grant(self, grant: dict[str, Any], origin: str | None) -> ExchangedSession:
        """Accept a grant and create a session (reader-core `acceptEndpointGrant`); `origin` is the request's Origin
        header or None. Refusals, in the core's order: ("forbidden", code) with code one of origin_rejected,
        foreign_deployment, unknown_issuer, bad_signature, wrong_audience, grant_expired, user_not_authorized,
        authorization_stale; ("conflict", "grant_replayed"); ("not_found") no endpoint discovery."""
        ...


# ---- observations (contracts/observations/v1) ----

Provenance = Literal["own_fleet", "shared_fleet", "approved_public_source"]


@dataclass(frozen=True)
class ScopedObserver:
    """One observer a caller may see, as the core decides it. The facade never computes or widens this."""

    observer_id: str  # the opaque id the API reports for this observer
    provenance: Provenance  # which rule made it visible
    location_precision_m: float | None  # None: the location is withheld; else the radius it may be shown at


@dataclass(frozen=True)
class ObserverPage:
    items: list[dict[str, Any]]  # Observer dicts
    next_cursor: str | None


@dataclass(frozen=True)
class SnapshotResult:
    items: list[dict[str, Any]]  # Reception dicts, oldest first
    cursor: str  # hand to the event stream or to a later `since`
    expires_at: datetime  # when the cursor stops being accepted


@runtime_checkable
class ObservationScope(Protocol):
    """The core's call: which observers this caller may see, and how each location may be shown.

    A caller whose rules match nothing gets an empty list, never an error. An answer the core cannot give
    raises CoreError("unavailable"). The facade passes the answer to the ReceptionStore unchanged.
    """

    async def visible_observers(self, caller: Caller) -> Sequence[ScopedObserver]: ...


@runtime_checkable
class ReceptionStore(Protocol):
    """Observers and receptions. Every method answers only for the observers in `scope`, and nothing else.

    A cursor that is malformed, was not issued to this caller, or is outside retention raises
    CoreError("gone"); a store that cannot answer raises CoreError("unavailable").
    """

    async def observers(self, caller: Caller, scope: Sequence[ScopedObserver], cursor: str | None,
                        limit: int) -> ObserverPage: ...

    async def snapshot(self, caller: Caller, scope: Sequence[ScopedObserver], since: str | None,
                       limit: int) -> SnapshotResult: ...

    async def events_after(self, caller: Caller, scope: Sequence[ScopedObserver], cursor: str | None,
                           wait_s: float) -> EventBatch:
        """ObservationEvent dicts (kind `reception`) after `cursor` (None: from now), oldest first; waits up to
        `wait_s` for one when none is held. `EventBatch.cursor` is where the next read continues."""
        ...


# ---- access tokens (contracts/access-tokens/v1) ----

@runtime_checkable
class OperatorReadsCore(Protocol):
    """The core's five reads for an operator's tool (`operator_reads.ROUTES`), for a browser session or an agent token."""

    async def read(self, op: str, caller: Caller, args: dict[str, str]) -> dict[str, Any]:
        """The answer of `op` as its contract writes it. A refusal raises CoreError: `session_ended`, `forbidden`,
        `not_found`, `rate_limited` (with `retry_after_s`) or `core_unavailable`."""
        ...


class TokenCore(Protocol):
    """The core's three access-token operations, which the facade calls for a browser session only.

    The facade never calls them for a request that presents a bearer: it refuses that itself (403
    `token_cannot_mint`). A refusal raises CoreError with the contract's code: `session_ended` (the session or its
    account no longer holds; the facade answers 401 `unauthenticated`), `token_cannot_mint` and `forbidden` (403),
    `not_found` (404), `invalid_value`, `invalid_expiry` and `fleet_mismatch` (422), `rate_limited` (429, with
    `retry_after_s`), or `core_unavailable` (503). The mint's answer is the only one that carries a secret.
    """

    async def mint_token(self, caller: Caller, request: dict[str, Any]) -> dict[str, Any]:
        """`MintResult` (`{token, secret}`): the request is passed on as the client sent it; the core judges it."""
        ...

    async def list_tokens(self, caller: Caller) -> dict[str, Any]:
        """`TokenList` (`{tokens}`): the tokens the caller minted, and no others."""
        ...

    async def revoke_token(self, caller: Caller, token_id: str) -> dict[str, Any]:
        """The revoked `Token`; another person's token id is `not_found`, as one that does not exist."""
        ...


@dataclass(frozen=True)
class CoverageResult:
    """One answer of the core's native coverage credential operations: the Reader API's own body and its status (200,
    or 201 where the operation issued something)."""
    status: int
    body: dict[str, Any]


@runtime_checkable
class CoverageCore(Protocol):
    """The core's seven native coverage credential operations (Reader API draft 22), which the facade calls for the
    caller's session. The facade passes the request as it arrived: a path member as sent, `key` the `Idempotency-Key`
    (None when absent) and `body` the JSON body (None when it is not JSON), because the core judges them in the
    contract's order (`native-order`). A refusal raises CoreError with the contract's code: `not_found` (404),
    `forbidden` (403, an agent token on a write), `invalid` (422), `conflict`, `source_retired` and
    `consent_not_recorded` (409), `session_ended`, `rate_limited` or `core_unavailable`. Only an issuing answer (201)
    carries a credential's value.
    """

    async def list_sources(self, caller: Caller) -> CoverageResult: ...

    async def create_source(self, caller: Caller, key: str | None, body: Any) -> CoverageResult: ...

    async def get_source(self, caller: Caller, source_id: str) -> CoverageResult: ...

    async def record_consent(self, caller: Caller, source_id: str, body: Any) -> CoverageResult: ...

    async def withdraw_consent(self, caller: Caller, source_id: str, body: Any) -> CoverageResult: ...

    async def rotate_credential(self, caller: Caller, source_id: str, key: str | None) -> CoverageResult: ...

    async def revoke_credential(self, caller: Caller, source_id: str, credential_id: str) -> CoverageResult: ...


@dataclass(frozen=True)
class NativePushResult:
    """One answer of the core's native push token operations: the status (201 for a first registration, 200 for one the
    session already held, and for a removal) and the Reader API's own body (`NativePushRegistration`; `{}` for a removal)."""
    status: int
    body: dict[str, Any]


@runtime_checkable
class DiagnosticsCore(Protocol):
    """The core's store of the app's own diagnostic records (Reader API draft 29, `POST /diagnostics`). The facade has
    checked the batch's size and schema; the core stores all of it for the caller's account or nothing, and answers how
    many records it took. A refusal raises CoreError with the contract's code: `throttled` (429, the session has sent
    its hour's batches; `retry_after_s` says how long to wait), `invalid` (422), `not_found` (404, a core that does not
    store diagnostics), `session_ended` or `core_unavailable`. No message or log line of either side carries a record.
    """

    async def submit(self, caller: Caller, body: dict[str, Any]) -> int: ...


@runtime_checkable
class NativePushCore(Protocol):
    """The core's two native push token operations (Reader API draft 28), which the facade calls for the caller's
    session. The facade passes the body as it arrived once its shape has been checked: the core judges the rest (the
    platform, the token's shape, who holds the token) and the session. A refusal raises CoreError with the contract's
    code: `invalid`, `unsupported_platform` or `invalid_token_shape` (422), `conflict` (409, a token another account
    holds), `not_found` (404, the capability off or an agent token), `session_ended`, `rate_limited` or
    `core_unavailable`. The token is write-only: no answer, message or log line of either side carries it.
    """

    async def register(self, caller: Caller, body: dict[str, Any]) -> NativePushResult: ...

    async def deregister(self, caller: Caller, body: dict[str, Any]) -> NativePushResult: ...


# ---- the core's last log events (contracts/admin-api/v1, readEvents) ----

@runtime_checkable
class EventCore(Protocol):
    """The core's last log events. Raises CoreError `session_ended` (401), `forbidden` (403: not an Instance Admin now, or
    a token that names a fleet), `rate_limited` (429) or `core_unavailable`."""

    async def read_events(self, caller: Caller, *, since: float | None, device: str | None, request_id: str | None,
                          limit: int) -> dict[str, Any]:
        """`{started_at, held_from, through, events}`: the oldest `limit` matching events after `since`, oldest first."""
        ...
