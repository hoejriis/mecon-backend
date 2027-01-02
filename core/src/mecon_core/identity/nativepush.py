"""Native push tokens (Reader API draft 28, ``PUT`` and ``DELETE /push/native``): the token a signed-in app registers
so the core can later push to it. The core stores the token and nothing else about a push: no message, no sender, no
conversation. The sender is ``identity.pushsender``.

Two core operations, the facade's calls for a signed-in caller (behind the service token, never on the Proxy
allowlist; ``access.core_operation``):

    POST /push-native/put      registerNativePush    {caller, body}
    POST /push-native/delete   deregisterNativePush  {caller, body}

``body`` is the request's JSON body as it arrived (null when it is not JSON): the core judges it, in the contract's
order, so a malformed body is refused the same whoever sent it. An answer is the Reader API's own body with its status
(``registerNativePush``: 201 for a new registration, 200 for one the session already held; ``deregisterNativePush``:
200 and ``{}``, which the facade turns into 204), or ``{code, retryable}`` with the refusal's.

The rules, each one the contract's:

- A registration is bound to the session that made it and to its account, one per session and installation (the
  ``platform``, ``app_id`` and ``environment``). A different token for the same installation replaces the session's
  earlier one; the same token again is the same registration (idempotent, 200, nothing changes).
- A token has one holder. A token another account holds is refused 409 ``conflict``, and nothing is moved or removed:
  one account never takes over another's registration. The same account registering a token its other session holds
  moves it to the asking session.
- ``deregisterNativePush`` removes the caller's own registration of that token. A token that is unknown, or is another
  account's, is the same answer (200, nothing removed): no call is an existence oracle.
- The session's end (logout, revocation, expiry) removes its registrations (a trigger, ``identity.migrations`` step 3);
  so does the account's removal. An agent token has no session and is refused (the capability has no area).
- The token is stored in clear (the sender must read it back) and appears in no answer, no log line and no audit
  entry.
"""
from __future__ import annotations

import logging
import re
import sqlite3

from starlette.routing import Route

from .. import access
from .service import iso

log = logging.getLogger("mecon_core.identity")

CAPABILITY = "push_native.manage"
PLATFORM = "apns"
ENVIRONMENTS = ("production", "sandbox")
TOKEN_SHAPE = re.compile(r"[0-9a-f]{64,200}")  # an APNs device token: 32 to 100 bytes, lower-case hex
APP_ID_SHAPE = re.compile(r"[A-Za-z0-9.-]{1,155}")
MEMBERS = frozenset({"platform", "token", "app_id", "environment"})
ERRORS = {"invalid": 422, "invalid_token_shape": 422, "unsupported_platform": 422, "conflict": 409,
          "session_ended": 403}


class Refusal(Exception):
    """A refusal the contract names; the transaction it is raised in records nothing."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code
        self.status = ERRORS[code]


def check(body: object) -> dict:
    """The request body against the contract's ``NativePushRequest``. First its structure (an object with exactly the
    four members, each a string: 422 ``invalid``), then the installation (``environment`` and ``app_id``: ``invalid``),
    then ``unsupported_platform``, then ``invalid_token_shape``."""
    if not isinstance(body, dict) or set(body) != MEMBERS or not all(isinstance(v, str) for v in body.values()):
        raise Refusal("invalid")
    if body["environment"] not in ENVIRONMENTS or APP_ID_SHAPE.fullmatch(body["app_id"]) is None:
        raise Refusal("invalid")
    if body["platform"] != PLATFORM:
        raise Refusal("unsupported_platform")
    if TOKEN_SHAPE.fullmatch(body["token"]) is None:
        raise Refusal("invalid_token_shape")
    return body


def _answer(b: dict, registered_at: int) -> dict:
    return {"platform": b["platform"], "app_id": b["app_id"], "environment": b["environment"],
            "registered_at": iso(registered_at)}


def register(conn: sqlite3.Connection, account_id: str, session_ref: str, body: object, now: int) -> tuple[int, dict]:
    """Register the token for the caller's live session. Runs in the caller's write transaction."""
    b = check(body)
    session = conn.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ? AND account_id = ? "
                           "AND ended_at IS NULL", (session_ref, account_id)).fetchone()
    if session is None:  # the session ended between the resolver's read and this write
        raise Refusal("session_ended")
    sid = session[0]
    install = (b["platform"], b["app_id"], b["environment"])
    held = conn.execute("SELECT registration_id, account_id, session_id, registered_at FROM identity_native_push "
                        "WHERE platform = ? AND app_id = ? AND environment = ? AND token = ?",
                        (*install, b["token"])).fetchone()
    if held is not None and held[1] != account_id:
        raise Refusal("conflict")
    if held is not None and held[2] == sid:  # the same registration again
        return 200, _answer(b, held[3])
    had = conn.execute("SELECT 1 FROM identity_native_push WHERE session_id = ? AND platform = ? AND app_id = ? "
                       "AND environment = ?", (sid, *install)).fetchone() is not None
    # This session's earlier token for the installation, and this account's other session's hold of this token, go.
    conn.execute("DELETE FROM identity_native_push WHERE session_id = ? AND platform = ? AND app_id = ? "
                 "AND environment = ?", (sid, *install))
    if held is not None:
        conn.execute("DELETE FROM identity_native_push WHERE registration_id = ?", (held[0],))
    conn.execute("INSERT INTO identity_native_push (account_id, session_id, platform, app_id, environment, token, "
                 "registered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                 (account_id, sid, *install, b["token"], now))
    log.info("native push registered (%s, %s, %s)", b["platform"], b["app_id"], b["environment"],
             extra={"platform": b["platform"], "app": b["app_id"], "environment": b["environment"]})
    return (200 if had or held is not None else 201), _answer(b, now)


def deregister(conn: sqlite3.Connection, account_id: str, body: object) -> tuple[int, dict]:
    """Remove the caller's own registration of the token; any other token is the same answer."""
    b = check(body)
    n = conn.execute("DELETE FROM identity_native_push WHERE account_id = ? AND platform = ? AND app_id = ? "
                     "AND environment = ? AND token = ?",
                     (account_id, b["platform"], b["app_id"], b["environment"], b["token"])).rowcount
    log.info("native push deregistered (%s, %s, %s, %d removed)", b["platform"], b["app_id"], b["environment"], n,
             extra={"platform": b["platform"], "app": b["app_id"], "environment": b["environment"], "removed": n})
    return 200, {}


def routes(identity) -> list[Route]:
    def request(b: object) -> dict:
        if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", "body"}:
            raise access.Malformed()
        return b

    def before(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
        return None if identity.push_native else (404, {"code": "not_found", "retryable": False})

    async def write(fn):
        try:
            return await identity.write(fn)
        except Refusal as r:
            return r.status, {"code": r.code, "retryable": False}

    async def put(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        ref = body["caller"]["session_ref"]
        return await write(lambda c: register(c, allowed.account_id, ref, body.get("body"), now))

    async def delete(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        return await write(lambda c: deregister(c, allowed.account_id, body.get("body")))

    def op(path, name, answer):
        return access.core_operation(identity, path, name, capability=CAPABILITY, request=request, answer=answer,
                                     before=before)

    return [op("/push-native/put", "registerNativePush", put),
            op("/push-native/delete", "deregisterNativePush", delete)]
