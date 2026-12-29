"""``GET /fleet-receivers`` (contracts/fleet-receivers/v1): the public map feed's one question to the core, which
receivers are in the instance owner's fleets (``own``) and which are in any fleet (``fleeted``).

- **Its own token.** ``[fleet_receivers] token_file`` is this operation's service token, accepted here and nowhere else.
  The facade's token is refused here, and the core refuses to start when the two files hold the same token. Without
  the ``Authorization: Bearer`` header, or with a wrong token, the answer is 401 ``service_unauthorized`` and nothing is
  read.
- **Both sets, whole.** Built at every request from the devices module (``devices.api.receiver_sets``). Never a page,
  a delta or a shortened list: over 10,000 keys in a set, or over 2 MiB in all, is 503 ``too_many``.
- **Versions.** ``version`` is a hash of both sets, sent as the quoted ``ETag``. ``If-None-Match`` naming the current
  version is answered 304 with no body. Every answer carries ``Cache-Control: no-store``.
- **Fail closed.** A store that cannot be read, or a configured owner that is not an enabled account, is 503
  ``core_unavailable``, so the feed publishes nothing rather than trusting empty sets.
"""
from __future__ import annotations

import hmac
import json
import logging
import sqlite3

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .config import ConfigError, FleetReceiversConfig, read_secret_file
from .devices import api as devices_api
from .errors import CoreUnavailable
from .service import Core

LOG = logging.getLogger("mecon_core.fleet_receivers")
PATH = "/fleet-receivers"
TOKEN_MIN_BYTES = 32
NO_STORE = {"Cache-Control": "no-store"}


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status, headers=NO_STORE)


def read_token(cfg: FleetReceiversConfig, *, other_tokens: tuple[bytes, ...] = ()) -> bytes:
    """The operation's token, read once at start. ``ConfigError`` when the file is not a mode-600 file of at least 32
    bytes, or holds another operation's token (``other_tokens``, the facade's): a token must be this operation's own."""
    token = read_secret_file(cfg.token_file, what="fleet_receivers.token_file", min_bytes=TOKEN_MIN_BYTES)
    if any(hmac.compare_digest(token, other) for other in other_tokens):
        raise ConfigError("fleet_receivers.token_file holds another operation's token: it must be this operation's own")
    return token


def _token_ok(expected: bytes, authorization: str | None) -> bool:
    if not authorization or not authorization.startswith("Bearer "):
        return False
    return hmac.compare_digest(expected, authorization[len("Bearer "):].encode("utf-8", "replace"))


def route(core: Core, cfg: FleetReceiversConfig, token: bytes) -> Route:
    def read() -> tuple[list[str], list[str]]:
        try:
            with core.read() as conn:
                return devices_api.receiver_sets(conn, cfg.owner_account_id)
        except devices_api.ReceiversOwnerUnknown:
            LOG.error("fleet-receivers: the configured owner is not an enabled account; answering 503",
                      extra={"account": cfg.owner_account_id})
            raise CoreUnavailable() from None
        except sqlite3.Error:
            LOG.error("fleet-receivers: the store cannot be read", exc_info=True)
            raise CoreUnavailable() from None

    async def get(request: Request) -> Response:
        if not _token_ok(token, request.headers.get("authorization")):
            return _error(401, "service_unauthorized")
        try:
            own, fleeted = await run_in_threadpool(read)
        except CoreUnavailable:
            return _error(503, "core_unavailable")
        if len(own) > devices_api.RECEIVERS_MAX_KEYS or len(fleeted) > devices_api.RECEIVERS_MAX_KEYS:
            return _error(503, "too_many")
        version = devices_api.receivers_version(own, fleeted)
        etag = f'"{version}"'
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag, **NO_STORE})
        body = json.dumps({"version": version, "own": own, "fleeted": fleeted}, separators=(",", ":")).encode("ascii")
        if len(body) > devices_api.RECEIVERS_MAX_BYTES:
            return _error(503, "too_many")
        return Response(body, media_type="application/json", headers={"ETag": etag, **NO_STORE})

    return Route(PATH, get, methods=["GET"])
