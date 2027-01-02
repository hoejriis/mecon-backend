"""The route walker (core/README.md, "Devices and access"): every route of the core app, called as each caller of the
two-fleet world, with no answer and no event holding a planted private value (a canary) of anyone else.

The walker reads the app's route table, not a list in the test, so a route is walked from its first commit. Each route
is classified first:

- a ``core_operation`` by its operation name (``OPERATIONS``), which says how its requests are built;
- any other route by its path (``UNSCOPED``): health, the revocation feed, the session lookup, sign-in and sign-out.

A route the walker cannot classify is a problem, and the walk fails: a new operation (Issues #13, #14, #16, #18) adds
its class and its request builder here before its route can pass. Every route classified must be called, every
``core_operation`` must answer 200 to every caller at least once (so a clean walk is never a walk of refusals), and a
list's ``next_cursor`` and an event batch's ``cursor`` are followed to the end.

What may appear in an answer: the caller's own canaries only (``isolation_world.World.forbidden``). A route with no
caller (health, the feed) may hold none. Cursors and other base64url values are decoded and searched too.
"""
from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass, field

from devices_helpers import tx
from identity_helpers import ORIGIN
from isolation_world import CALLERS, World, leaked
from mecon_core.coverage_sources import store as cstore
from mecon_core.identity import nativepush as nstore
from mecon_core.leases import api as lapi
from mecon_core.messaging import store as mstore
from mecon_core.tokens import store as tstore

# Each core_operation's class, by its operation name.
OPERATIONS = {"listDevices": "list", "readEvents": "events", "mintToken": "tokens", "listTokens": "tokens",
              "revokeToken": "tokens", "listCoverageSources": "coverage", "createCoverageSource": "coverage",
              "getCoverageSource": "coverage", "recordCoverageConsent": "coverage",
              "withdrawCoverageConsent": "coverage", "rotateCoverageCredential": "coverage",
              "revokeCoverageCredential": "coverage", "registerNativePush": "native_push",
              "deregisterNativePush": "native_push", "submitDiagnostics": "diagnostics", "issueEndpointGrant": "grant",
              "listConversations": "history", "getConversation": "history", "markConversationRead": "history",
              "listMessages": "history", "listIdentities": "directory",
              "listFleets": "fleet_reads", "listFleetAccounts": "fleet_reads", "getCapabilities": "fleet_reads",
              "getDevice": "fleet_reads", "listFleetDevices": "fleet_reads",
              "createSendAttempt": "sends", "getSendAttempt": "sends",
              "listDeviceAssignmentOffers": "fleet_reads",
              "listAssignmentOffers": "offers", "declineAssignmentOffer": "offers",
              "getJob": "job_reads", "listJobs": "job_reads", "getBrokerStatus": "job_reads",
              "listSources": "sources", "createSource": "sources", "runAction": "sources", "createLease": "leases",
              "listLeaseKeys": "leases",
              "getRetention": "retention", "previewChanges": "retention", "applyChanges": "retention"}
# The scoped operations a core without its optional feature answers 404 to every caller, which the walk expects of them
# (the walk's core has no [endpoints]): they are walked for leaks and for the refusal, not for a success.
# getJob is one of them because no caller of the walk has made a job: its answers are read in test_token_reads.py.
NOT_CONFIGURED = frozenset({"issueEndpointGrant", "getJob"})
# The operations only some callers can succeed at (an agent token is an Instance Admin's to mint and revoke): the walk
# needs a success from one caller, not from each. Every other scoped operation must answer every caller 200.
ANY_SUCCESS = frozenset({"mintToken", "revokeToken", "createCoverageSource", "recordCoverageConsent",
                         "withdrawCoverageConsent", "rotateCoverageCredential", "revokeCoverageCredential",
                         "listFleetAccounts", "getDevice", "listFleetDevices", "getBrokerStatus", "listDeviceAssignmentOffers",
                         "declineAssignmentOffer",  # the account an open offer was made to
                         "getConversation", "markConversationRead", "listMessages",
                         "createSendAttempt", "getSendAttempt",
                         "listSources", "createSource", "runAction",  # the sources: the Instance Admin's alone
                         "getRetention", "previewChanges", "applyChanges"})  # and so the retention
# Each route that is not a core_operation, by its path.
UNSCOPED = {"/healthz": "health", "/readyz": "health", "/version": "health", "/reader/health": "health", "/revocations": "feed", "/lookup": "lookup",
            "/reader/login/start": "sign_in", "/reader/login/poll": "sign_in", "/reader/login/approve": "sign_in",
            "/reader/login/confirm": "sign_in", "/reader/logout": "logout",
            "/reader/endpoint-discovery/catalogue": "discovery", "/reader/endpoint-discovery/identity": "discovery",
            "/reader/endpoint-discovery/exchange": "discovery"}
