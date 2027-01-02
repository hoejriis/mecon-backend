"""Stub cores that serve the facade-to-core contracts over the fake world, on a real loopback socket.

- `StubCore` serves contracts/session-lookup/v1 (`POST /lookup`, `GET /revocations`) over `FakeSessionLookup`.
- `StubReaderCore` serves every contracts/reader-core/v1 operation over `FakeReaderCore`.

Decisions come from the fakes (the same ones the facade's tests use); this module adds only the HTTP shape, in the
contracts' order of checks: the service token (401 `service_unauthorized`), the body against the operation's
request schema (422 `malformed_request`, a fixed body), then the fake's answer turned into the contract's status
and body by `dispatch`. `serve(app)` runs any ASGI app under uvicorn in the running event loop.

They serve synthetic worlds only: the tests and the app test endpoint (`mecon_reader_backend.app_test`). The
service token is given by the caller or made up per stub, and never logged.
"""
from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import secrets
from datetime import timedelta
from typing import Any

import uvicorn

from ..core_schema import valid
from ..ports import Caller, CoreError, Denied, EventBatch, LoginApproval, LoginPoll, Page, Revocation, Subscribed
from ..reader_core_schemas import OPERATIONS
from .core import FakeReaderCore
from .lookup import FakeSessionLookup
from .world import World, iso, now

HEARTBEAT = b": heartbeat\n\n"
MALFORMED = {"code": "malformed_request", "retryable": False}
INVALID = {"code": "invalid", "retryable": False}  # createSendAttempt: a well-formed envelope, a refused `request`
SERVICE_UNAUTHORIZED = {"code": "service_unauthorized"}


def caller_wire(c: Caller) -> dict[str, Any]:
    body = {"user_id": c.user_id, "session_ref": c.session_ref, "role": c.role, "break_glass": c.break_glass,
            "display_name": c.display_name, "capabilities": dict(c.capabilities), "expires_at": iso(c.expires_at)}
    if c.csrf_token is not None:
        body["csrf_token"] = c.csrf_token
    if c.credential is not None:
        body["credential"] = c.credential
    if c.exchanged:
        body["exchanged"] = True
    return body


def answer_wire(answer: Caller | Denied) -> tuple[int, dict[str, Any]]:
    """A port answer as the contract's status and body."""
    if isinstance(answer, Caller):
        return 200, caller_wire(answer)
    if answer.reason == "core_unavailable":
        return 503, {"reason": "core_unavailable", "retryable": True}
    return 403, {"reason": answer.reason, "retryable": False}


def item_wire(item: Subscribed | Revocation) -> dict[str, Any]:
    if isinstance(item, Subscribed):
        return {"type": "subscribed"}
    return {"type": "revocation", "session_ref": item.session_ref, "reason": item.reason}


def sse(obj: dict) -> bytes:
    return b"data: " + json.dumps(obj, separators=(",", ":")).encode() + b"\n\n"


async def read_body(receive) -> bytes:
    body = bytearray()
    while True:
        msg = await receive()
        if msg["type"] == "http.disconnect":
            break
        body.extend(msg.get("body", b""))
        if not msg.get("more_body", False):
            break
    return bytes(body)


async def respond(send, status: int, body: bytes = b"", content_type: str = "application/json",
                  extra: list[tuple[bytes, bytes]] | None = None) -> None:
    headers = [(b"content-type", content_type.encode()), (b"content-length", str(len(body)).encode())]
    await send({"type": "http.response.start", "status": status, "headers": headers + (extra or [])})
    await send({"type": "http.response.body", "body": body})


