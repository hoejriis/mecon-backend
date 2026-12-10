"""The tokens module's routes: the three operations of contracts/access-tokens/v1, as core operations the facade calls
for a browser session.

    POST /tokens/mint      mintToken    {caller, bearer_presented?, token: <MintRequest>}   201 {token, secret}
    POST /tokens/list      listTokens   {caller, bearer_presented?}                         200 {tokens}
    POST /tokens/revoke    revokeToken  {caller, bearer_presented?, token_id}               200 <Token>

Each is declared through ``access.core_operation`` (capability ``tokens.manage``), so the service token, the body and
the core's availability are checked first. Then, before the session is looked at: a request on which the facade saw
``Authorization: Bearer`` (``bearer_presented``), or whose caller reference is a token's, is 403
``token_cannot_mint``: no token mints, sees or ends a token. Then the session (an ended one, or one of an account that
is not enabled, is 401 ``unauthenticated``), then the operation's own checks in the contract's order. An answer of
the core is ``{code, retryable}``; the facade adds its ``message`` and ``request_id``.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from . import store

CAPABILITY = "tokens.manage"


def _base(b: object, extra: frozenset[str]) -> dict:
    if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", "bearer_presented"} | extra:
        raise access.Malformed()
    if "bearer_presented" in b and not isinstance(b["bearer_presented"], bool):
        raise access.Malformed()
    return b


def mint_request(b: object) -> dict:
    b = _base(b, frozenset({"token"}))
    if "token" not in b:  # its members are judged by the mint, in the contract's order
        raise access.Malformed()
    return b


def list_request(b: object) -> dict:
    return _base(b, frozenset())


def revoke_request(b: object) -> dict:
    b = _base(b, frozenset({"token_id"}))
    if not isinstance(b.get("token_id"), str) or not 1 <= len(b["token_id"]) <= 64:
        raise access.Malformed()
    return b


def error(code: str) -> tuple[int, dict]:
    return store.ERRORS[code], {"code": code, "retryable": code == "rate_limited"}


def no_token(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
    """The first check: a presented bearer, or a caller that is a token, cannot mint, list or revoke."""
    if body.get("bearer_presented") is True or store.is_token_ref(ref.session_ref):
        return error("token_cannot_mint")
    return None


def refused(r: access.Refused):
    """The session is gone or its account is not enabled: 401 ``unauthenticated``. ``tokens.manage`` is the caller's
    own account, so no other refusal reaches here."""
    status, body = error("unauthenticated") if r.reason == "session_ended" else error("not_found")
    return access.json_answer(status, body)


def routes(identity) -> list[Route]:
    async def write(fn):
        try:
            return await identity.write(fn)
        except store.Refusal as r:
            return error(r.code)

    async def mint(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()

        def job(c):
            row, secret = store.mint(c, allowed.account_id, body["token"], now)
            return 201, {"token": row.record(), "secret": secret}
        return await write(job)

    async def listing(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        try:
            rows = await identity.read(lambda c: store.listed(c, allowed.account_id))
        except store.Refusal as r:
            return error(r.code)
        return 200, {"tokens": [r.record() for r in rows]}

    async def revoke(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: (200, store.revoke(c, allowed.account_id, body["token_id"], now).record()))

    def op(path, name, request, answer):
        return access.core_operation(identity, path, name, capability=CAPABILITY, request=request, answer=answer,
                                     before=no_token, refuse=refused)

    return [op("/tokens/mint", "mintToken", mint_request, mint),
            op("/tokens/list", "listTokens", list_request, listing),
            op("/tokens/revoke", "revokeToken", revoke_request, revoke)]