# The order of a caller's walk: sign-out last, so every other route sees a live session.
ORDER = ("health", "feed", "discovery", "lookup", "sign_in", "list", "events", "history", "directory", "sends", "tokens", "coverage", "native_push", "diagnostics", "grant", "fleet_reads",
         "offers", "job_reads", "sources", "retention", "leases", "logout")
CALLER_CLASSES = frozenset({"lookup", "sign_in", "list", "events", "history", "directory", "sends", "tokens", "coverage", "native_push", "diagnostics", "grant", "fleet_reads",
                           "offers", "job_reads", "sources", "retention", "leases", "logout"})
SCOPED_CLASSES = frozenset(OPERATIONS.values())
FOLLOW_MAX = 50


@dataclass(frozen=True)
class Walked:
    path: str
    method: str
    cls: str
    operation: str | None


@dataclass
class Call:
    path: str
    method: str
    who: str | None
    body: object
    status: int
    text: str


@dataclass
class Report:
    routes: list[Walked] = field(default_factory=list)
    calls: list[Call] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)
    leaks: list[str] = field(default_factory=list)


def classify(app) -> tuple[list[Walked], list[str]]:
    """Every route of ``app`` with its class, in walking order, and a problem for each route it cannot classify."""
    out, problems = [], []
    for r in app.routes:
        path = getattr(r, "path", repr(r))
        endpoint = getattr(r, "endpoint", None)
        op = getattr(endpoint, "core_operation", None)
        if op is not None:
            cls = OPERATIONS.get(op[0])
            if cls is None:
                problems.append(f"{path}: operation {op[0]} is not classified by the walker (add it to OPERATIONS)")
                continue
        else:
            cls = UNSCOPED.get(path)
            if cls is None:
                problems.append(f"{path}: a route the walker cannot classify (a core_operation, or add it to UNSCOPED)")
                continue
        for method in sorted(set(getattr(r, "methods", None) or ()) - {"HEAD"}):
            out.append(Walked(path, method, cls, op[0] if op else None))
    out.sort(key=lambda w: ORDER.index(w.cls))
    return out, problems