async def stream_until_disconnect(receive, send, next_chunk, *, heartbeat_s: float | None) -> None:
    """Send an event stream: each chunk `next_chunk()` gives, a heartbeat after `heartbeat_s` of quiet (None: no
    heartbeat, the stream goes silent), until the client disconnects."""
    await send({"type": "http.response.start", "status": 200,
                "headers": [(b"content-type", b"text/event-stream"), (b"cache-control", b"no-store")]})
    gone_evt = asyncio.Event()

    async def watch():
        while True:
            msg = await receive()
            if msg["type"] == "http.disconnect":
                gone_evt.set()
                return
    watcher = asyncio.ensure_future(watch())
    try:
        while not gone_evt.is_set():
            getter = asyncio.ensure_future(next_chunk())
            stop = asyncio.ensure_future(gone_evt.wait())
            done, _ = await asyncio.wait({getter, stop}, timeout=heartbeat_s, return_when=asyncio.FIRST_COMPLETED)
            stop.cancel()
            if getter in done:
                chunk = getter.result()
                if chunk is None:
                    break  # the server ends the stream
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
                continue
            getter.cancel()
            if gone_evt.is_set():
                break
            if heartbeat_s is not None:
                await send({"type": "http.response.body", "body": HEARTBEAT, "more_body": True})
        if not gone_evt.is_set():
            await send({"type": "http.response.body", "body": b"", "more_body": False})
    finally:
        watcher.cancel()


class StubCore:
    """POST /lookup and GET /revocations over a fake World, with a service token."""

    def __init__(self, world: World, token: str | None = None, *, heartbeat_s: float = 0.5,
                 lookup: FakeSessionLookup | None = None):
        self.world = world
        self.token = token or "synthetic-service-token-" + secrets.token_hex(12)
        self.lookup = lookup or FakeSessionLookup(world)  # its `unavailable` flag is the 503 toggle
        self.heartbeat_s = heartbeat_s
        self.requests: list[dict[str, Any]] = []  # path, the Authorization header's presence and match, the body
        self.served: list[tuple[str, int]] = []

    def _authorized(self, headers: dict[bytes, bytes]) -> tuple[bool, bool]:
        got = headers.get(b"authorization")
        want = ("Bearer " + self.token).encode()
        return got is not None, got is not None and hmac.compare_digest(got, want)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return
        headers = dict(scope["headers"])
        present, ok = self._authorized(headers)
        path, method = scope["path"], scope["method"]
        body = await read_body(receive) if method == "POST" else b""
        try:
            parsed = json.loads(body) if body else None
        except ValueError:
            parsed = body
        self.requests.append({"path": path, "method": method, "auth_present": present, "auth_ok": ok,
                              "body": parsed})
        if (method, path) not in (("POST", "/lookup"), ("GET", "/revocations")):
            self.served.append((path, 404))
            return await respond(send, 404, b'{"code":"not_found"}')
        if not ok:
            self.served.append((path, 401))
            return await respond(send, 401, b'{"code":"service_unauthorized"}')
        if path == "/lookup":
            return await self._lookup(parsed, send)
        return await self._revocations(receive, send)

    async def _lookup(self, req: Any, send) -> None:
        if not isinstance(req, dict) or not isinstance(req.get("credential"), str) or "purpose" not in req:
            self.served.append(("/lookup", 422))
            return await respond(send, 422, b'{"code":"invalid"}')
        answer = await self.lookup.resolve(req["credential"], req["purpose"], csrf_token=req.get("csrf_token"),
                                           origin=req.get("origin"), sec_fetch_site=req.get("sec_fetch_site"),
                                           credential_kind=req.get("credential_kind", "cookie"))
        status, wire = answer_wire(answer)
        self.served.append(("/lookup", status))
        await respond(send, status, json.dumps(wire).encode())

    async def _revocations(self, receive, send) -> None:
        self.served.append(("/revocations", 200))
        q: asyncio.Queue = asyncio.Queue()
        self.world.revocation_queues.append(q)
        first = [sse(item_wire(Subscribed())), HEARTBEAT]  # subscribed, then caught up

        async def next_chunk():
            if first:
                return first.pop(0)
            return sse(item_wire(await q.get()))
        try:
            await stream_until_disconnect(receive, send, next_chunk, heartbeat_s=self.heartbeat_s)
        finally:
            self.world.revocation_queues.remove(q)


class _QuietServer(uvicorn.Server):
    """A uvicorn server that leaves the process's signals alone, so one process can run several (the app test
    endpoint stops them all on its own SIGTERM handler)."""

    def capture_signals(self):
        return contextlib.nullcontext()


