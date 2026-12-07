#!/usr/bin/env python3
"""Mutation check for the facade's own rules.

Each mutant breaks one rule in the source; the tests must then fail. A control run of the unmutated
tree comes first and must pass, so a failure is never a broken invocation. Every pattern must occur
exactly once. A mutant counts as killed only when a named test fails (a crash or a collection error is
not a kill). The file is compared with its backup to prove the edit changed it, restored afterwards
whatever happens, and compared again; a final control run proves the tree is back.
Run from reader-backend/:   python3 scripts/mutation.py [mutant ids...]
"""
import filecmp
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "mecon_reader_backend"

MUTANTS = [
    # ---- CSRF and Origin reach the lookup on every write ----
    ("c1", "the CSRF token is dropped when calling the lookup", "app.py",
     [('csrf_token=request.headers.get("x-csrf-token") if purpose == "write" else None,', "csrf_token=None,")]),
    ("c2", "the Origin is dropped when calling the lookup", "app.py",
     [('                                        origin=request.headers.get("origin"),\n',
       '                                        origin=None,\n')]),
    ("c3", "the Origin check is bypassed (the Reader's own origin is passed instead)", "app.py",
     [('                                        origin=request.headers.get("origin"),\n',
       '                                        origin=cfg.reader_origins[0],\n')]),
    ("c4", "a write is resolved with purpose=read", "app.py",
     [('answer = await sessions.resolve(credential, purpose,',
       'answer = await sessions.resolve(credential, "read" if purpose == "write" else purpose,')]),
    ("c5", "a write is served from the read cache", "sessions.py",
     [('        if purpose in ("read", "session"):\n            hit = self._cache.get(credential)',
       '        if purpose in ("read", "session", "write"):\n            hit = self._cache.get(credential)')]),
    ("c6", "the pre-session login Origin check removed", "app.py",
     [('        if cfg.login_origin_precheck and not login_origin_allowed(', '        if False and not login_origin_allowed(')]),
    ("c7", "CSRF check removed (fake lookup)", "fakes/lookup.py",
     [("if csrf_token is None or not hmac.compare_digest(csrf_token.encode(), expected.encode()):", "if False:")]),
    ("c8", "CSRF accepted when absent (fake lookup)", "fakes/lookup.py",
     [("if csrf_token is None or not hmac", "if csrf_token is not None and not hmac")]),
    ("c9", "Origin check removed (fake lookup)", "fakes/lookup.py",
     [('if not (listed or sec_fetch_site == "same-origin"):', "if False:")]),
    # ---- fail closed on the session lookup ----
    ("s1", "core_unavailable served from a cached caller past the cache bound", "sessions.py",
     [("if hit.until > now and not self._expired(hit.caller):", "if not self._expired(hit.caller):")]),
    ("s2", "a lookup error answered as no session (401, cookie cleared) instead of 503", "sessions.py",
     [('            return Denied("core_unavailable")\n        if isinstance(answer, Denied):',
       '            return Denied("unknown")\n        if isinstance(answer, Denied):')]),
    ("s3", "core_unavailable refused as 401 instead of 503", "app.py",
     [('return Refusal(503, "unavailable", "session lookup unavailable", retryable=True)',
       'return Refusal(401, "unauthenticated", "no valid session", clear_cookie=True)')]),
    ("s4", "an expired session served", "sessions.py",
     [('        if self._expired(answer):\n            return Denied("expired")\n', "")]),
    ("s5", "a cached caller served past its expiry", "sessions.py",
     [("if hit.until > now and not self._expired(hit.caller):", "if hit.until > now:")]),
    ("s6", "a malformed lookup answer served", "sessions.py",
     [("        if not caller_is_well_formed(answer):\n", "        if False:\n")]),
    ("s6b", "an in-process caller with an unknown capability is served", "sessions.py",
     [("                and set(c.capabilities) <= set(CAPABILITY_NAMES) | set(OPTIONAL_CAPABILITY_NAMES)\n", "")]),
    ("s6c", "an in-process caller with a session role outside the enum is served", "sessions.py",
     [("and all(c.capabilities[n] in CAPABILITY_STATES for n in OPTIONAL_CAPABILITY_NAMES if n in c.capabilities)", "and True")]),
    ("s7", "a revocation from the feed leaves the cached caller", "sessions.py",
     [("        self.forget_session(rev.session_ref)\n        for ev", "        for ev")]),
    ("s8", "logout leaves the cached caller", "app.py",
     [("        sessions.revoke_local(c.session_ref)\n", "")]),
    ("s9", "a 401 does not clear the cookie", "app.py",
     [('return Refusal(401, "unauthenticated", "no valid session", clear_cookie=True)',
       'return Refusal(401, "unauthenticated", "no valid session", clear_cookie=False)')]),
    ("s10", "a session lookup outage clears the cookie", "app.py",
     [('return Refusal(503, "unavailable", "session lookup unavailable", retryable=True)',
       'return Refusal(503, "unavailable", "session lookup unavailable", retryable=True, clear_cookie=True)')]),
    ("s11", "a session lookup outage is not retryable", "app.py",
     [('return Refusal(503, "unavailable", "session lookup unavailable", retryable=True)',
       'return Refusal(503, "unavailable", "session lookup unavailable", retryable=False)')]),
    # ---- idempotency, validation, errors, headers ----
    ("i1", "an Idempotency-Key that differs from client_attempt_id accepted", "app.py",
     [('if key != body["client_attempt_id"]:', "if False:")]),
    ("i2", "a missing Idempotency-Key accepted", "app.py",
     [("        if key is None:\n            raise v.Invalid(\"header.Idempotency-Key\")",
       "        if key is None:\n            key = body[\"client_attempt_id\"]")]),
    ("v1", "a send body is not validated", "app.py",
     [("body = v.send_request(await json_body(request))", "body = await json_body(request)")]),
    ("v2", "a lease request with a body accepted", "app.py",
     [("if await request.body():", "if False:")]),
    ("v3", "the login body is not validated", "app.py",
     [('body = v.login_request(await json_body(request))', 'body = await json_body(request)')]),
    ("e1", "error body missing retryable", "app.py",
     [(', "request_id": request_id, "retryable": r.retryable}', ', "request_id": request_id}')]),
    ("e2", "a core status the operation does not declare is passed on", "app.py",
     [("if status not in DECLARED[op]:", "if False:")]),
    ("t1", "a core 429 loses its Retry-After header", "app.py",
     [('headers = {"Retry-After": str(e.retry_after_s)} if e.kind == "throttled" and e.retry_after_s else None', "headers = None")]),
    ("t2", "listConversations does not declare 429", "app.py",
     [('"listConversations": frozenset({200, 401, 422, 429, 503})', '"listConversations": frozenset({200, 401, 422, 503})')]),
    ("t3", "listMessages does not declare 429", "app.py",
     [('"listMessages": frozenset({200, 401, 404, 422, 429, 503})', '"listMessages": frozenset({200, 401, 404, 422, 503})')]),
    ("t4", "a 429 with the wait only in Retry-After is not read from the header", "http_core.py",
     [('"retry_after_s" not in body \\\n', 'False \\\n')]),
    ("t5", "the Retry-After header overrides the body's retry_after_s", "http_core.py",
     [('"retry_after_s" not in body \\\n', 'True \\\n')]),
    ("h1", "Cache-Control: no-store dropped", "app.py",
     [('    return {"Cache-Control": "no-store"}', "    return {}")]),
    ("h2", "the session cookie is not HttpOnly", "app.py",
     [('secure=secure, httponly=True, samesite="strict")', 'secure=secure, httponly=False, samesite="strict")')]),
    # ---- the event stream ----
    ("e3", "the stream ignores Last-Event-ID", "app.py",
     [('cursor = header if header is not None else request.query_params.get("cursor")',
       'cursor = request.query_params.get("cursor")')]),
    ("e4", "the cursor parameter wins over Last-Event-ID", "app.py",
     [('cursor = header if header is not None else request.query_params.get("cursor")',
       'cursor = request.query_params.get("cursor") or header')]),
    ("e5", "an open stream is not told of its revocation", "sessions.py",
     [("        for ev in self._streams.get(rev.session_ref, ()):\n            ev.set()",
       "        for ev in self._streams.get(rev.session_ref, ()):\n            pass")]),
    ("e6", "the stream does not close on revocation", "sse.py",
     [("            if revoked.is_set():\n                yield revoked_frame_for(cursor)\n                return",
       "            if revoked.is_set():\n                await asyncio.sleep(0.05)")]),
    ("e7", "the stream stays open when the revocation feed is down", "sse.py",
     [("            if sessions.feed_down_for() > feed_down_close_s:\n                return",
       "            if False:\n                return")]),
    ("e8", "a revoked stream is told authorization_changed instead of session_revoked", "sse.py",
     [('env = {"event_id": cursor, "kind": "session_revoked",', 'env = {"event_id": cursor, "kind": "authorization_changed",')]),
    ("e9", "the revocation envelope carries the cursor as its SSE id", "sse.py",
     [("    return frame(env, with_id=False)", "    return frame(env)")]),
    ("q1", "a list cursor the core did not issue is read from the start (fake core)", "fakes/core.py",
     [('            raise CoreError("invalid", "invalid", "cursor was not issued for this list")', "            digits = \"0\"")]),
    # ---- the cache never holds an answer a revocation could have overtaken ----
    ("r1", "an answer is cached although a revocation arrived while the lookup ran", "sessions.py",
     [('if purpose in ("read", "session") and epoch == self._revocation_epoch and self.feed_up:',
       'if purpose in ("read", "session") and self.feed_up:')]),
    ("r2", "answers are cached while the revocation feed is down", "sessions.py",
     [('if purpose in ("read", "session") and epoch == self._revocation_epoch and self.feed_up:',
       'if purpose in ("read", "session") and epoch == self._revocation_epoch:')]),
    # ---- the revocation feed is up only on Subscribed; the cache is bounded ----
    ("g1", "the feed starts as up (caching before the subscription is confirmed)", "sessions.py",
     [("        self.feed_up = False\n        self.feed_down_since: float | None = None",
       "        self.feed_up = True\n        self.feed_down_since: float | None = None")]),
    ("g2", "a Revocation is taken as the up signal (Subscribed ignored)", "sessions.py",
     [("                    if isinstance(item, Subscribed):\n                        self._subscribed()",
       "                    if isinstance(item, Subscribed):\n                        pass"),
      ("                    elif isinstance(item, Revocation):\n                        self._revoked(item)",
       "                    elif isinstance(item, Revocation):\n                        self._subscribed()\n                        self._revoked(item)")]),
    ("g3", "the feed stays up after it ends", "sessions.py",
     [("            self.feed_up = False\n            if self.feed_down_since is None:",
       "            if self.feed_down_since is None:")]),
    ("g4", "the cache cap is ignored", "sessions.py",
     [("while len(self._cache) >= self.cache_max:", "while False:")]),
    # ---- the login Origin reaches the core ----
    ("l1", "the facade passes no Origin to the core's login start", "app.py",
     [('core.start_login(body["email"], origin=request.headers.get("origin"),',
       'core.start_login(body["email"], origin=None,')]),
    ("l2", "the facade passes the Reader's own origin to the core's login start", "app.py",
     [('core.start_login(body["email"], origin=request.headers.get("origin"),',
       'core.start_login(body["email"], origin=cfg.reader_origins[0],')]),
    ("l3", "the facade passes no Sec-Fetch-Site to the core's login start", "app.py",
     [('                                              sec_fetch_site=request.headers.get("sec-fetch-site"),\n',
       '                                              sec_fetch_site=None,\n')]),
    ("l4", "the fake core's login Origin check removed", "fakes/core.py",
     [('        if not self._login_origin_allowed(origin, sec_fetch_site):', '        if False:')]),
    ("o1", "login Origin rule: the OR made an AND (facade pre-check)", "app.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', '(origin is not None and origin.rstrip("/") in allow) and sec_fetch_site == "same-origin"')]),
    ("o2", "login Origin rule: trailing slash not stripped (facade pre-check)", "app.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', '(origin is not None and origin in allow) or sec_fetch_site == "same-origin"')]),
    ("o3", "login Origin rule: Sec-Fetch-Site branch removed (facade pre-check)", "app.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', '(origin is not None and origin.rstrip("/") in allow)')]),
    ("o4", "login Origin rule: allow-list branch removed (facade pre-check)", "app.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', 'sec_fetch_site == "same-origin"')]),
    ("p1", "login Origin rule: the OR made an AND (fake core)", "fakes/core.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', '(origin is not None and origin.rstrip("/") in allow) and sec_fetch_site == "same-origin"')]),
    ("p2", "login Origin rule: trailing slash not stripped (fake core)", "fakes/core.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', '(origin is not None and origin in allow) or sec_fetch_site == "same-origin"')]),
    ("p3", "login Origin rule: Sec-Fetch-Site branch removed (fake core)", "fakes/core.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', '(origin is not None and origin.rstrip("/") in allow)')]),
    ("p4", "login Origin rule: allow-list branch removed (fake core)", "fakes/core.py",
     [('(origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"', 'sec_fetch_site == "same-origin"')]),
    ("k1", "a re-inserted cache key keeps its old position", "sessions.py",
     [('        self._cache.pop(credential, None)\n        while self._cache:', '        while self._cache:')]),
    # ---- observations: the facade's rules and the scope filters (observations.py, fakes/observations.py, sqlite_receptions.py) ----
    ("b1", "observations: the scope filter removed (the fake store reads every observer)", "fakes/observations.py",
     [("        by_id = {s.observer_id: s for s in scope}\n        return {n:",
       "        by_id = {self.world.id_of(\"observers\", n): ScopedObserver(self.world.id_of(\"observers\", n), \"own_fleet\", 50.0)\n                 for n in self.world.observers}\n        return {n:")]),
    ("b2", "observations: a session without the grant is served (403 not given)", "observations.py",
     [('    if state == "forbidden":\n        raise Refusal(403,', '    if False:\n        raise Refusal(403,')]),
    ("b3", "observations: unavailable observations are served", "observations.py",
     [('    if state != "available":\n        raise Refusal(503,', '    if False:\n        raise Refusal(503,')]),
    ("b4", "observations: access_revoked is not sent on revocation", "observations.py",
     [('def access_revoked_frame(_cursor: str) -> bytes:\n    return control_frame("access_revoked")',
       'def access_revoked_frame(_cursor: str) -> bytes:\n    return b""')]),
    ("b5", "observations: Last-Event-ID is not preferred over ?cursor=", "observations.py",
     [('cursor = header if header is not None else cursor_param(request.query_params.get("cursor"))',
       'cursor = cursor_param(request.query_params.get("cursor")) or header')]),
    ("b6", "observations: Cache-Control: no-store dropped", "observations.py",
     [('NO_STORE = {"Cache-Control": "no-store"}', 'NO_STORE = {}')]),
    ("b7", "observations: the packet hash is used as the correlation id (SQLite store)", "sqlite_receptions.py",
     [('return "pkc_" + _b64(self._mac("correlation", caller.user_id, packet_id), 22)', 'return "pkc_" + packet_id')]),
    ("b8", "observations: the SQLite scope filter reads every observer when the scope is empty", "sqlite_receptions.py",
     [("            s = by_id.get(self.observer_id(caller.user_id, source, key))\n",
       "            s = by_id.get(self.observer_id(caller.user_id, source, key)) or next(iter(by_id.values()), ScopedObserver(\"x\", \"own_fleet\", None))\n")]),
    ("b9", "observations: a cursor is not bound to its caller (SQLite store)", "sqlite_receptions.py",
     [('_tag(self._mac("cursor", caller.user_id, sealed))', '_tag(self._mac("cursor", "anyone", sealed))'),
      ('_tag(self._mac("cursor", caller.user_id, parts[1]))', '_tag(self._mac("cursor", "anyone", parts[1]))'),
      ('key = self._mac("cursor-permutation", caller.user_id)', 'key = self._mac("cursor-permutation", "anyone")')]),
    ("b10", "observations: an rssi outside -200..0 is served (SQLite store)", "sqlite_receptions.py",
     [("    return n if -200 <= n <= 0 else None", "    return n")]),
    ("b11", "observations: the correlation id is the same for every caller (fake store)", "fakes/observations.py",
     [('hashlib.sha256(f"{caller.user_id}|{packet}".encode()).hexdigest()[:20]', 'hashlib.sha256(f"{packet}".encode()).hexdigest()[:20]')]),
    ("b13", "observations: a cursor shows the store position (no permutation; SQLite store)", "sqlite_receptions.py",
     [("        return (left << 32) | right\n", "        return x\n")]),
    ("b14", "observations: the grant is not read again mid-stream", "observations.py",
     [('            if state == "forbidden":\n                raise CoreError("forbidden")\n            if state != "available":\n                raise CoreError("unavailable")\n', "")]),
    ("b15", "observations: the scope's forbidden mid-stream is taken as an outage", "observations.py",
     [('                    raise CoreError("forbidden") from None  # the core withdrew', '                    raise CoreError("unavailable") from None  # the core withdrew')]),
    ("b16", "the stream closes on a withdrawal without access_revoked", "sse.py",
     [("                    yield forbidden_frame_for(cursor)  # rights withdrawn", "                    pass  # rights withdrawn")]),
    ("b17", "observations: the SQL scope filter is dropped (every reception read)", "sqlite_receptions.py",
     [('+ f"WHERE (r.source, r.observer_key) IN (VALUES {values}) AND " + bound', '+ "WHERE " + bound')]),
    ("b18", "observations: the chunks are merged without the limit", "sqlite_receptions.py",
     [("        return out[:limit]\n", "        return out\n")]),
    ("b19", "observations: a re-resolve that finds the session ended closes silently", "observations.py",
     [('                if now.reason in ("revoked", "expired"):', '                if False:')]),
    ("b12", "observations: the stream does not re-ask the scope", "observations.py",
     [("                now_visible = await asyncio.wait_for(scope.visible_observers(now), core_timeout_s)\n",
       "                now_visible = visible\n")]),
    ("b20", "observations: the observer id is the same for every caller (SQLite store)", "sqlite_receptions.py",
     [('return "ob_" + _b64(self._mac("observer", user_id, source, observer_key), 22)',
       'return "ob_" + _b64(self._mac("observer", source, observer_key), 22)')]),
    ("b21", "observations: the observer id is the same for every caller (fake scope)", "fakes/world.py",
     [('f"{user_id}|{name}".encode()', 'f"{name}".encode()')]),
    ("b22", "observations: the observer id is a counter (fake scope)", "fakes/world.py",
     [('return "ob_" + hmac.new(self.observer_secret, f"{user_id}|{name}".encode(), hashlib.sha256).hexdigest()[:24]',
       'return "ob_" + user_id[:0] + str(list(self.observers).index(name))')]),
    # ---- the session lookup draft: the CSRF token only behind GET /session, Sec-Fetch-Site on writes ----
    ("a1", "a lookup carries no Sec-Fetch-Site", "app.py",
     [('                                        sec_fetch_site=request.headers.get("sec-fetch-site"))',
       '                                        sec_fetch_site=None)')]),
    ("a2", "GET /session does not ask the lookup for the token", "app.py",
     [('c = await authenticate(request, "session")', 'c = await authenticate(request, "read")')]),
    ("a3", "GET /session is served without the token it asked for", "sessions.py",
     [('if purpose == "session" and answer.csrf_token is None:', "if False:")]),
    ("a4", "GET /session answers from a cached Caller that carries no token", "sessions.py",
     [('if hit is not None and purpose == "session" and hit.caller.csrf_token is None:', "if False:")]),
    # ---- the HTTP session-lookup adapter (contracts/session-lookup/v1) ----
    ("hl1", "a 503 is read as a Caller", "http_lookup.py",
     [("        if status == 200:\n", "        if status in (200, 503):\n")]),
    ("hl2", "a 503 becomes a session Denied (the cookie would be cleared)", "http_lookup.py",
     [('        self._set_state("unavailable")  # 503, a redirect, anything else\n        return _UNAVAILABLE\n',
       '        return Denied("unknown") if status == 503 else _UNAVAILABLE\n')]),
    ("hl3", "a 401 service_unauthorized becomes Denied(unknown) (the cookie would be cleared)", "http_lookup.py",
     [('            self._set_state("service_unauthorized")\n            return _UNAVAILABLE\n',
       '            return Denied("unknown")\n')]),
    ("hl4", "extra Caller members are accepted", "http_lookup.py",
     [("    if set(obj) - CALLER_FIELDS:\n", "    if False:\n")]),
    ("hl5", "a missing required capability is accepted", "http_lookup.py",
     [("not set(CAPABILITY_NAMES) <= set(caps) <=", "not set(caps) <=")]),
    ("hl5b", "an unknown capability is accepted", "http_lookup.py",
     [("<= set(CAPABILITY_NAMES) | set(OPTIONAL_CAPABILITY_NAMES):", "<= set(caps):")]),
    ("hl5c", "a session role outside the enum is accepted", "http_lookup.py",
     [("s in CAPABILITY_STATES for s in caps.values()", "s in CAPABILITY_STATES for k, s in caps.items() if k not in OPTIONAL_CAPABILITY_NAMES")]),
    ("hl6", "an unknown Denied reason is passed through", "http_lookup.py",
     [('if not _is_str(obj["reason"]) or obj["reason"] not in DENIED_403:', 'if not _is_str(obj["reason"]):')]),
    ("hl7", "a 403 Denied marked retryable is accepted", "http_lookup.py",
     [('    if obj["retryable"] is not False:\n', "    if False:\n")]),
    ("hl8", "the feed's silence bound is ignored", "http_lookup.py",
     [("            wait = self.feed_silence_s\n", "            wait = 1e9\n")]),
    ("hl9", "the lookup is sent without the service token", "http_lookup.py",
     [('headers=self._headers("application/json")', 'headers={"Accept": "application/json"}')]),
    ("hl10", "the revocation feed is opened without the service token", "http_lookup.py",
     [('headers=self._headers("text/event-stream")', 'headers={"Accept": "text/event-stream"}')]),
    ("hl11", "a redirect from the core is followed", "http_lookup.py",
     [("resp = await self._client.send(req, stream=True, follow_redirects=False)",
       "resp = await self._client.send(req, stream=True, follow_redirects=True)")]),
    ("hl12", "a changed token file is never read again", "http_lookup.py",
     [("if key != self._token_key or self._token_value is None:", "if self._token_value is None:")]),
    ("hl13", "the CSRF token is sent on lookups that are not writes", "http_lookup.py",
     [('if purpose == "write" and csrf_token and', "if csrf_token and")]),
    ("hl14", "a refused service token is treated as an ordinary outage (no ERROR, health says unavailable)",
     "http_lookup.py", [("        if status == 401:\n", "        if False:\n")]),
    ("hl15", "the service token ERROR is logged on every refusal, not once per change", "http_lookup.py",
     [('        if old == "service_unauthorized" and new != "ok":\n',
       '        if old == "service_unauthorized" and new not in ("ok", "service_unauthorized"):\n'),
      ("        if new == old:\n            return\n", "")]),
    ("hl16", "a feed that never sends subscribed is kept open", "http_lookup.py",
     [("subscribe_by = loop.time() + self.subscribe_timeout_s", "subscribe_by = loop.time() + 1e9")]),
    ("hl17", "the public health output names a refused service token", "app.py",
     [('body["session_lookup"] = lookup_state if lookup_state in ("unknown", "ok") else "unavailable"',
       'body["session_lookup"] = lookup_state')]),
    ("hl18", "a feed item of an unknown type is skipped instead of ending the feed", "http_lookup.py",
     [('    raise _Malformed("unreadable feed item")', '    return None'),
      ("                        yield item\n", "                        if item is not None:\n                            yield item\n")]),
    ("hl19", "a revocation reason outside expired/revoked is accepted", "http_lookup.py",
     [(' and obj["reason"] in REVOCATION_REASONS:', ":")]),
    ("hl20", "a CSRF token under 16 characters is accepted", "http_lookup.py",
     [('_is_str(obj["csrf_token"], 16, 512)', '_is_str(obj["csrf_token"], 1, 512)')]),
    ("hl21", "a user_id over 128 characters is accepted", "http_lookup.py",
     [('_is_str(obj["user_id"], 1, 128)', '_is_str(obj["user_id"], 1)')]),
    ("hl22", "an unavailable answer clears the refused-token state", "http_lookup.py",
     [('        if old == "service_unauthorized" and new != "ok":\n', "        if False:\n")]),
    ("hl23", "the data lines of one feed event are not bounded in total", "http_lookup.py",
     [("                    if data_bytes > MAX_FEED_EVENT:\n", "                    if False:\n")]),
    # ---- the reader-core contract (contracts/reader-core/v1): the fake core scopes, the stub core keeps the order ----
    ("rc1", "another user's conversation answers 403, not the 404 a missing one gets (fake core)", "fakes/core.py",
     [('        if c is None:\n            raise CoreError("not_found")\n        return u, c',
       '        if c is None:\n            raise CoreError("forbidden")\n        return u, c')]),
    ("rc2", "another user's send attempt is readable (fake core)", "fakes/core.py",
     [("if self.world.attempt_owner.get(attempt_id) != u.name:", "if attempt_id not in self.world.attempts:")]),
    ("rc3", "an idempotent repeat creates a new attempt (fake core)", "fakes/core.py",
     [("        if key in w.attempt_index:\n", "        if False:\n")]),
    ("rc4", "the same client_attempt_id with a different body is accepted as a repeat (fake core)", "fakes/core.py",
     [("if canonical_json(w.attempt_requests[aid]) != canonical_json(request):", "if False:")]),
    ("rc5", "client_attempt_id is not scoped per user (fake core)", "fakes/core.py",
     [('key = (u.name, request["client_attempt_id"])', 'key = ("", request["client_attempt_id"])')]),
    ("rc6", "an aged-out event cursor is read from now instead of 410 (fake core)", "fakes/core.py",
     [('            if start is None:\n                raise CoreError("gone", "cursor_expired",',
       '            if start is None:\n                start = w.event_seq\n            if False:\n'
       '                raise CoreError("gone", "cursor_expired",')]),
    ("rc7", "the caller's session is not re-checked: the caller reference is taken on trust (fake core)",
     "fakes/core.py",
     [("if u is None or s is None or s.user != u.name or s.revoked or s.expires_at <= now():", "if u is None:")]),
    ("rc8", "a session_ref of another user is accepted with this user's id (fake core)", "fakes/core.py",
     [("if u is None or s is None or s.user != u.name or s.revoked", "if u is None or s is None or s.revoked")]),
    ("rc9", "logout ends a session named with another user's id (fake core)", "fakes/core.py",
     [("if u is not None and s is not None and s.user == u.name and not s.revoked:",
       "if s is not None and not s.revoked:")]),
    ("rc10", "another user's events are read (fake core)", "fakes/core.py",
     [("held = [e for e in w.events if e.seq > start and u.name in e.users]",
       "held = [e for e in w.events if e.seq > start]")]),
    ("rc11", "a degraded core answers anyway (fake core)", "fakes/core.py",
     [("        if self.unavailable:\n", "        if False:\n")]),
    ("rc12", "a core session_ended reaches the browser as 403/404, not 401 with the cookie cleared", "app.py",
     [('            if e.code == "session_ended":\n                # The session ended',
       '            if False:\n                # The session ended')]),
    ("rc13", "a stream whose session the core finds ended closes without session_revoked", "sse.py",
     [('                if e.code == "session_ended":\n', "                if False:\n")]),
    ("rc14", "the stub core serves a body that breaks the request schema", "../../tests/stub_reader_core.py",
     [("if body is _NOT_JSON or not self.validators[op].is_valid(body):", "if body is _NOT_JSON:")]),
    ("rc15", "the stub core skips the service token", "../../tests/stub_reader_core.py",
     [("        if not authorized:\n", "        if False:\n")]),
    ("rc16", "a send with another user's identity answers 403, not the 404 a missing one gets (fake core)",
     "fakes/core.py",
     [('.get("can_send"):\n            raise CoreError("not_found")', '.get("can_send"):\n            raise CoreError("forbidden")')]),
    ("rc17", "a send to an out-of-scope contact answers 422, not the 404 (fake core)", "fakes/core.py",
     [('            if tname is None or tname not in w.visible_contacts(u):\n                raise CoreError("not_found")',
       '            if tname is None or tname not in w.visible_contacts(u):\n                raise CoreError("invalid", "validation_failed")')]),
    ("rc18", "the login limit per client address is ignored (fake core)", "fakes/core.py",
     [("        if client_address in self.login_limited:\n", "        if False:\n")]),
    ("rc19", "X-Forwarded-For is believed from a peer that is not a trusted proxy", "app.py",
     [("    if not is_trusted(addr) or not forwarded_for:\n", "    if not forwarded_for:\n")]),
    ("rc20", "the core's login limit on start reaches the browser instead of the ordinary 202", "app.py",
     [('                if e.kind != "throttled":\n                    raise\n                # Over the core',
       '                if True:\n                    raise\n                # Over the core')]),
    ("rc21", "the core's login limit on a poll reaches the browser instead of pending", "app.py",
     [('                if e.kind != "throttled":\n                    raise\n                return LoginPoll(',
       '                if True:\n                    raise\n                return LoginPoll(')]),
    ("rc22", "the per-user stream cap is not enforced (a stream over it ends nothing)", "app.py",
     [("        while len(streams) > cfg.max_streams_per_user:\n", "        while False:\n")]),
    ("rc23", "a closed stream never frees its place under the cap", "app.py",
     [("            if mine is not None and ended in mine:\n", "            if False:\n")]),
    ("rc26", "over the cap the newest stream is ended instead of the oldest", "app.py",
     [("            streams.pop(0).set()\n", "            streams.pop().set()\n")]),
    ("rc24", "the stub core answers refused send content malformed_request instead of invalid",
     "../../tests/stub_reader_core.py",
     [('refusal = INVALID if op == "createSendAttempt" and self._send_envelope_ok(body) else MALFORMED',
       "refusal = MALFORMED")]),
    ("rc25", "a send no longer declares 404, so a core not_found on a send is answered 403 instead of 404", "app.py",
     [('"createSendAttempt": frozenset({200, 201, 401, 403, 404, 409, 422, 429, 503}),', '"createSendAttempt": frozenset({200, 201, 401, 403, 409, 422, 429, 503}),')]),
    # ---- the HTTP reader-core adapter (contracts/reader-core/v1) ----
    ("hc1", "core calls are sent without the service token", "http_core.py",
     [('headers = {"Accept": "application/json", "Authorization": "Bearer " + self._token()}',
       'headers = {"Accept": "application/json"}')]),
    ("hc2", "a 2xx body is not checked against its schema", "http_core.py",
     [("            if body is _NOT_JSON or not valid(schema, body):\n", "            if body is _NOT_JSON:\n")]),
    ("hc3", "403 session_ended becomes an ordinary forbidden (the facade's session-ended path is lost)", "http_core.py",
     [('raise CoreError("forbidden", "session_ended", retryable=False)',
       'raise CoreError("forbidden", "forbidden", retryable=False)')]),
    ("hc4", "the per-call timeout is removed", "http_core.py",
     [("timeout=httpx.Timeout(timeout_s))", "timeout=None)"),
      ("status, raw, retry_after = await asyncio.wait_for(self._send(req), timeout_s)", "status, raw, retry_after = await self._send(req)")]),
    ("hc5", "a 404 is mapped as a 403 (forbidden)", "http_core.py",
     [('STATUS_KIND = {403: "forbidden", 404: "not_found",', 'STATUS_KIND = {403: "forbidden", 404: "forbidden",')]),
    ("hc6", "a 429's retry_after_s is dropped", "http_core.py",
     [('retry_after_s=body.get("retry_after_s"))', "retry_after_s=None)")]),
    ("hc7", "readEvents is bounded by the per-call timeout, not wait_s plus the margin", "http_core.py",
     [("timeout_s=wait + self.events_margin_s)", "timeout_s=None)")]),
    ("hc8", "a refusal code the status does not carry is accepted", "http_core.py",
     [(' \\\n                or body["code"] not in refusal_codes(op, status):', ":")]),
    ("hc9", "422 malformed_request (an adapter bug) is passed on as invalid", "http_core.py",
     [('        if code == "malformed_request":\n', "        if False:\n")]),
    ("hc10", "a repeated send (200) is reported as created", "http_core.py",
     [("created=status == 201)", "created=True)")]),
    ("hc11", "a session_revoked envelope from the core is relayed", "http_core.py",
     [('if any(e["kind"] == "session_revoked" for e in b["events"]):', "if False:")]),
    ("hc12", "an over-long login Origin is sent as it is", "http_core.py",
     [('"origin": origin if origin is None or len(origin) <= MAX_ORIGIN else None,', '"origin": origin,')]),
    ("hc13", "a refused service token is logged at ERROR on every call", "http_core.py",
     [("        if refused and not self.token_refused:\n", "        if refused:\n")]),
    ("hc14", "a changed token file is never read again", "http_core.py",
     [("if key != self._token_key or self._token_value is None:", "if self._token_value is None:")]),
    ("hc15", "a redirect from the core is followed", "http_core.py",
     [("resp = await self._client.send(req, stream=True, follow_redirects=False)",
       "resp = await self._client.send(req, stream=True, follow_redirects=True)")]),
    ("hc16", "a body nested past the parser's depth is not read as malformed (RecursionError escapes)", "http_core.py",
     [("    except (ValueError, RecursionError):", "    except ValueError:")]),
    ("hc17", "schema patterns are compiled without re.ASCII (\\d matches any script's digits)", "core_schema.py",
     [("return re.compile(_ecma_anchors(pattern), re.ASCII)", "return re.compile(_ecma_anchors(pattern))")]),
    ("hc18", "a schema pattern's $ also matches before a final newline", "core_schema.py",
     [('            c = r"\\Z"\n', '            c = "$"\n')]),
    # ---- the interop harness's failure signature ----
    ("fi1", "the interop failure signature masks any prefixed word as an id (error codes and field names too)",
     "../../tests/facade_interop.py",
     [('_IDS = re.compile(r"\\b[a-z]{2,4}_(?=[A-Za-z0-9_-]*\\d)[A-Za-z0-9_-]{6,}")',
       '_IDS = re.compile(r"\\b[a-z]{2,4}_[A-Za-z0-9_-]{6,}")')]),
]


def run_tests():
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", "-m", "not interop"],
                           cwd=ROOT, capture_output=True, text=True, env=env, timeout=300)
    except subprocess.TimeoutExpired:
        return 124, "(timeout: the suite hung under this mutant)"
    return p.returncode, p.stdout + p.stderr


def main():
    rc, out = run_tests()
    if rc != 0:
        print("control run (unmutated) fails; fix the tests first\n" + out[-2000:])
        return 2
    print("control run: unmutated tree passes")
    only = set(sys.argv[1:])
    todo = [m for m in MUTANTS if not only or m[0] in only]
    survivors = []
    with tempfile.TemporaryDirectory() as tmp:
        for mid, desc, fname, edits in todo:
            path = SRC / fname
            backup = pathlib.Path(tmp) / f"{mid}-{fname.replace('/', '_')}"
            shutil.copy2(path, backup)
            try:
                text = path.read_text()
                for old, new in edits:
                    if text.count(old) != 1:
                        print(f"{mid}: pattern not found exactly once ({text.count(old)}): {old[:60]!r}")
                        survivors.append(mid)
                        break
                    text = text.replace(old, new)
                else:
                    path.write_text(text)
                    if filecmp.cmp(path, backup, shallow=False):
                        print(f"{mid}: the edit did not change the file")
                        survivors.append(mid)
                        continue
                    rc, out = run_tests()
                    failed = [ln for ln in out.splitlines() if ln.startswith("FAILED")]
                    if rc != 0 and failed:
                        print(f"{mid}: killed    {desc}\n        by {failed[0].split(' - ')[0]}")
                    else:
                        survivors.append(mid)
                        why = "SURVIVED" if rc == 0 else f"NO NAMED FAILURE (rc {rc})"
                        print(f"{mid}: {why}  {desc}")
            finally:
                shutil.copy2(backup, path)
                if not filecmp.cmp(path, backup, shallow=False):
                    print(f"{mid}: RESTORE FAILED for {fname}")
                    survivors.append(mid)
    rc, _ = run_tests()
    print("restored; control run " + ("passes" if rc == 0 else "FAILS"))
    total = len(todo)
    print(f"{total - len(set(survivors))} of {total} mutants killed")
    if survivors:
        print("survivors: " + ", ".join(sorted(set(survivors))))
    return 1 if survivors or rc != 0 else 0


if __name__ == "__main__":
    sys.exit(main())