class Walker:
    def __init__(self, world: World) -> None:
        self.w = world
        self.rig = world.rig
        self.state: dict[tuple[str, str], dict] = {}

    # ---- the requests of each class ----

    def _client_address(self, who: str) -> str:
        return f"192.0.2.{10 + CALLERS.index(who)}"

    def _mailed_token(self, who: str) -> str:
        self.rig.identity.mail.join()
        for mail in reversed(self.rig.mailer.sent):
            if mail.to == self.w.address[who]:
                return mail.body.split("token=", 1)[1].split()[0]
        return "synthetic-token-never-mailed-" + "x" * 16

    def bodies(self, route: Walked, who: str) -> list[dict]:
        w, ref = self.w, self.w.ref.get(who)
        if route.cls == "lookup":
            cred = w.credential(who)
            return [{"credential": cred, "purpose": p, "origin": ORIGIN, "sec_fetch_site": "same-origin"}
                    for p in ("read", "session", "stream")]
        if route.cls == "sign_in":
            addr = self._client_address(who)
            if route.path.endswith("/start"):
                return [{"email": w.address[who], "origin": ORIGIN, "sec_fetch_site": "same-origin",
                         "client_address": addr}]
            rid = self.state.get((who, "/reader/login/start"), {}).get("request_id", "synthetic_request_id_0001")
            if route.path.endswith("/poll"):
                return [{"request_id": rid, "client_address": addr}]
            if route.path.endswith("/approve"):
                return [{"token": self._mailed_token(who), "origin": ORIGIN, "sec_fetch_site": "same-origin",
                         "client_address": addr}]
            code = self.state.get((who, "/reader/login/approve"), {}).get("code", "K7M3QX9P")
            return [{"request_id": rid, "code": code, "client_address": addr}]
        if route.cls == "list":
            return [{"caller": ref, "limit": 200}, {"caller": ref, "limit": 1}]
        if route.cls == "events":
            with self.rig.core.read() as c:
                oldest = c.execute("SELECT coalesce(min(seq), 1) FROM messaging_events").fetchone()[0]
            return [{"caller": ref, "cursor": None, "wait_s": 0},
                    {"caller": ref, "cursor": mstore.cursor_of(oldest - 1), "wait_s": 0}]
        if route.cls == "history":
            # The caller's own list, then every planted conversation by id, the caller's or not: an answer for what is
            # not theirs must be the refusal and hold nothing of it. Its message id is the planted one.
            if route.operation == "listConversations":
                return [{"caller": ref, "limit": 200}, {"caller": ref, "limit": 1}]
            ids = [(h["conversation_id"], h["message_id"]) for h in w.history]
            if route.operation == "markConversationRead":
                return [{"caller": ref, "conversation_id": c, "up_to": m} for c, m in ids]
            return [{"caller": ref, "conversation_id": c} for c, _ in ids]
        if route.cls == "directory":
            return [{"caller": ref}]
        if route.cls == "sends":
            # A send as every planted identity to its own target, the caller's or not, and every planted attempt by
            # id: an answer for what is not theirs must be the refusal and hold nothing of it.
            if route.operation == "getSendAttempt":
                return [{"caller": ref, "attempt_id": a["attempt_id"]} for a in w.attempts]
            return [{"caller": ref, "request": {"client_draft_id": "walk", "client_attempt_id": f"walk-{a['key']}",
                                                "identity_id": a["identity_id"], "content": {"kind": "text", "text": "w"},
                                                "target": {"kind": "contact", "id": a["target_id"]}}}
                    for a in w.attempts]
        if route.cls == "tokens":
            # An agent token, then a bridge token for each device the caller holds now (its own device id is its
            # canary). The revoke tries the caller's last mint and every token the world minted for someone else:
            # a list or a revoke answer that held another person's device id would be a leak.
            if route.operation == "mintToken":
                agent = {"class": "agent", "label": "walk", "binding": {"areas": ["devices", "events"],
                                                                        "access": "read"}, "expires_in_s": 3600}
                bridges = [{"class": "bridge", "label": "walk", "binding": {"device_id": self.w.dev[k]}}
                           for k in sorted(self.w.dev) if self.w.holder(k) == who]
                return [{"caller": ref, "token": t} for t in (agent, *bridges)]
            if route.operation == "revokeToken":
                minted = self.state.get((who, "/tokens/mint"), {}).get("token", {}).get("id", "tok-1")
                others = [t for owner, ids in self.w.tokens.items() if owner != who for t in ids]
                return [{"caller": ref, "token_id": t} for t in (minted, *others)]
            return [{"caller": ref}]
        if route.cls == "coverage":
            # Each caller's own source (made by ``prepare``), then every other caller's source and credential: the
            # answers for those must be the same not_found, and hold none of the other caller's ids or values.
            mine = self.w.coverage[who]
            others = [m for owner, m in self.w.coverage.items() if owner != who]
            op = route.operation
            if op == "listCoverageSources":
                return [{"caller": ref}]
            if op == "createCoverageSource":
                return [{"caller": ref, "key": f"walk-{who}", "body": {"label": "walk"}}]
            if op == "rotateCoverageCredential":
                return [{"caller": ref, "source_id": m["source_id"], "key": f"walk-rot-{who}-{i}"}
                        for i, m in enumerate([mine, *others])]
            if op == "revokeCoverageCredential":
                return [{"caller": ref, "source_id": m["source_id"], "credential_id": m["credential"]["id"]}
                        for m in (mine, *others)]
            body = {"recordCoverageConsent": {"notice_version": "walk", "scope": "deployment_storage"},
                    "withdrawCoverageConsent": {"with_deletion": False}}.get(op)
            return [{"caller": ref, "source_id": m["source_id"], **({} if body is None else {"body": body})}
                    for m in (mine, *others)]
        if route.cls == "native_push":
            # Each caller's own token (made by ``prepare``), then every other caller's token: a registration of a token
            # another account holds is the same 409 and a deregistration of it the same 200, each holding none of it,
            # and the other caller's registration stays. The caller's own token is registered, never deregistered, here
            # (the walk of the next caller registers it as another account's).
            mine = self.w.native[who]
            others = [t for owner, t in self.w.native.items() if owner != who]
            tokens = [mine, *others] if route.operation == "registerNativePush" else others
            return [{"caller": ref, "body": {"platform": "apns", "token": t, "app_id": "com.example.walk",
                                             "environment": "sandbox"}} for t in tokens]
        if route.cls == "diagnostics":
            # One record that holds a canary of every other caller's in the one place the schema lets free text in: the
            # answer is a count, and must not show it.
            return [{"caller": ref, "body": {"records": [{
                "at": "2030-01-01T00:00:00Z", "kind": "phase", "path": "/walk", "status": None, "duration_ms": 0,
                "error_class": None, "request_id": None, "app_version": t[:32], "app_build": "1"}]}}
                for t in self.w.native.values()]
        if route.cls == "grant":
            return [{"caller": ref, "audience_instance_id": "walk-instance"}]
        if route.cls == "fleet_reads":
            # The fleet reads: the caller's own list, then each fleet's accounts and each device (every one of them,
            # the caller's or not): an answer for what is not theirs must be the refusal and hold nothing of it.
            if route.operation in ("listFleetAccounts", "listFleetDevices"):
                return [{"caller": ref, "fleet_id": f} for f in (self.w.north, self.w.south)]
            if route.operation == "getCapabilities":
                return [{"caller": ref}, *({"caller": ref, "device_id": d} for d in self.w.dev.values())]
            if route.operation in ("getDevice", "listDeviceAssignmentOffers"):
                return [{"caller": ref, "device_id": d} for d in self.w.dev.values()]
            return [{"caller": ref}]
        if route.cls == "offers":
            # The offers made to the caller, and an answer to each offer there is (the caller's or not).
            if route.operation == "declineAssignmentOffer":
                return [{"caller": ref, "offer_id": f"aoff-{n}", "idempotency_key": f"walk-{who}-{n}"} for n in (1, 2)]
            return [{"caller": ref}]
        if route.cls == "job_reads":
            if route.operation == "getJob":
                return [{"caller": ref, "job_id": j} for j in ("job-1", "job-1000000001")]
            return [{"caller": ref}]
        if route.cls == "sources":
            # The admin-api public observation sources: the Instance Admin's alone, every other caller is forbidden.
            if route.operation == "createSource":
                return [{"caller": ref, "key": f"walk-src-{who}", "body": {"name": f"walk source {who}"}}]
            if route.operation == "runAction":  # pause the caller's own source (made by createSource), if any
                made = self.state.get((who, "/observations/sources/create"), {}).get("id", "src_0000000000000000")
                return [{"caller": ref, "key": f"walk-act-{who}", "body": {"action": "source.pause", "target_id": made}}]
            return [{"caller": ref}]
        if route.cls == "retention":
            # The Deployment's retention: the Instance Admin's alone. The apply names the caller's own preview, if any.
            if route.operation == "previewChanges":
                return [{"caller": ref, "subject_id": self.rig.core.instance["instance_id"],
                         "body": {"changes": [{"key": "retention.observations_days", "value": 400}]}}]
            if route.operation == "applyChanges":
                made = self.state.get((who, "/operations/settings/preview"), {}).get("preview_id", "prv-999999")
                return [{"caller": ref, "preview_id": made, "key": f"walk-ret-{who}", "body": None}]
            return [{"caller": ref}]
        if route.cls in ("leases", "logout"):
            return [{"caller": ref}]
        raise AssertionError(f"no requests for class {route.cls}")

    # ---- sending ----

    def _get(self, route: Walked) -> Call:
        if route.cls == "feed":
            chunks = b""
            with self.rig.client.stream("GET", route.path, headers=self.rig.auth()) as r:
                status = r.status_code
                for chunk in r.iter_bytes():
                    chunks += chunk
                    if b"subscribed" in chunks or len(chunks) > 4096:
                        break
            return Call(route.path, route.method, None, None, status, chunks.decode("utf-8", "replace"))
        r = self.rig.client.get(route.path, headers=self.rig.auth())
        return Call(route.path, route.method, None, None, r.status_code, r.text)

    def _post(self, route: Walked, who: str, body: dict) -> list[Call]:
        out = []
        for _ in range(FOLLOW_MAX):
            r = self.rig.post(route.path, body)
            out.append(Call(route.path, route.method, who, body, r.status_code, r.text))
            try:
                answer = r.json()
            except ValueError:
                answer = None
            if isinstance(answer, dict):
                self.state[(who, route.path)] = answer
            # Follow a list's pages and an event batch's cursor to the end.
            if r.status_code != 200 or not isinstance(answer, dict):
                break
            if route.cls == "list" and answer.get("next_cursor"):
                body = {**body, "cursor": answer["next_cursor"]}
            elif route.cls == "history" and answer.get("next_cursor"):
                body = {**body, "cursor": answer["next_cursor"]}
            elif route.cls == "events" and answer.get("events"):
                body = {**body, "cursor": answer["cursor"]}
            else:
                break
        return out

    def walk(self, app) -> Report:
        rep = Report()
        rep.routes, rep.problems = classify(app)
        forbidden = {who: self.w.forbidden(who) for who in (None, *CALLERS)}
        for route in rep.routes:
            if route.cls not in CALLER_CLASSES:
                rep.calls.append(self._get(route) if route.method == "GET" else
                                 self._post(route, None, {})[0])
        for who in CALLERS:
            for route in rep.routes:
                if route.cls in CALLER_CLASSES:
                    for body in self.bodies(route, who):
                        rep.calls.extend(self._post(route, who, body))
        cls_of = {(r.path, r.method): r.cls for r in rep.routes}
        op_of = {(r.path, r.method): r.operation for r in rep.routes}
        for call in rep.calls:
            # An id the caller itself named in the request (a device or a fleet) is not a leak to be told it back.
            named = {v for k, v in (call.body or {}).items() if k in ("device_id", "fleet_id", "conversation_id")}
            # Each fleet read shows a Fleet Owner its own kind of their fleets' values by contract (account ids and
            # names, or device ids; listFleets none); on any other route, or another read, they are still a leak.
            key = (call.path, call.method)
            shown = self.w.owner_view(call.who, op_of[key]) if cls_of.get(key) == "fleet_reads" else \
                self.w.offered_view(call.who) if cls_of.get(key) == "offers" else set()
            found = leaked(call.text, forbidden[call.who] - named - shown)
            if found:
                rep.leaks.append(f"{call.method} {call.path} as {call.who}: {len(found)} canar"
                                 f"{'y' if len(found) == 1 else 'ies'} of others ({call.status})")
        for route in rep.routes:
            mine = [c for c in rep.calls if (c.path, c.method) == (route.path, route.method)]
            if not mine:
                rep.problems.append(f"{route.method} {route.path}: never called")
            if route.cls in SCOPED_CLASSES and route.operation in ANY_SUCCESS:
                if not any(c.status in (200, 201, 204) for c in mine):
                    rep.problems.append(f"{route.method} {route.path}: never answered a success to anyone")
            elif route.cls in SCOPED_CLASSES and route.operation in NOT_CONFIGURED:
                for who in CALLERS:
                    if not any(c.who == who and c.status == 404 for c in mine):
                        rep.problems.append(f"{route.method} {route.path}: never answered 404 to {who}")
            elif route.cls in SCOPED_CLASSES:
                for who in CALLERS:
                    if not any(c.who == who and c.status == 200 for c in mine):
                        rep.problems.append(f"{route.method} {route.path}: never answered 200 to {who}")
        return rep