@contextlib.asynccontextmanager
async def serve(app, host: str = "127.0.0.1", port: int = 0, *, log_level: str = "warning",
                capture_signals: bool = True, proxy_headers: bool = True, ssl_certfile: str | None = None,
                ssl_keyfile: str | None = None):
    """Run `app` on `host`:`port` (default 127.0.0.1 and a free port) in this event loop; yields its base URL.
    `proxy_headers=False` turns uvicorn's own X-Forwarded-For handling off (the facade has its own rule). With
    `ssl_certfile` and `ssl_keyfile` it serves TLS and the URL is https."""
    config = uvicorn.Config(app, host=host, port=port, lifespan="off", log_level=log_level, access_log=False,
                            timeout_graceful_shutdown=1, loop="asyncio", http="h11", ws="none",
                            proxy_headers=proxy_headers, ssl_certfile=ssl_certfile, ssl_keyfile=ssl_keyfile)
    server = (uvicorn.Server if capture_signals else _QuietServer)(config)
    task = asyncio.ensure_future(server.serve())
    for _ in range(500):
        if server.started or task.done():
            break
        await asyncio.sleep(0.01)
    if not server.started:
        task.cancel()
        raise RuntimeError("the stub server did not start")
    bound_host, bound_port = server.servers[0].sockets[0].getsockname()[:2]
    try:
        yield f"{'https' if ssl_certfile else 'http'}://{bound_host}:{bound_port}"
    finally:
        server.should_exit = True
        try:
            await asyncio.wait_for(task, 5)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            task.cancel()


# ---- contracts/reader-core/v1 ----

KIND_STATUS = {"not_found": 404, "forbidden": 403, "conflict": 409, "unavailable": 503, "invalid": 422,
               "gone": 410, "throttled": 429}



def caller_from(ref: dict) -> Caller:
    """The port's Caller from the contract's caller reference. The core reads only `user_id` and `session_ref`;
    the other fields are placeholders, never consulted."""
    return Caller(session_ref=ref["session_ref"], user_id=ref["user_id"], display_name="", role="user",
                  break_glass=False, capabilities={}, expires_at=now() + timedelta(hours=1))


def page_wire(p: Page) -> dict[str, Any]:
    return {"items": p.items, "next_cursor": p.next_cursor, "as_of": iso(p.as_of)}


def poll_wire(p: LoginPoll) -> dict[str, Any]:
    body: dict[str, Any] = {"state": p.state}
    if p.poll_after_ms is not None:
        body["poll_after_ms"] = p.poll_after_ms
    return body  # no state carries a session (reader-core draft 13)


def approval_wire(a: LoginApproval) -> dict[str, Any]:
    body: dict[str, Any] = {"outcome": a.outcome}
    if a.outcome == "signed_in":
        body["credential"] = a.credential
        body["expires_at"] = iso(a.expires_at)
    if a.outcome == "approved":
        body["code"] = a.code
        body["requested_at"] = iso(a.requested_at)
    return body


def error_wire(e: CoreError) -> tuple[int, dict[str, Any]]:
    body: dict[str, Any] = {"code": e.code, "retryable": e.retryable}
    if e.kind == "throttled" and e.retry_after_s:
        body["retry_after_s"] = e.retry_after_s
    body.update(e.extra)
    return KIND_STATUS[e.kind], body


async def dispatch(core: FakeReaderCore, op: str, body: dict | None) -> tuple[int, Any]:
    """One well-formed call into the fake, as (status, JSON body or None)."""
    b = body or {}
    c = caller_from(b["caller"]) if "caller" in b else None
    try:
        if op == "getHealth":
            return 200, await core.health()
        if op == "startLogin":
            return 202, await core.start_login(b["email"], origin=b["origin"], sec_fetch_site=b["sec_fetch_site"],
                                               client_address=b["client_address"])
        if op == "pollLogin":
            return 200, poll_wire(await core.poll_login(b["request_id"], client_address=b["client_address"]))
        if op == "approveLogin":
            return 200, approval_wire(await core.approve_link(b["token"], origin=b["origin"],
                                                              sec_fetch_site=b["sec_fetch_site"],
                                                              client_address=b["client_address"]))
        if op == "confirmLogin":
            done = await core.confirm_login(b["request_id"], b["code"], client_address=b["client_address"])
            return 200, {"credential": done.credential, "expires_at": iso(done.expires_at)}
        if op == "logout":
            await core.logout(c)
            return 204, None
        if op in ("listDevices", "listConversations", "listContacts"):
            method = {"listDevices": core.list_devices, "listConversations": core.list_conversations,
                      "listContacts": core.list_contacts}[op]
            return 200, page_wire(await method(c, b.get("cursor"), b.get("limit", 50)))
        if op == "listIdentities":
            return 200, page_wire(await core.list_identities(c))
        if op == "listChannels":
            return 200, page_wire(await core.list_channels(c))
        if op == "getConversation":
            return 200, await core.get_conversation(c, b["conversation_id"])
        if op == "markConversationRead":
            await core.mark_read(c, b["conversation_id"], b["up_to"])
            return 204, None
        if op == "listMessages":
            return 200, page_wire(await core.list_messages(c, b["conversation_id"], b.get("cursor"),
                                                           b.get("limit", 50)))
        if op == "createSendAttempt":
            res = await core.create_send_attempt(c, b["request"])
            return (201 if res.created else 200), res.attempt
        if op == "getSendAttempt":
            return 200, await core.get_send_attempt(c, b["attempt_id"])
        if op == "getSendOptions":
            return 200, await core.get_send_options(c, b["identity_id"], b["target"], b.get("scope_id"))
        if op == "reportLocalSend":
            res = await core.report_local_send(c, b["report"])
            return (201 if res.created else 200), res.record
        if op in ("addContact", "addChannel"):
            method = core.add_contact if op == "addContact" else core.add_channel
            res = await method(c, b["idempotency_key"], b["request"])
            return (201 if res.created else 200), res.answer
        if op in ("removeContact", "leaveChannel"):
            if op == "removeContact":
                res = await core.remove_contact(c, b["contact_id"], b["identity_id"], b["idempotency_key"])
            else:
                res = await core.leave_channel(c, b["channel_id"], b["identity_id"], b["idempotency_key"])
            return (201 if res.created else 200), res.answer
        if op == "updateContact":
            return 200, await core.update_contact(c, b["contact_id"], b["request"])
        if op == "listChannelCatalogue":
            return 200, page_wire(await core.list_channel_catalogue(c))
        if op == "createChannelInvite":
            return 201, await core.create_channel_invite(c, b["channel_id"], b.get("request"))
        if op == "getDeviceWrite":
            return 200, await core.get_device_write(c, b["write_id"])
        if op == "getPushKey":
            return 200, await core.get_push_key(c)
        if op == "listPushSubscriptions":
            return 200, page_wire(await core.list_push_subscriptions(c))
        if op == "createPushSubscription":
            res = await core.create_push_subscription(c, b["request"])
            return (201 if res.created else 200), res.answer
        if op == "deletePushSubscription":
            await core.delete_push_subscription(c, b["subscription_id"])
            return 204, None
        if op == "testPushSubscription":
            return 202, await core.test_push_subscription(c, b["subscription_id"])
        if op == "getPushPreferences":
            return 200, await core.get_push_preferences(c)
        if op == "updatePushPreferences":
            return 200, await core.update_push_preferences(c, b["request"])
        if op == "createReport":
            res = await core.create_report(c, b["request"])
            return (201 if res.created else 200), res.answer
        if op == "listAssignmentOffers":
            return 200, page_wire(await core.list_assignment_offers(c))
        if op in ("acceptAssignmentOffer", "declineAssignmentOffer"):
            method = core.accept_assignment_offer if op == "acceptAssignmentOffer" else core.decline_assignment_offer
            return 200, await method(c, b["offer_id"], b["idempotency_key"])
        if op == "readEvents":
            batch: EventBatch = await core.read_events(c, b["cursor"], float(b["wait_s"]))
            return 200, {"events": batch.events, "cursor": batch.cursor}
        if op == "createLease":
            return 200, await core.create_lease(c)
        if op == "listLeaseKeys":
            return 200, await core.list_lease_keys(c)
        if op == "endpointCatalogue":
            return 200, {"catalogue": await core.endpoint_catalogue(b["form"])}
        if op == "endpointIdentity":
            return 200, {"identity": await core.endpoint_identity(b["nonce"], b["host"])}
        if op == "issueEndpointGrant":
            return 200, {"grant": await core.issue_endpoint_grant(c, b["audience_instance_id"])}
        if op == "acceptEndpointGrant":
            done = await core.accept_endpoint_grant(b["grant"], b["origin"])
            return 200, {"session": {"credential": done.credential, "expires_at": iso(done.expires_at)},
                         "expires": int(done.expires_at.timestamp())}
    except CoreError as e:
        return error_wire(e)
    raise KeyError(op)