def lapi_key(w: World) -> str:
    """A made-up lease signing key file: the walk's core issues offline leases."""
    path = os.path.join(w.rig.core.cfg.data_dir, "..", "lease-key")
    lapi.generate_key_file(path)
    return path


def prepare(w: World) -> None:
    """The world as the walk sees it: a device status of every device (spares included), and a bridge token minted by
    each device's holder for it (``w.tokens``); then alice's dev_r moved to dora (which revokes alice's token for it:
    her list keeps it with no device id), its status again and dora's token for it, so the log holds rows of every
    device and an older holder, and the token table holds device tokens of several people."""
    w.tokens = {}
    w.rig.identity.assignment_offers = True
    w.rig.identity.coverage_sources = True  # the capability is on; each caller has a source with its credential
    w.rig.identity.leases = tx(w.c, lapi.load, lapi_key(w), int(w.rig.clock()))
    w.coverage = {}
    w.native = {}  # each caller's registered push token (a canary)
    for who in CALLERS:
        _, made = tx(w.c, cstore.create, w.id[who], f"prep-{who}", {"label": "world"}, int(w.rig.clock()))
        w.coverage[who] = made
        w.native[who] = hashlib.sha256(f"walk-push-{who}".encode()).hexdigest()
        tx(w.c, nstore.register, w.id[who], w.ref[who]["session_ref"], {
            "platform": "apns", "token": w.native[who], "app_id": "com.example.walk", "environment": "sandbox"},
           int(w.rig.clock()))

    def bridge(key: str) -> None:
        who = w.holder(key)
        row, _ = tx(w.c, tstore.mint, w.id[who], {"class": "bridge", "label": "world", "binding": {
            "device_id": w.dev[key]}}, int(w.rig.clock()))
        w.tokens.setdefault(who, []).append(row.id)
    for key in w.dev:
        w.identity_of(key)
        w.history_of(key)  # before dev_r moves: its history and identity stay alice's, who then holds it no more
        w.attempt_of(key)  # and so does its send attempt
        w.status(key)
        if w.holder(key) is not None:
            bridge(key)
    w.reassign("r", "dora")
    w.status("r")
    bridge("r")


def describe(report: Report) -> str:
    return json.dumps({"problems": report.problems, "leaks": report.leaks}, indent=1)