class StubReaderCore:
    """Every reader-core operation over a fake World, with a service token."""

    def __init__(self, world: World, token: str | None = None, *, core: FakeReaderCore | None = None):
        self.world = world
        self.core = core or FakeReaderCore(world)  # its `unavailable` flag is the 503 toggle
        self.token = token or "synthetic-service-token-" + secrets.token_hex(12)
        self.routes = {(o["method"], o["path"]): op_id for op_id, o in OPERATIONS.items()}
        # Each operation's request body schema, checked by the package's own schema check (core_schema).
        self.validators = {op_id: o["request"] for op_id, o in OPERATIONS.items() if o["request"] is not None}
        self.served: list[tuple[str, int]] = []
        self.requests: list[dict[str, Any]] = []  # every routed request: operation, parsed body, token accepted
        self.coverage = None  # a FakeCoverageCore, to serve the native coverage credential operations
        self.native_push = None  # a FakeNativePushCore, to serve the native push token operations
        self.diagnostics = None  # a FakeDiagnosticsCore, to serve submitDiagnostics

    def _send_envelope_ok(self, body: Any, member: str = "request") -> bool:
        """createSendAttempt's body is `{caller, request}` and reportLocalSend's `{caller, report}`, each with a valid
        caller and an object member."""
        return (isinstance(body, dict) and set(body) == {"caller", member}
                and isinstance(body[member], dict) and valid("CallerRef", body["caller"]))

    def _authorized(self, headers: dict[bytes, bytes]) -> bool:
        got = headers.get(b"authorization")
        return got is not None and hmac.compare_digest(got, ("Bearer " + self.token).encode())

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return
        raw = await read_body(receive)
        if self.coverage is not None and scope["path"].startswith("/coverage-sources/"):
            return await self._coverage(scope, raw, send)
        if self.native_push is not None and scope["path"].startswith("/push-native/"):
            return await self._native_push(scope, raw, send)
        if self.diagnostics is not None and (scope["method"], scope["path"]) == ("POST", "/diagnostics/submit"):
            return await self._diagnostics(scope, raw, send)
        op = self.routes.get((scope["method"], scope["path"]))
        if op is None:
            return await respond(send, 404, json.dumps({"code": "not_found", "retryable": False}).encode())
        authorized = self._authorized(dict(scope["headers"]))
        try:
            parsed = json.loads(raw) if raw else None
        except ValueError:
            parsed = _NOT_JSON
        self.requests.append({"operation": op, "body": parsed, "auth_ok": authorized})
        if not authorized:
            self.served.append((op, 401))
            return await respond(send, 401, json.dumps(SERVICE_UNAUTHORIZED).encode())
        body = None
        if op in self.validators:
            try:
                body = json.loads(raw)
            except ValueError:
                body = _NOT_JSON
            if body is _NOT_JSON or not valid(self.validators[op], body):
                refusal = INVALID if (op == "createSendAttempt" and self._send_envelope_ok(body)) \
                    or (op == "reportLocalSend" and self._send_envelope_ok(body, "report")) else MALFORMED
                self.served.append((op, 422))
                return await respond(send, 422, json.dumps(refusal).encode())
        status, wire = await dispatch(self.core, op, body)
        self.served.append((op, status))
        if wire is None:
            await send({"type": "http.response.start", "status": status, "headers": []})
            return await send({"type": "http.response.body", "body": b""})
        await respond(send, status, json.dumps(wire).encode())


    async def _coverage(self, scope, raw: bytes, send) -> None:
        """The core's seven native coverage credential operations, over the fake (the facade's `HttpCoverageCore`)."""
        op = COVERAGE_ROUTES.get(scope["path"]) if scope["method"] == "POST" else None
        if op is None:
            return await respond(send, 404, json.dumps({"code": "not_found", "retryable": False}).encode())
        if not self._authorized(dict(scope["headers"])):
            return await respond(send, 401, json.dumps(SERVICE_UNAUTHORIZED).encode())
        try:
            b = json.loads(raw)
            c = caller_from(b["caller"])
        except (ValueError, KeyError, TypeError):
            return await respond(send, 422, json.dumps(MALFORMED).encode())
        fake = self.coverage
        try:
            if op == "list":
                res = await fake.list_sources(c)
            elif op == "create":
                res = await fake.create_source(c, b.get("key"), b.get("body"))
            elif op == "get":
                res = await fake.get_source(c, b["source_id"])
            elif op == "consent":
                res = await fake.record_consent(c, b["source_id"], b.get("body"))
            elif op == "withdraw":
                res = await fake.withdraw_consent(c, b["source_id"], b.get("body"))
            elif op == "rotate":
                res = await fake.rotate_credential(c, b["source_id"], b.get("key"))
            else:
                res = await fake.revoke_credential(c, b["source_id"], b["credential_id"])
        except CoreError as e:
            status = {"not_found": 404, "forbidden": 403, "invalid": 422, "conflict": 409, "throttled": 429}.get(
                e.kind, 503)
            return await respond(send, status, json.dumps({"code": e.code, "retryable": e.retryable}).encode())
        await respond(send, res.status, json.dumps(res.body).encode())


    async def _diagnostics(self, scope, raw: bytes, send) -> None:
        """The core's store of diagnostics, over the fake (the facade's `HttpDiagnosticsCore`)."""
        if not self._authorized(dict(scope["headers"])):
            return await respond(send, 401, json.dumps(SERVICE_UNAUTHORIZED).encode())
        try:
            b = json.loads(raw)
            c, body = caller_from(b["caller"]), b["body"]
        except (ValueError, KeyError, TypeError):
            return await respond(send, 422, json.dumps(MALFORMED).encode())
        try:
            status, out = 200, {"accepted": await self.diagnostics.submit(c, body)}
        except CoreError as e:
            status = {"forbidden": 403, "throttled": 429}.get(e.kind, 503)
            out = {"code": e.code, "retryable": e.retryable,
                   **({} if e.retry_after_s is None else {"retry_after_s": e.retry_after_s})}
        await respond(send, status, json.dumps(out).encode())

    async def _native_push(self, scope, raw: bytes, send) -> None:
        """The core's two native push token operations, over the fake (the facade's `HttpNativePushCore`)."""
        op = {"/push-native/put": "put", "/push-native/delete": "delete"}.get(scope["path"]) \
            if scope["method"] == "POST" else None
        if op is None:
            return await respond(send, 404, json.dumps({"code": "not_found", "retryable": False}).encode())
        if not self._authorized(dict(scope["headers"])):
            return await respond(send, 401, json.dumps(SERVICE_UNAUTHORIZED).encode())
        try:
            b = json.loads(raw)
            c = caller_from(b["caller"])
            body = b["body"]
        except (ValueError, KeyError, TypeError):
            return await respond(send, 422, json.dumps(MALFORMED).encode())
        fake = self.native_push
        try:
            res = await (fake.register(c, body) if op == "put" else fake.deregister(c, body))
        except CoreError as e:
            status = {"not_found": 404, "forbidden": 403, "invalid": 422, "conflict": 409, "throttled": 429}.get(
                e.kind, 503)
            return await respond(send, status, json.dumps({"code": e.code, "retryable": e.retryable}).encode())
        await respond(send, res.status, json.dumps(res.body).encode())


COVERAGE_ROUTES = {f"/coverage-sources/{n}": n for n in ("list", "create", "get", "consent", "withdraw", "rotate",
                                                           "revoke")}
_NOT_JSON = object()
