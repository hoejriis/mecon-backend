# MECON Reader backend (facade)

A public implementation of the Reader API ([`contracts/reader-api/v1`](../contracts/reader-api/v1/openapi.yaml)): a Starlette app that serves the HTTP side of the contract and hands everything else to a core through ports. It also serves the authorized observation projection ([`contracts/observations/v1`](../contracts/observations/v1/openapi.yaml), see below), and the mint, list and revoke of access tokens ([`contracts/access-tokens/v1`](../contracts/access-tokens/v1/openapi.yaml)), whose agent tokens every session route also accepts as `Authorization: Bearer` (see [Agent tokens](#agent-tokens)). Each port has one real adapter, an HTTP client: `HttpSessionLookup` for the session lookup contract ([`contracts/session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml)), `HttpReaderCore` for the reader-core contract ([`contracts/reader-core/v1`](../contracts/reader-core/v1/openapi.yaml)), `HttpTokenCore` for the access-token operations ([`contracts/access-tokens/v1`](../contracts/access-tokens/v1/openapi.yaml)) and `HttpCoverageCore` for the native coverage credential operations of the Reader API. The fake core follows the first two too (both below). `--core-url` wires the adapters into the run command. What is in production, what is rehearsed and what go-live means is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means).

**Contracts served:** the [Reader API](../contracts/reader-api/v1/openapi.yaml), [observations](../contracts/observations/v1/openapi.yaml), [session lookup](../contracts/session-lookup/v1/openapi.yaml), [reader-core](../contracts/reader-core/v1/openapi.yaml) and [access tokens](../contracts/access-tokens/v1/openapi.yaml), all drafts. Events reach the browser as server-sent events (SSE) over plain HTTP, not WebSocket. The adapters are proved against stubs that serve their contracts, against the fakes, and, for sign-in, sessions, devices and events, against the public core in [`core/`](../core/README.md), which serves the session lookup, the reader-core login (start, poll, link approval, code confirmation) and logout operations, `listDevices` and `readEvents`, and nothing else yet. An interop run against the private reference Backend's reader-core is still pending. The anonymous public map feed (`public-map/v1`, polled, not SSE) is a separate contract, served by a separate app in this package, never by the facade (see [Public map feed](#public-map-feed)).

**Deployment.** The session lookup and reader-core routes are internal contract routes (`/lookup`, `/revocations` and `/reader/...` on the core, gated by a service token). Do not make them reachable through a public reverse proxy. The facade reaches them over the deployment's private network, which is why both adapters use plain HTTP and ignore proxy settings from the environment.

## What the facade owns

- The host-only session cookie `__Host-mecon_session` (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`): set by `POST /login/{request_id}/confirm` when the core accepts the code, and by a printed bearer link's 303; never by a poll. Cleared on logout and whenever a presented session is refused. `cookie_secure` may be off only with `test_mode` (a local test): `create_app` refuses it otherwise.
- Passing every write's `X-CSRF-Token` and `Origin` to the session lookup, which checks them. Writes never use the cache.
- Passing the `Origin` and `Sec-Fetch-Site` of `POST /login` to the core, which checks them before a session exists. The rule accepts a request when either:
  - the Origin, with any trailing `/` stripped, is on the allow-list; or
  - `Sec-Fetch-Site` is `same-origin`.

  Anything else gets 403 `origin_rejected`. The facade's optional pre-check (`login_origin_precheck`) applies the same rule with the same list (`reader_origins`), so it never refuses what the core would accept, and the core's check holds without it.
- The sign-in link pages (Reader API drafts 18 and 19). A link carries its token in the URL fragment, which no
  browser sends. `GET /login/link` answers a confirmation page with an empty form and calls no core (a `token` query
  parameter is ignored); the page loads the facade's own `GET /login/link/script.js`, which moves the token from the
  fragment into the form, enables its button and takes the fragment out of the address bar. Without JavaScript the
  form stays empty and approves nothing. `POST /login/link` takes exactly one `token` in a urlencoded form of at most
  4 KiB (anything else is the 404 page), applies the login Origin pre-check (the 403 page), and sends the token with
  the Origin, `Sec-Fetch-Site` and client address to the core's `approveLogin`. `approved` answers a page that shows
  the confirmation code and when the request was started, and sets no cookie; `activated` (a mailed invitation)
  answers a page that says the account is active, and sets no cookie; `signed_in` (a printed bearer link) answers 303
  to `reader_home` (default `/`) with the session cookie. The core's refusals become pages: 404, 403
  (`origin_rejected`), 429 with `Retry-After`, and 503 for anything else. Every page is plain HTML with
  `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and a
  Content-Security-Policy of `default-src 'none'; script-src 'self'; form-action 'self'; frame-ancestors 'none';
  base-uri 'none'`. The token is never logged (a test checks the facade's log lines).
- `POST /login/{request_id}/confirm` (draft 19): the Reader that asked sends the code the page showed. The login Origin
  pre-check applies (403), the body is `{code}` of 1 to 32 characters (else 422 `invalid`), and a malformed request id
  is 404. The core's answer becomes 204 with the session cookie, 409 `not_approved`, 422 `code_rejected` with
  `attempts_left`, 404, or 429 `throttled` with `Retry-After`.
- The client address the core's limits count: the connection's peer, or behind a peer in `trusted_proxies` the
  `X-Forwarded-For` hop before the trusted ones. Behind the Proxy, list it, or every browser shares one login limit;
  an `X-Forwarded-For` from a peer not on the list is ignored and logged (at most once a minute).
- The `Idempotency-Key` rule: the header is required on `POST /send-attempts` and must equal `client_attempt_id`.
- Validating request bodies, path and query parameters (422 `invalid`). A `limit` or `cursor` outside its schema is refused, never clamped; a cursor the core did not issue is the core's to refuse (`invalid`). A lease request with a body is refused.
- Bounding request bodies: at most 1 MiB (`FacadeConfig.max_body_bytes`), whatever proxy stands in front. A larger one gets 413 `body_too_large` on any operation, and nothing is done; a `Content-Length` over the bound is refused before the body is read. The sign-in link's form (4 KiB) and a token mint (16 KiB) keep their own smaller bounds and answers.
- Error bodies `{code, message, request_id, retryable}` and mapping each core error to a status the operation declares. A core error whose status the operation does not declare is never passed on: it becomes 404 where the operation has one (forbidden or not found), else 503.
- `Cache-Control: no-store` on every answer.
- The event stream: SSE framing (one `id:` and one `data:` line per `EventEnvelope`), `Last-Event-ID` winning over `?cursor=`, 410 `cursor_expired` before the stream starts, a `: heartbeat` comment right after the backlog and then while idle, and closing the stream when its session is revoked, after one `session_revoked` envelope (`resource_id` null, no `id:` line).
- An agent token presented as `Authorization: Bearer` on every route that takes a session (see [Agent tokens](#agent-tokens)): passed to the lookup as `credential_kind: agent_token`, never cached, never given or cleared a cookie, and refused when a cookie comes with it.
- Failing closed on the session lookup. `expired`, `revoked` and `unknown` give 401 and clear the cookie (a bearer has none to clear). `core_unavailable`, a timeout, an adapter error or a malformed answer give 503 `unavailable` (retryable) and keep the cookie. A caller whose `expires_at` has passed is refused even when the lookup returned it.

## Chat send extensions

The Reader API adds, as a draft extension, optional chat send extensions (primary identity, send authorization, a payload budget counted in bytes, region scopes, a record of a send made directly over Bluetooth or USB, and a relay through a repeater of the user's own fleet when their Companion is offline). The facade serves them by forwarding to the core: `GET /send-options` and `POST /local-send-reports` are two reader-core operations (`getSendOptions` and `reportLocalSend`), and the extension members of identities, send attempts and messages (`primary`, `send_authorization`, `paths`, `relay_origin`, `status_evidence`) pass through unchanged. The facade reports `capabilities.send_extensions` exactly as the session lookup sends it and omits it when the lookup does not send it. A route whose capability is not exactly `available` answers 404 `not_found` after the session is resolved, with the core not called. When it is `available` the facade validates the request against the Reader API schema (422 `invalid`), requires an `Idempotency-Key` equal to `client_attempt_id` on a local send report, forwards, and relays the core's status and code where the operation declares them. Scope, budget and path rules are the core's. Against the in-repo fake core one case stays an expected failure (`relay-01`: the fake serves no relay path) and 38 are not applicable because the runner cannot express what they need: the 25 relay cases `relay-02` to `relay-26` (reachability, duty-cycle and ownership actions) and 13 more that need a delivery-evidence action (`observe-echo`, `observe-ack`, `observe-outbound` in a chat world) or the `transmission` switch. A listed case that starts to pass fails the suite until its entry is removed. A send to an identity or target the core does not show is answered 404 `not_found`, the status draft 12 declares for it.

## Contact and channel writes

The Reader API adds, as a draft extension, optional contact and channel writes (add, label, favourite and remove a contact; the channel catalogue, join, add by name and key, share as an invite, leave; and the device write each of them starts). The facade serves the eight routes by forwarding each to the core, one reader-core operation per route (`/reader/contacts/add` and the seven others). It reports `capabilities.contact_channel_writes` exactly as the session lookup sends it (`available`, `unavailable` or `forbidden`) and omits it when the lookup does not send it. A route whose capability is not exactly `available` answers 404 `not_found` after the session is resolved, with nothing validated and the core not called. When it is `available` the facade adds no behaviour of its own: it validates the body or query against the Reader API schema (422 `invalid`), requires an `Idempotency-Key` where the route needs one, forwards the caller and the arguments, and relays the core's status and code where the operation declares them (any other becomes 503 `unavailable`). The key of a private channel is passed to the core and never logged, echoed or put in an error. All 66 contact and channel cases pass against the fake core and over HTTP against the stub; the facade has no cases of its own to skip. The relay cases (`relay-02` to `relay-26`) stay not applicable: the fake models a Companion's reachability only in the writes world.

## Web Push

The Reader API adds, as a draft extension, optional Web Push (the VAPID public key, the caller's push subscriptions, the preferences, and a test push). The facade serves the seven routes by forwarding each to the core, one reader-core operation per route (`/reader/push/key/get` and the six others). It reports `capabilities.web_push` exactly as the session lookup sends it (`available`, `unavailable` or `forbidden`) and omits it when the lookup does not send it. A route whose capability is not exactly `available` answers 404 `not_found` after the session is resolved, with nothing validated and the core not called. When it is `available` the facade adds no behaviour of its own: it validates the body against the Reader API schema (422 `invalid`), forwards the caller and the arguments, and relays the core's status and code where the operation declares them (a registration the core refuses answers 422 `push_endpoint_rejected`, a stale preferences revision 409 `revision_conflict`, a throttled test push 429 `throttled` with `Retry-After`; any other becomes 503 `unavailable`). The push service allowlist, the check of an endpoint, the binding of a subscription to its session, the preferences and the throttle are the core's, and the core delivers every push: the facade holds no VAPID key, opens no connection to a push service and sends nothing. A subscription's endpoint and keys are passed to the core and never logged, echoed or put in an error (a test checks the facade's own answers and log lines). All 40 Web Push cases pass against the fake core, which models a stand-in push service, the session binding and the preferences, and the 24 reader-core cases of `push.json` pass over HTTP against the stub core. An endpoint longer than 2048 characters is refused by the facade's schema check as 422 `invalid`, since the Reader API's schema bounds `endpoint`; the document's prose names `push_endpoint_rejected` for it.

## Reports

The Reader API adds, as a draft extension, `POST /reports` (report a message or a contact). The facade checks the session, CSRF and Origin like any write, then the capability: it reports `capabilities.reports` exactly as the session lookup sends it and omits it when the lookup does not, and the route answers 404 `not_found` unless the capability is exactly `available`. It then checks the body (`validation.report_request`, kept equal to the OpenAPI schema by `tests/test_validation_matches_openapi.py`; a refusal names the member, never its value) and forwards it to the core's `createReport` (`/reader/reports/create`); 201 and 200 are the core's, so a first report and a repeat differ as the core says. The core answers 404 for a target the caller cannot read. The facade never logs or returns the note. The public core in `core/` serves no `createReport` and stores nothing, so only the fake core and the stub core serve it; the fake keeps one report per caller and target in memory.

## App diagnostics

The Reader API adds, as a draft extension, `POST /diagnostics`: a batch of the app's own content-free records. The checks run in the contract's order: the session, CSRF and Origin; 403 `forbidden` for an agent token; 404 `not_found` for a facade built with no diagnostics core, before the body is read; 413 `payload_too_large` past 65536 bytes (this operation's own bound and code; the general bound answers `body_too_large`); 422 `invalid` (`validation.diagnostics_batch`, kept equal to the OpenAPI schema by `tests/test_validation_matches_openapi.py`; a refusal names a member of the schema, never a value or an unknown member). The batch then goes once to the core through its own port (`DiagnosticsCore` in `ports.py`; `HttpDiagnosticsCore` calls the core's internal `/diagnostics/submit`, which `core/README.md` documents). The core holds the hourly limit; its 429 `throttled` goes on with `retry_after_s` in the body and in `Retry-After`. A lost answer is `core_unavailable` and is not retried. The facade keeps and logs nothing of a batch.

## Native push tokens

The Reader API adds, as a draft extension, the registration of the native app's push token: `PUT` and `DELETE /push/native`. The facade serves them by forwarding each to the core through its own port (`NativePushCore` in `ports.py`; `HttpNativePushCore` calls the core's internal `/push-native/put` and `/push-native/delete`, which `core/README.md` documents, as the coverage credentials do). It reports `capabilities.push_native` exactly as the session lookup sends it (draft 13) and omits it when the lookup does not send it; a route whose capability is not `available`, or a facade built with no native push core, answers 404 `not_found` after the session. The facade checks the shape of the body (422 `invalid`); a platform other than `apns` (`unsupported_platform`), a token that is not an APNs device token (`invalid_token_shape`), the binding of a token to its session and account (409 `conflict` for a token another account holds) and the end of a session's tokens with the session are the core's. The adapter refuses an answer that carries the token, and no log line or error holds a body or a token (`tests/test_http_nativepush.py`, and the facade's log is checked in the cases). The sender of pushes is not here. All 19 cases of `nativepush.json` pass in process (`tests/test_cases.py`), over HTTP against the stub core (`tests/test_facade_interop.py`) and over HTTP against the public core (`tests/test_core_interop.py`).

## Native coverage credentials

The Reader API adds, as a draft extension, the native coverage credentials: a person's own coverage sources, the credential each uploads with, and its consent record (seven routes under `/coverage-sources`). The facade serves them by forwarding each to the core (`CoverageCore` in `ports.py`; `HttpCoverageCore` calls the core's internal `/coverage-sources/*` routes, which `core/README.md` documents). It reports `capabilities.coverage_sources` exactly as the session lookup sends it (draft 10) and omits it when the lookup does not send it; a route whose capability is not `available`, or a facade built with no coverage core, answers 404 `not_found` after the session. The core judges the request in the contract's order, so the facade passes it as it arrived: the `Idempotency-Key` as sent (cut at one over its bound), the path members as sent, and the body parsed or `null` when it is not JSON. A credential's value passes through only in the 201 that issues it: the adapter refuses any other answer that carries one, and no log line holds a body. All 29 cases of `native.json` pass in process (`tests/test_cases.py`), over HTTP against the stub core (`tests/test_facade_interop.py`) and over HTTP against the public core, whose coverage service reads the core's own database (`tests/test_core_interop.py`).

## Endpoint discovery

Off by default (`FacadeConfig.endpoint_discovery`, `--endpoint-discovery`, `MECON_READER_ENDPOINT_DISCOVERY=1`). On, the facade serves two public routes of [`contracts/endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md) outside the Reader API prefix, over the core's two operations `endpointCatalogue` and `endpointIdentity` (reader-core draft 17; the core signs, the facade holds no key):

- `GET /.well-known/mecon/endpoints/v1/catalogue`: the full form for a request with a valid session cookie of this facade (resolved read-only through the session lookup, no CSRF), otherwise the public form. A `Mecon-Invite` header is not supported yet: it is ignored and never logged. `Cache-Control: private, no-cache` and `Vary: Cookie`.
- `GET /.well-known/mecon/endpoints/v1/identity?nonce=<8 to 64 of A-Za-z0-9_->`: a fresh signed answer for the nonce and for the host the request arrived for (its `Host` header, lower case, no port; a Host that is no plain host name is 400). At most `identity_rate_per_min` (600) requests a minute per source address, counted in fixed windows by the same client-address rule as the login limits (`trusted_proxies`); over it, 429 with `Retry-After`. `Cache-Control: no-store`. It never reads or sets a cookie.

Both answer any origin (`Access-Control-Allow-Origin: *`, never `Allow-Credentials`, `Retry-After` exposed), an `OPTIONS` preflight, and a Private Network Access preflight. The Reader API routes still send no CORS header. A core answer that breaks the contract's schemas, is not the form asked, or does not name the nonce and host asked is a 503 `unavailable`, never passed on; a core with no endpoint discovery (404 `not_found`) makes the routes 404. The reverse proxy must forward `/.well-known/mecon/endpoints/v1/*`, the `Host` unchanged and the client address.

### The session exchange

With endpoint discovery on, the facade also serves the two routes of the session exchange (reader-core draft 18, session lookup draft 11), both same-origin (no CORS header), over the core's `issueEndpointGrant` and `acceptEndpointGrant`:

- `POST /api/endpoints/v1/grants` `{"audience_instance_id"}`: an ordinary state-changing request with the session cookie (cookie, CSRF token, allowlisted Origin, through the session lookup as a write). A bearer is refused 403 `forbidden` before the lookup is asked: an agent token never has a grant. The answer is the signed grant; an audience outside the catalogue is 422 `invalid`.
- `POST /api/endpoints/v1/exchange` `{"grant"}`: no cookie and no CSRF token; the signed grant is the credential. The facade checks the grant's shape, sends it to the core with the request's `Origin` as it came (the core applies its Origin rule: 403 `origin_rejected`), and sets the new session as `__Host-mecon_session` (host-only, Secure, HttpOnly, SameSite=Strict, Path=/); the body is `{"expires": <unix seconds>}` and never holds the credential. The core's refusals pass on with their codes (403 `foreign_deployment`, `unknown_issuer`, `bad_signature`, `wrong_audience`, `grant_expired`, `user_not_authorized`, `authorization_stale`; 409 `grant_replayed`) and set no cookie; any other refusal is a 503. At most 60 requests a minute per source address (429 with `Retry-After`).
- Nothing of a grant (the grant, its `jti`, the session) is logged. A write on an exchanged session while the core is stale is denied by the lookup (`authorization_stale`) and answered 403 `authorization_stale` on every write route; the cookie stays and reads are unaffected.

The app test endpoint serves both (its core signs with the synthetic Deployment's keys) and adds the operator command `stale on|off`.

## Ports

[`ports.py`](src/mecon_reader_backend/ports.py) defines both ports as `typing.Protocol`s.

- **`SessionLookup.resolve(credential, purpose, csrf_token=, origin=, sec_fetch_site=, credential_kind=)`** returns a `Caller` or a `Denied`, as the session lookup contract's `POST /lookup` does. `credential_kind` is `cookie` (the default, and not passed for a cookie) or `agent_token` (draft 9): the facade passes `agent_token` only for a bearer, and the lookup then checks no Origin or CSRF token and may deny a write with `out_of_scope` (403 `forbidden`). `purpose` is `read`, `write`, `stream` or `session` (the read that serves `GET /session`). Every lookup carries the request's Origin and Sec-Fetch-Site. On a write the lookup checks the CSRF token and the Origin rule (an allow-listed Origin, or `Sec-Fetch-Site: same-origin`) and may deny with `csrf_failed` or `origin_rejected` (both 403). The `Caller` carries the CSRF token only on a `session` lookup; that lookup fails closed (503) if the token does not come back, and never answers from a cached `Caller` without one. A `Caller` carries:
  - `session_ref` (the core's stored session reference, a hash, never the cookie value), `user_id` and `display_name`;
  - `role` (`instance_admin` or `user`) and `break_glass`;
  - `capabilities`, which the facade passes through as `GET /session` reports them;
  - `expires_at`;
  - `csrf_token`, which the lookup derives and `GET /session` returns;
  - `credential` (draft 9): `agent_token` for a bearer's Caller, else `session` or absent. A Caller of the other kind than was asked for (a token's for a cookie, a session's for a bearer), or with any other value, fails closed (503).
  It has no scope: scope stays in the core.
- **`SessionLookup.revocations()`** first yields `Subscribed` once the core has confirmed the subscription, then one `Revocation(session_ref)` per revoked session. A user-wide revocation arrives as one `Revocation` per session of that user. The facade drops any cached caller for that session and closes its open streams. The feed counts as up only from `Subscribed`. Before that, and after any end or error until the next `Subscribed`, nothing is cached, and open streams close once it has been down for `feed_down_close_s`.
- **`ReaderCore`** has one method per core-owned capability:
  - health;
  - login start (with the request's `Origin` and `Sec-Fetch-Site`), poll, link approval (`approve_link`, with the
    same headers and the client address) and logout;
  - devices, identities, conversations (list and one), read marks, messages, contacts and channels;
  - send attempts (create, idempotent by `client_attempt_id`, and get);
  - the event feed (`read_events(caller, cursor, wait_s)`);
  - lease issue and lease keys.

  Every call carries the `Caller`, and the core decides what that caller sees. Refusals are typed `CoreError`s: `not_found`, `forbidden`, `conflict`, `unavailable`, `invalid`, `gone` and `throttled`.
- **`TokenCore`** has the core's three access-token operations, `mint_token(caller, request)`, `list_tokens(caller)` and `revoke_token(caller, token_id)`, called for a browser session only. Its refusals are `CoreError`s with the contract's code (see [The token routes](#the-token-routes)).

Read answers are cached for at most `lookup_cache_s` (5 s), never past the caller's expiry, never across a revocation the facade has heard of, and only while the revocation feed is up. Only a cookie's answers are cached: a bearer is never cached and never answered from the cache, so every use of an agent token reaches the lookup and the core checks it live, as the access tokens contract requires. An answer is not cached if a revocation arrived while its lookup ran. The cache holds at most `lookup_cache_max` entries (10,000): an insert prunes timed-out entries from the oldest end, then evicts the oldest while full. Logout drops the entry at once.

## Agent tokens

An agent token ([`contracts/access-tokens/v1`](../contracts/access-tokens/v1/README.md)) lets a tool use the API as the Instance Admin who minted it, within the token's areas and its `read` or `write` access. The facade judges none of that: it passes the token to the session lookup, and the core answers and scopes every later call.

- **Where.** Every route that takes a session accepts `Authorization: Bearer <token>` instead of the cookie: the Reader API's session routes, reads, writes and the event stream, and the observation routes, the stream's re-resolution included. The operator's reads (below) take one too. The login routes, `/health` and the token routes do not (the token routes refuse it, below).
- **The header.** The scheme is `Bearer`, in any case, then one or more spaces and one RFC 6750 token (`[A-Za-z0-9._~+/-]+=*`). A header whose scheme is `Bearer` but which is not exactly that, or two `Authorization` headers when one is a bearer, is 401 `unauthenticated` with no lookup. A header of another scheme is not a bearer and is ignored, as before.
- **One credential.** A request that carries both the session cookie and a bearer is refused 401 `unauthenticated` with no lookup and no change to the cookie, so the credential a request acts with is never ambiguous.
- **The lookup** gets the token as `credential`, `credential_kind: agent_token`, the request's Origin and Sec-Fetch-Site as received, and never a CSRF token: a bearer is not an ambient credential, so there is no Origin or CSRF check for it. The answer must be a Caller with `credential: agent_token` (anything else fails closed, 503).
- **Answers.** `unknown`, `expired` and `revoked` are 401 `unauthenticated`; `out_of_scope` (a write with a `read` token) is 403 `forbidden`; `core_unavailable` is 503. A core that finds the token no longer holds (`session_ended`) is 401 too. No answer to a request that presented a bearer sets or clears a cookie.
- **`GET /session`** with a bearer answers the token's Caller: its capabilities (every area outside the token's `forbidden`) and its expiry, `credential: agent_token`, and no `csrf_token`, which the lookup never returns for a token and which a bearer does not need. Reader API draft 20's `Session` requires `csrf_token` exactly when `credential` is absent; the tests check the bearer's and the cookie's answers against it.
- **Sign-out.** `POST /logout` with a bearer is 403 `forbidden`, with the core not asked: a token ends when its minter revokes it, never by a sign-out.
- **The rate limit.** The core counts an agent token's calls per minute. Its 429 `rate_limited` (with `retry_after_s`) reaches the client as 429 `rate_limited`, retryable, with `Retry-After`. Reader API draft 20 declares that 429 on every operation that reads or writes data through the session (all but health, the login operations, `GET /session` and logout), and the facade's status table matches it.
- **Revocation.** A revoked agent token arrives on the revocation feed with its id as `session_ref`. A stream open on it gets `session_revoked` and closes, as a session's does; nothing of it is cached to drop.
- **Logs.** The token is never logged: the facade's log lines name an operation and an exception's class, never a header or a credential (a test captures every log line).

### The operator's reads

Five reads of two other contracts, for a tool that watches a Deployment, in [`operator_reads.py`](src/mecon_reader_backend/operator_reads.py). `create_app(lookup, core, config, operator_reads_core=)` mounts them; without the port they do not exist.

| Route | Operation | Area |
|---|---|---|
| `GET /api/device-management/v1/jobs` (`?device_id=`) | `listJobs` | `fleet` |
| `GET /api/device-management/v1/jobs/{job_id}` | `getJob` | `fleet` |
| `GET /api/device-management/v1/enrolments` | `listEnrolments` | `fleet` |
| `GET /api/device-management/v1/enrolments/{enrolment_id}` | `getEnrolment` | `fleet` |
| `GET /api/admin/v1/status/brokers` | `getBrokerStatus` | `admin` |

- **One area each.** An agent token without the route's area is 403 `forbidden` before the core is asked, and the core checks it again; no other area stands in for it. A browser session has no areas: the core decides what it sees.
- **What is seen** is the core's answer: the account's own jobs, the enrolments it may read, and the broker status for an Instance Admin alone (403 `forbidden` to anyone else).
- **The adapter** ([`http_operator_reads.py`](src/mecon_reader_backend/http_operator_reads.py), `HttpOperatorReads`) uses the core URL and the reader core's service token. Each 200 is checked against the contract's own schema ([`operator_read_schemas.py`](src/mecon_reader_backend/operator_read_schemas.py), generated) before it is passed on; anything else it cannot read is 503 `unavailable`, a core that does not serve the route included (one with no enrolment configured serves no enrolment route).
- **Reads only.** No preview, apply, cancel or enrolment is served here, and no other route of the two contracts. A device's `reachability` and `last_seen` are in the Reader API's `GET /devices`.
### The last log events

`GET /api/admin/v1/events` (`readEvents` of [`contracts/admin-api/v1`](../contracts/admin-api/v1/README.md), served here beside `getBrokerStatus`), in [`admin_events.py`](src/mecon_reader_backend/admin_events.py), answers the newest log events of the core and of this facade as one list, optionally `since` a time, for one `device` or for one `request_id`. Its area is `admin`: an Instance Admin reads it with a session, or with an agent token that has the area and names no fleet.

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "https://reader.example.org/api/admin/v1/events?device=$DEVICE_ID&limit=50"
```

- **What is kept.** Each process keeps its own newest events from info up in memory ([`logring.py`](src/mecon_reader_backend/logring.py), `--log-ring`), and loses them when it restarts. `sources` says for each since when it runs (`started_at`) and from when it still holds every event (`held_from`). A line the configured log level leaves out is not there either.
- **Reading on.** Send the answer's `next_since` as the next `since`: no event is missed or repeated.
- **Without the core.** A session gets the facade's events with the core shown `unavailable`. An agent token gets 503, because only the core knows whether the token names a fleet. [`http_events.py`](src/mecon_reader_backend/http_events.py) reads the core's events and checks every answer.
- **One process.** With several facade or core processes behind one address, an answer holds the events of the ones that answered it.

### The token routes

`POST /api/tokens/v1/tokens` (`mintToken`), `GET /api/tokens/v1/tokens` (`listTokens`) and `POST /api/tokens/v1/tokens/{token_id}/revoke` (`revokeToken`), in [`tokens.py`](src/mecon_reader_backend/tokens.py). `create_app(lookup, core, config, token_core=)` mounts them; without a `TokenCore` they do not exist.

- **A browser session only.** A request with any `Authorization` header, a bearer of any class, known or not, well formed or not, with a session beside it or not, is 403 `token_cannot_mint` before anything else: no session lookup and no core call. Then the session: the cookie, and on the two writes the CSRF token and Origin, checked by the lookup as on every Reader API write (401 `unauthenticated`, 403 `csrf_failed` or `origin_rejected`, 503). The list is a read.
- **Forwarded as sent.** The mint body must be a JSON object of at most 16 KiB (else 422 `invalid_value`, the core not asked); the core judges every member in the contract's order. A token id that is not `tok-` and digits is 404 `not_found` after the session, the answer for a token that does not exist, with the core not asked.
- **The core's answers.** 201 `MintResult`, 200 `TokenList`, 200 `Token`, passed through unchanged. Refusals keep their code: `token_cannot_mint` and `forbidden` (403), `not_found` (404), `invalid_value`, `invalid_expiry` and `fleet_mismatch` (422), `rate_limited` (429, retryable, with `Retry-After`); a session the core finds ended is 401 `unauthenticated` with the cookie cleared; anything else is 503 `unavailable`, retryable. The body is the Reader API's `{code, message, request_id, retryable}`, with a `request_id` of `req-` and digits as this contract writes it.
- **The secret** is in the mint's answer and nowhere else: `Cache-Control: no-store` on every answer, nothing kept or cached, and never logged (a test captures every log line, an exception that holds the secret included).

[`fakes/tokens.py`](src/mecon_reader_backend/fakes/tokens.py) is a fake `TokenCore` over the in-memory world for the facade's tests: the order of checks and the answers the facade relays. It puts each agent token it mints in the world, so the fake lookup resolves it as a bearer and the fake core takes its id as a caller. The contract's full rules (cascades, audit, the binding checked live) are the core's.

## Observations

[`observations.py`](src/mecon_reader_backend/observations.py) mounts `GET /observers`, `GET /snapshot` and `GET /events` (SSE) at `/api/observations/v1/authorized`, in the same app. They share the session resolver, the session cookie and the error body. They are GET only, so there is no CSRF token. `create_app(lookup, core, config, observation_scope=, reception_store=)` mounts them; without both ports the routes do not exist.

- **Access** comes from the resolved session's `capabilities.observations`: `forbidden` is 403 `forbidden` on all three operations, `unavailable` (or a scope or store that cannot answer) is 503 `unavailable`, retryable, and a caller who may observe but sees nothing gets 200 with an empty list or snapshot and a stream of heartbeats only. The grant is read on every request and every stream reconnect (a session answer may come from the 5 s read cache; a revocation drops it at once).
- **Scope** never comes from capabilities and the facade never computes or widens it. `ObservationScope.visible_observers(caller)` is a core call: the observers the caller may see, each with its provenance (`own_fleet`, `shared_fleet`, `approved_public_source`) and how precisely its location may be shown (none: withheld). It is asked again on every request and on every read of an open stream. `ReceptionStore` answers only for the observers it was handed.
- **The store.** [`fakes/observations.py`](src/mecon_reader_backend/fakes/observations.py) is the in-memory adapter for the cases. [`sqlite_receptions.py`](src/mecon_reader_backend/sqlite_receptions.py) reads the processor's SQLite store (`processing/`) on read-only connections: observer ids and reception ids are keyed hashes, the packet correlation id is a keyed hash bound to the caller (never the packet hash), cursors are bound to the caller, `rssi` is rounded and null outside -200..0, `transport` is `mqtt`, `packet_kind` is mapped from the packet type, and no hash, hop count, route type or transmitter position is ever read into a response. Labels and positions come from an `ObserverDirectory` the deployment supplies. There is no real `ObservationScope` yet: only the fake in tests.
- **The stream** sends `id:` = `event_id` and one `ObservationEvent` per `data:` line, the held backlog first, then a heartbeat comment at least every `heartbeat_s` (25 s by default) while idle. `Last-Event-ID` wins over `?cursor=`. A malformed, foreign or out-of-retention cursor is 410 `cursor_expired` before the stream starts. When the session is revoked it sends one `access_revoked` and closes; when a read finds the cursor gone it sends `resync_required` and closes. The control events' ids are never cursors, so resuming from one is a 410.
- List and snapshot answers carry `Cache-Control: no-store`.

## Public map feed

[`public_map.py`](src/mecon_reader_backend/public_map.py) serves the anonymous public map feed ([`contracts/public-map/v1`](../contracts/public-map/v1/openapi.yaml)): `GET /nodes` and `GET /events` under `/api/public/v1`. It is its own Starlette app (`create_public_map_app(PublicMapFeed(store_path, PublicMapConfig(...)))`), separate from the facade: it imports nothing of the facade, has no session or cookie code, never reads a caller's `Authorization` or cookie and never sets one, so a signed-in caller gets exactly the anonymous answer. Its one credential is its own outbound service token for the core's fleet receivers operation, when that is configured (see below). It runs as its own process (see [Running the feed](#running-the-feed)), off unless switched on. It is in production with capture and processing (see the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means)).

It reads the processor's SQLite store (`processing/`) on read-only connections, every read in [`public_map_store.py`](src/mecon_reader_backend/public_map_store.py): the advertisement projection (every advertisement whose signature verified, ranked so the highest is each node's current one), who heard each one, the receptions and their paths. The processor checks the signatures; the feed does not, as the store keeps no unverified advertisement.

- **Catalogue.** A node is listed when its current advertisement carried a position and a public type (`companion`, `repeater`, `room`, `sensor`); the position is not within one degree of (0, 0) on both axes (exactly 1.0 on either axis keeps it); and a reception of that advertisement came through an eligible receiver. Its name is the advertised name, else the first eight characters of its key; `last_heard` is the last eligible reception of that current advertisement, floored to the minute: not of any packet from the node, because only an advertisement identifies its sender, by its signature. A repeater that advertises every few hours but relays all the time shows a `last_heard` hours old. A node is left out while an eligible receiver has heard it send a verified advertisement that did not become current more than 60 s after its current one was first heard (exactly 60 s keeps it): its clock went back, the processor keeps such an advertisement from becoming current for up to an hour, and the current position may be one the node has since withdrawn. The node stays out until a newer advertisement becomes current, so a node that goes quiet after its clock went back stays out indefinitely. Any verified advertisement this store never held, older by the node's clock and heard more than 60 s after the current one, has this effect, including one an attacker kept from before and replays (a replay of one the store holds is the same row and changes nothing). The rule only ever hides a node; it never shows a position. The catalogue is re-read at most every 15 s, and at once when who is eligible changes; a node it no longer lists is announced once as `node_revoked`, and its pulses and every line to it end at once.
- **Events.** A packet is published once its first eligible reception is 3 s old: an `advert` pulse when it is an advertisement of a listed node that became current and was first heard within the last 45 s (a replay of an older one gives none), with a line to each eligible observer that is itself a listed node, and a `relay` pulse for each repeater its flooded 2- or 3-byte path names (a hop names a repeater only when exactly one node in the store has that key prefix and it is a listed repeater; a TRACE packet's path bytes are signal readings and name nothing), with a line between adjacent named hops only. `expires_at` is 45 s after `occurred_at` (the first reception, to the second); a packet whose 45 s are over is never published. Without a cursor the answer is the transmissions still alive. Other packet types give relay pulses only. Line refs and event ids are random; a line ref is reused for the same ordered pair within 45 s of its first use and never extended.
- **Cursors** are `pmc_` and base64url of the issue time and a position in the process's event log, signed with an HMAC key made at random when the process starts. One is accepted for 60 s; an old, forged, re-signed or unknown cursor, one from another process or before a restart, and one behind what the log still holds answer 410 `cursor_expired` with no events.
- **Limits.** At most 200 events per answer, the cursor continuing after the last one carried. Each client address may make 120 requests per 60 s window, both operations together (polling as `poll_after_ms`, 5000, asks is about 14 a minute); past it 429 `throttled` with `Retry-After` in whole seconds. The address is the peer, or `X-Forwarded-For` read from the right past `trusted_proxies`.
- **Headers.** `GET /nodes` is `Cache-Control: public, max-age=30`; everything else is `no-store`. Each body is built field by field from the schema.

**Configuration** (`PublicMapConfig`): `enabled` (the off switch, off by default: off, both operations answer 404 `not_found` whatever the cursor; `PublicMapFeed.enabled` changes it live), `eligibility`, `rate_limit` and `rate_window_s`, `max_events`, `poll_after_ms`, `catalogue_refresh_s`, `trusted_proxies`. `Eligibility` names the receptions that may publish: `sources`, the source names (as the processor's configuration names them) of the sources the instance's owner operates and the third-party feeds the owner approved for publication; `other_fleet_receivers`, the (source, observer key) pairs of receivers that belong to a fleet the owner does not own; and, when the core is asked, `own_fleet_receivers` and `fleeted_receivers`, the observer keys of the receivers in the owner's fleets and in any fleet (a receiver in a fleet then counts only if the fleet is the owner's; a receiver in no fleet counts; a receiver whose observer key is not a 64 hex digit public key cannot be placed and does not count). A reception through any other source, through a receiver either rule excludes, or with no observer key, or an empty one (its fleet cannot be told) never lists a node and never produces a pulse or a line. `PublicMapFeed(..., eligibility=callable)` reads it again at every refresh, and an answer that differs from the one the catalogue was read with re-reads the catalogue at once. The fleet rule is a deny list (a receiver not named counts), so a provider must fail closed: when it cannot read fleet membership it returns `Eligibility()`, with no sources, never the last set it had or a partial one. When the callable raises, the feed does the same: nothing is eligible, everything listed is revoked at that refresh, and only the error's class is logged. The clock and the store path are injected.

The cases in [`contracts/public-map/v1/cases`](../contracts/public-map/v1/cases) are replayed by [`tests/test_public_map_cases.py`](tests/test_public_map_cases.py): the runner writes the world into a temporary processing store with the processor's own `Store` (each advertisement through its `add_advert`, as the processor calls it once a signature verifies), runs the feed on a clock it holds, and checks `absent` and `spans` besides the Reader API runner's expectations. Every case passes. [`tests/test_public_map.py`](tests/test_public_map.py) covers what the cases leave open: a clock set back, a replayed advertisement, one that never became current, a TRACE path, an ambiguous or unknown hop, a direct route, a cursor of another process or behind the log, the default cap, the limit's window and the trusted proxy rule. [`tests/test_public_map_fleet.py`](tests/test_public_map_fleet.py) covers fleet membership asked of the core: who counts, every way the answer fails closed, a 304, a receiver joining another fleet, and the contract's example answers. [`tests/test_public_map_run.py`](tests/test_public_map_run.py) covers the eligibility file (every way it fails closed, a valid file, a reload after an edit or a replacement, a file removed after a good read), the entry point's options and environment variables, the off switch's default, and that running the feed never loads the facade's session, cookie or credential modules.

### Running the feed

```sh
PYTHONPATH=src python -m mecon_reader_backend.public_map --store /var/lib/mecon-processing/processing.sqlite3 \
    --eligibility-file /etc/mecon/eligibility.toml --processing-config /etc/mecon/processing.toml \
    --trusted-proxy 192.0.2.10 --enabled
```

It is its own process, apart from the facade: the package's facade names are imported lazily, so the feed never loads the session, cookie or credential code. It opens the processing store read-only (SQLite `mode=ro`, `query_only`), reads no session, cookie or token, and listens on the loopback address unless `--host` says otherwise. Uvicorn's own `X-Forwarded-For` handling is off: the feed's `--trusted-proxy` rule is the only one.

| Option | Environment | Default |
| --- | --- | --- |
| `--store` | `MECON_PUBLIC_MAP_STORE` | none (required): the processor's SQLite store |
| `--eligibility-file` | `MECON_PUBLIC_MAP_ELIGIBILITY_FILE` | none (required) |
| `--processing-config` | `MECON_PUBLIC_MAP_PROCESSING_CONFIG` | none: source names are then not checked against the processor's |
| `--fleet-receivers-url` | `MECON_PUBLIC_MAP_FLEET_RECEIVERS_URL` | none: only the eligibility file's receiver list applies |
| `--service-token-file` | `MECON_PUBLIC_MAP_SERVICE_TOKEN_FILE` | none (required with `--fleet-receivers-url`) |
| `--host` | `MECON_PUBLIC_MAP_HOST` | 127.0.0.1 |
| `--port` | `MECON_PUBLIC_MAP_PORT` | 8788 |
| `--log-level` (debug, info, warn or error; JSON lines, as the facade's) | `MECON_PUBLIC_MAP_LOG_LEVEL` | info |
| `--trusted-proxy` (repeatable) | `MECON_PUBLIC_MAP_TRUSTED_PROXIES` (comma-separated) | none |
| `--enabled` / `--no-enabled` | `MECON_PUBLIC_MAP_ENABLED` (`1`, `true`, `yes`, `on`; `0`, `false`, `no`, `off` or empty) | off |

An option wins over its variable. A malformed value (an unknown switch spelling, a port that is not a number, a proxy that is not an address or CIDR) stops the process at start.

- **The off switch.** Until `--enabled` (or `MECON_PUBLIC_MAP_ENABLED=true`), both operations answer 404 `not_found` with `Cache-Control: no-store` and publish nothing. `PublicMapConfig()` is off by default too. Switching a real instance's feed on is its owner's decision.
- **The eligibility file** ([`eligibility.example.toml`](eligibility.example.toml), synthetic values) names who may publish: `[eligibility] sources = [...]`, the processing source names the owner operates or approved for publication, and one `[[eligibility.other_fleet_receiver]]` table (`source`, `observer_key`, 64 hex digits) per receiver in a fleet the owner does not own. It is read again at every refresh; the parsed answer is kept while the file's device, inode, size, mtime and ctime stay the same, so an edit, a replacement, a permission change or a removal is noticed at the next refresh. With `--processing-config`, every source name (in `sources` and in each receiver) must be one of that config's `[sources.<name>]`; the config is watched the same way.
- **It fails closed.** A missing or unreadable file, invalid TOML, an unknown key, a value of the wrong type, a missing receiver field, a malformed observer key, a source name the processor would refuse, or (with `--processing-config`) a source name that config does not name, or a processing config that cannot be read, all make nothing eligible: at the next refresh every listed node is revoked (`node_revoked`), and nothing publishes until the file is fixed. A partial or last-known answer is never used. The log carries one line per change of state, with a reason code (`missing`, `unreadable`, `invalid_toml`, `unknown_key`, `missing_key`, `wrong_type`, `bad_observer_key`, `bad_source_name`, `unknown_source`, `processing_config_...`) and the error's class, never the file's contents, its path or the exception's message. A good read logs the number of sources and receivers.
- **Fleet membership from the core.** With `--fleet-receivers-url` and `--service-token-file`, the feed asks the core's `GET /fleet-receivers` ([`contracts/fleet-receivers/v1`](../contracts/fleet-receivers/v1/openapi.yaml)) at every refresh, with a 5 s timeout, for the keys of the receivers in the owner's fleets and in any fleet; the eligibility file still names the sources (and its receiver list still excludes). The token is read again from its mode-600 file at every call and is that operation's own. A timeout, a connection error, any status but 200 or 304, a body not as documented, a set over 10,000 keys or an answer over 2 MiB, an `own` key missing from `fleeted`, a 304 with no answer held, an unreadable or empty token file, or a token file its group or others can read (any of mode 077) makes nothing eligible, as a refused file does, and drops the answer held; only the core's own 304 reuses one. The log carries a reason code (`timeout`, `unreachable`, `status_<n>`, `not_json`, `unknown_key`, `missing_key`, `wrong_type`, `bad_key`, `too_many`, `too_large`, `own_not_fleeted`, `not_modified_without_answer`, `token_unreadable`, `token_empty`, `token_mode`) or the counts, never a key, the token or the answer. No core serves the operation yet; until one does, a feed given its URL publishes nothing.
- **Behind a reverse proxy.** [`deploy/Caddyfile`](../deploy/Caddyfile) has a `handle /api/public/v1/*` block, commented out like the Backend proxy until the feed runs beside it: it proxies to `PUBLIC_MAP_URL`, strips `Cookie` and `Authorization` on the way in and `Set-Cookie` on the way out, and keeps the feed's `Cache-Control`. Caddy replaces `X-Forwarded-For` with the client's address, so start the feed with `--trusted-proxy` set to the address Caddy connects from; the per-address limit then counts clients. Without it every request counts against the proxy's one address.

## HTTP session lookup adapter

[`http_lookup.py`](src/mecon_reader_backend/http_lookup.py) implements the `SessionLookup` port over HTTP, as the session lookup contract describes it: `HttpSessionLookup(base_url, token_file, timeout_s=, feed_silence_s=50)`.

- **The service token** is read from `token_file` (the deployment's mode-600 file) by path, again whenever the file changes, and sent as `Authorization: Bearer` on every request. It is never logged and never shown in a repr. A missing or empty file makes every lookup `core_unavailable` without a request.
- **`resolve`** sends `POST {base}/lookup` with `credential`, `purpose`, `origin` and `sec_fetch_site`, plus `csrf_token` on a write. A value past its schema bound is never sent: an over-long Origin or Sec-Fetch-Site goes as absent, which never accepts what the core would refuse, and an over-long CSRF token is left out (`csrf_failed`). A credential that is empty or longer than 4096 characters is `unknown` without asking.
- **The answer** is mapped by status:
  - 200 is a `Caller` only if it matches the contract's schema exactly: every required member, no extra member (so no scope can slip in), a `user_id` of at most 128 characters, a `csrf_token` (when present) of 16 to 512, and an RFC 3339 `expires_at` with an offset.
  - 403 is a `Denied` only with one of its five reasons and `retryable: false`.
  - Everything else is `core_unavailable`, so the cookie is kept: 503, 401 `service_unauthorized`, any other status, a redirect (never followed), a timeout (`timeout_s` bounds the whole lookup), a refused connection, a body that is not JSON or breaks the schema, or one over 64 KiB.
- **`revocations`** reads `GET {base}/revocations` as server-sent events. It yields `Subscribed` and `Revocation(session_ref, reason)` and skips comment lines (the heartbeat). An item it cannot read is never skipped, since it could be a revocation. It ends, so the resolver counts the feed down, caches nothing and reconnects after `feed_retry_s`, in these cases:
  - no bytes for `feed_silence_s`, heartbeats included;
  - no `subscribed` item within `subscribe_timeout_s` (30 s) of connecting, whatever other bytes arrive (logged as a warning), so caching cannot stay off unnoticed;
  - any status but 200, or a body that is not an event stream;
  - an item it cannot read (not JSON, an unknown `type`, a missing, extra or invalid member) an over-long line, or data lines of one event over 16 KiB together;
  - any transport error.
- **A refused service token** (401 `service_unauthorized`, on a lookup or on the feed) is a configuration fault, not an outage. It is still answered as `core_unavailable`, so the cookie is kept. It is logged at ERROR once when it starts and once when it stops, never once per request. Only a valid answer (a `Caller`, a `Denied`, or `subscribed` on the feed) ends it: a timeout, a 503 or a refused connection shows nothing about the token; a 503 is logged as a warning.
- **`health_state`** is `unknown` until the core first answers, then `ok`, `unavailable` or `service_unauthorized`. `GET /health` reports it as `session_lookup`, a member the Reader API's `Health` schema allows, but only as `unknown`, `ok` or `unavailable`: `/health` is unauthenticated, so a refused token shows there as `unavailable` and is named only in the ERROR log. A lookup without that attribute, such as the fake, adds nothing.
- **Which build answers.** `GET /version`, outside the API's prefix, answers `{"service": "mecon-reader-facade", "version", "commit", "built_at"}` without a session, from `VERSION`, `REVISION` and `BUILT_AT`, which the image build sets (`null` for a run from source). A proxy that forwards only the API does not show it, so `GET /health` also carries `facade_commit`, the same commit, beside `commit`, which is the core's. The start-up output names the build too.
- **The client** is httpx with explicit timeouts. It ignores proxy settings from the environment, because the core is on the deployment's private network, over plain HTTP.

## HTTP core adapter

[`http_core.py`](src/mecon_reader_backend/http_core.py) implements the `ReaderCore` port over HTTP, as the reader-core contract (draft) describes it: `HttpReaderCore(base_url, token_file, timeout_s=5, events_margin_s=5)`.

- **One method, one operation.** Each port method is a `POST {base}/reader/...` with the operation's JSON body: the `caller` reference (`{user_id, session_ref}`, nothing else about the caller) and the arguments. `getHealth` is a `GET`. `base_url` includes any path prefix in front of `/reader/`. A first page sends no `cursor`; `limit` is always sent. Login start and poll carry `client_address`, which the facade derives behind its trusted proxies. An over-long Origin or Sec-Fetch-Site is sent as absent, which never accepts what the core would refuse. A `wait_s` outside 0 to 25 is sent at the nearer bound.
- **The service token** is handled as by the session lookup adapter: read from `token_file` by path, again whenever the file changes, sent as `Authorization: Bearer` on every call, never logged and never in a repr. A missing or empty file answers `core_unavailable` without a request.
- **Timeouts.** `timeout_s` bounds each call. `read_events` is a long poll, so it is bounded by its `wait_s` plus `events_margin_s`.
- **Answers** are checked against the contract's schema for their operation and status before use. [`core_schema.py`](src/mecon_reader_backend/core_schema.py) checks them against a copy of the document's schemas ([`reader_core_schemas.py`](src/mecon_reader_backend/reader_core_schemas.py), written by [`scripts/reader_core_schemas.py`](scripts/reader_core_schemas.py)), so the running facade needs no schema engine. A `pattern` is matched as ECMA-262 means it: `$` only at the end of the value, and `\d` and `\w` ASCII only. A refusal must also carry a code its status declares (for example `session_ended` on a 403, `not_found` on a 404).
- **The mapping** gives the `CoreError`s the fake core raises, so the facade's `call_core` maps both the same way:
  - 403 `session_ended` is `CoreError("forbidden", "session_ended")`, which the facade answers 401 with the cookie cleared, and which closes an open stream after `session_revoked`;
  - 403 `origin_rejected` and `sending_disabled`, 404 `not_found`, 409 `conflict`, 410 `cursor_expired`, 422 `invalid` and `validation_failed`, 429 `rate_limited` and `throttled` (with `retry_after_s`) and 503 `lease_signing_unavailable` keep their code, with the kind from the status;
  - everything else is `core_unavailable` (503 `unavailable`, retryable, cookie kept): 401 `service_unauthorized` (logged at ERROR once when it starts and once when it stops), 503 `core_unavailable`, a status the operation does not declare, a redirect (never followed), a body that is not JSON (nested past the parser's depth included), breaks the schema or is over 8 MiB, a refusal code the status does not declare, a timeout and a connection error;
  - 422 `malformed_request` means the adapter sent a body the contract refuses. That is an adapter bug, never an answer about the caller, so it is logged at ERROR once per operation and answered `core_unavailable`.

  A batch holding a `session_revoked` envelope is `core_unavailable` too: the contract says the core never sends one, and relaying it would sign the user out.
- **An agent token's rate limit.** Reader-core draft 15 declares 429 `rate_limited` (`retryable: true`, `retry_after_s`) on every caller-scoped operation but logout, for an agent token over its per-minute rate. The adapter takes `rate_limited` there, and only retryable, as `CoreError("throttled", "rate_limited")`, with the wait from the body or else the `Retry-After` header; where the operation also has a limit of its own, `throttled` is taken as before. A 429 on logout, health or a login operation other than its own `rate_limited` is `core_unavailable`.

## HTTP token adapter

[`http_tokens.py`](src/mecon_reader_backend/http_tokens.py) implements the `TokenCore` port over HTTP: `HttpTokenCore(base_url, token_file, timeout_s=)`, with the same base URL, service token file, timeout and transport as `HttpReaderCore`.

- **The operations** are `POST {base}/tokens/mint` (`{caller, token}`), `/tokens/list` (`{caller}`) and `/tokens/revoke` (`{caller, token_id}`). `caller` is `{user_id, session_ref}`. `bearer_presented` is never sent, since a request that presents a bearer never reaches the adapter.
- **Answers** are checked by hand before use: the success status only (201 for a mint, 200 otherwise), a `Token` with every member the contract names and no other (so no secret or hash), its class, binding, label, ids, times and revocation consistent, a `device_id` null only after `minter_lost_role` or `fleet_transferred`, and a mint's secret as `mtk_` and 64 lowercase hexadecimal digits. A refusal must be `{code, retryable}` (and `retry_after_s` on a 429) with a code its status carries.
- **The mapping.** 401 `unauthenticated` is `session_ended`; the contract's other refusals keep their code; a 429 takes its wait from the body, else the `Retry-After` header. Everything else is `core_unavailable`: 401 `service_unauthorized` (logged at ERROR once when it starts and once when it stops), 422 `malformed_request` (an adapter bug, logged at ERROR once per operation), 503, an undeclared status, a redirect, a body that breaks the contract, a timeout and a connection error. No log line holds a body.

The core in [`core/`](../core/README.md) does not serve these operations on main yet, so the adapter is proved against scripted answers on a loopback socket, not against a core.

## Fake adapters

[`fakes/`](src/mecon_reader_backend/fakes/) builds an in-memory world from a `worlds.json` description and implements both ports over it: users, fleets, devices, identities, contacts, channels, messages, read marks, the two switches, send attempts, events and their retention, and Ed25519 lease keys that can be rotated and revoked. A lease is signed as `LeaseToken` describes. The fakes exist for the tests, for poking at the API locally and for the [app test endpoint](#app-test-endpoint). They are not an implementation of the core.

## Run

```sh
cd reader-backend
pip install --require-hashes --no-deps -r requirements-dev.lock
python -m pytest -q                 # Reader API, observation, session lookup, reader-core and public map cases, facade, adapter and feed rules, SQLite store, guards
python scripts/mutation.py          # mutants on the facade's own rules (the agent token's bearer path and the token routes included), the observation scope filters, the HTTP lookup, core and token adapters, the fake core's scoping and idempotency and the public map feed (its eligibility file, its fleet membership from the core and its off switch too); every one must be killed
python scripts/mutation.py --all-tests c1   # every mutant runs its whole old selection (default: only the tests that reach its lines, then the old selection if it survives; MUTATION_ALL_TESTS=1 too)
PYTHONPATH=src python -m mecon_reader_backend --world ../contracts/reader-api/v1/cases/worlds.json --port 8787 --origin http://127.0.0.1:8787
python scripts/operator_read_schemas.py  # after a change to contracts/device-management/v1 or contracts/admin-api/v1: the same for the operator's reads
python scripts/reader_core_schemas.py  # after a change to contracts/reader-core/v1/openapi.yaml: the adapter's copy of its schemas
```

The `--world` command serves the synthetic world on the loopback address only. Logins there are approved out of band, so it is for poking at the API by hand.

To run against a core, pass `--core-url` instead of `--world`. The facade then uses `HttpSessionLookup`, `HttpReaderCore` and `HttpTokenCore`, all sending the service token from `--token-file`. With `--world` the token routes are served by the fake token core:

```sh
PYTHONPATH=src python -m mecon_reader_backend --core-url http://core.internal:8080 --token-file /run/secrets/reader-service-token \
    --origin https://reader.example.test --trusted-proxy 172.18.0.2 --host 0.0.0.0
```

| Option | Environment | Default |
| --- | --- | --- |
| `--core-url` | `MECON_READER_CORE_URL` | none |
| `--lookup-url` | `MECON_READER_LOOKUP_URL` | the core URL |
| `--token-file` | `MECON_READER_SERVICE_TOKEN_FILE` | none (required with a core URL) |
| `--core-timeout-s` | `MECON_READER_CORE_TIMEOUT_S` | 5 |
| `--events-margin-s` | `MECON_READER_EVENTS_MARGIN_S` | 5 |
| `--lookup-timeout-s` | `MECON_READER_LOOKUP_TIMEOUT_S` | 2 |
| `--host` | `MECON_READER_HOST` | 127.0.0.1 |
| `--origin` | `MECON_READER_ORIGIN` | http://127.0.0.1:8787 |
| `--log-level` | `MECON_READER_LOG_LEVEL` | info |
| `--log-ring` (how many of the facade's last log events are kept in memory, 1 to 20000) | `MECON_READER_LOG_RING` | 2000 |

`--world` wins over `MECON_READER_CORE_URL` when both are set.

**The log** is one JSON object per line on stderr: `ts`, `level`, `logger` and `msg`, then the fields of the event, such as `operation`, `status` or `error`. `--log-level` (debug, info, warn or error) sets the lowest level of the facade's own lines; the HTTP client and other libraries write from `warn` up whatever it is. A field named like a credential is written as `<refused>`. A usage error at start is plain text.

**The access line.** Every request writes one `info` line when its answer ends (a stream's when the stream does): `method`, `route`, `status`, `duration_ms`, `account` and `request_id`. `route` is the route's template (`/api/reader/v1/conversations/{conversation_id}`), `null` when none matched; `status` is `null` when no answer was started; `account` is the signed-in user's id, `null` without one. The path, the query string, the bodies and every other header are never in it, and uvicorn's own access log, which holds the query string, is off.

**The request id** is the request's `X-Request-Id` when it is a UUID, byte for byte, else a UUID the facade makes. Every response carries it, an error body's `request_id` is the same value, and every call the facade makes to the core for the request sends it on, so one search finds the request in both logs. It is the client's choice and not unique: search for it, never key a record on it. One exception: the access-token routes' error bodies keep the form their own contract pins (`req-` and digits); their header and access line carry the request's id. A background call (the revocation feed) sends none.

The facade's own bounds on a lookup and a core call are set just above the adapters', so an adapter's timeout answers first.

On SIGTERM the facade takes no new connection and gives open responses 8 s to finish. That is longer than a session lookup and a core call at their default bounds, and shorter than the 10 s a container gets by default. An event stream still open then is cut, and its client resumes with `Last-Event-ID`.

## App test endpoint

[`app_test/`](src/mecon_reader_backend/app_test/) runs the facade as a hosted test endpoint for the native app: `python -m mecon_reader_backend.app_test --origin https://<test name>` starts the stub session lookup and the stub reader core ([`fakes/stubs.py`](src/mecon_reader_backend/fakes/stubs.py), the same stubs the tests run) on one loopback port over a synthetic world ([`app_test/world.json`](src/mecon_reader_backend/app_test/world.json)), and the facade in front of them with both HTTP adapters, on `--host` and `--port` (127.0.0.1:8787). The service token between them is made at random on each start, written to a mode-600 file in a private temporary directory, never printed and removed at exit. Sign-in approves itself: a world account's request after `--approve-after-s` (3), a reserved address's request expires after `--expire-after-s` (30) or is approved and confirmed elsewhere at once (every poll reads `delivered`, never with a session), and any other address reads `pending`, then `expired` after `--login-lifetime-s` (900). `python -m mecon_reader_backend.app_test ctl <command>` sends an operator command (approve, read a request's confirmation code, end an account's sessions, a capability switch, the core switch, status) over a unix socket (`--control-socket`, mode 600). Every option also reads a `MECON_APP_TEST_...` variable (`--help`). The image, the compose example, the world's addresses, the operator commands and removal are in [docs/RUNBOOK_APP_TEST.md](../docs/RUNBOOK_APP_TEST.md). [`tests/test_app_test.py`](tests/test_app_test.py) covers the sign-in rules, the world, the operator commands and socket, and runs [`scripts/app_test_replay.py`](scripts/app_test_replay.py) against the endpoint in process; CI runs the same replay against the built image.

## Facade interop harness

[`tests/facade_interop.py`](tests/facade_interop.py) replays every Reader API case through the facade as it would run in front of a real core. The facade runs with `HttpSessionLookup` and `HttpReaderCore`, pointed at a core by URL and sending the service token from a file. It is served on a loopback socket, and every request, event streams included, goes over that socket as real HTTP. The clients keep the browser's `https://` origin, so the `Secure` session cookie behaves as it does in a browser.

The core owns the world, so a **driver** on the core's side seeds each case's world and performs its runner actions: sign in, approve a login, capture a login link's or a sign-in link's token, set a switch, take an events checkpoint, age out events, rotate or revoke lease keys, end a session, and take the session authority down or up. A driver raises `NotApplicable` for an action its core cannot express, and the case is then reported as not applicable, never as passed. After `end-session` the harness waits 0.3 s by default, because the revocation reaches the facade over the core's feed and not in the action's call.

- **`StubDriver`** serves the contracts from the stub cores over the fake world, on loopback sockets. CI runs every case through it as its own step (`pytest -m interop`). Each verdict must equal the in-process replay's: every other case passes, the not-applicable cases are not applicable, and each listed expected failure fails at the same step with the same unmet expectation as in process. The comparison masks only the ids and times each run makes afresh, so a harness fault (a lost cookie, a broken stream read, a refused connection) can't hide behind an expected failure. Self-tests show that a core that breaks a case is reported with the first unmet expectation, and that both adapters carry the service token. The mutation check leaves these items out because they are slow; the in-process replay covers the same rules.
- **A driver for a real core** is written on that core's side, where its test hooks are, and loaded by name. Its URL and token file are environment values, never committed:

```sh
PYTHONPATH=src python tests/facade_interop.py --driver some_module:make_driver --report report.jsonl
```

The report has one JSON line per case and a summary line last. A line is `pass`, `not_applicable` with the reason, or `fail` with the first unmet expectation (`detail`, and `first_failure`: its first line with ids and times masked). The command exits 1 when any case fails, and an unknown `--case` id is refused. `--stream-bound-s` (default 3) and `--revocation-settle-s` (default 0.3) give a slower core more time. A stream read counts as caught up at its first heartbeat, so set the stream bound above the core's heartbeat interval, or every stream read waits out the bound. In `first_failure`, ids are recognised as a 2–4 letter prefix and a tail containing a digit; error codes and field names are kept. A core whose ids have letter-only tails or no prefix leaves them unmasked, so its expected failures can differ from the in-process run by id alone: widen the mask for that driver. The report judges nothing against a list: every difference is for a person to read and to file or explain.

- **The public core** (`core/`) has its driver in [`core/tests/interop_driver.py`](../core/tests/interop_driver.py). It runs the core in process on a loopback socket for each case, with a temporary data directory and a made-up service token, seeds the world as the core holds it (the users as invited and active accounts, an Instance Admin's flag, each fleet with its owner and members, each Companion a user holds registered and assigned to them), and maps `sign-in`, `approve-login` (answering the code the link's page would show), `invite-link`, `login-link`, `sign-in-link`, `unissued-request-id`, `end-session`, `age-out-events`, `session-authority-down`/`-up`, `events-checkpoint` and the switch `endpoint_discovery`. A switch set to the only state this core has, because it does not serve what the switch turns on (`web_push` off, for example), changes nothing and the case runs; every other action is reported not applicable, except `agent-token`, which the harness performs itself for a driver without an `agent_token` hook: it signs the user in and mints the token through the facade's token routes, which reach the core through `HttpTokenCore`. [`tests/test_core_interop.py`](tests/test_core_interop.py), in the `pytest -m interop` step, runs every Reader API case through it. A case passes, or it is listed in [`tests/core_interop_expected.json`](tests/core_interop_expected.json) with its first unmet expectation (step and operation), or with the hook the driver lacks when it is not applicable. `WHY` in the test gives the reason for each listed outcome, with the Issue that would serve it. A new failure, a listed case that passes, or a listed case that fails elsewhere fails the test. Of the 375 cases, 130 pass, 212 fail as listed and 33 are not applicable. It also replays the reader-core cases the core serves raw against it, through the same driver (`core_replay.DriverReplay`, which maps `issue-session`, `user-id`, `end-session`, `expire-session`, `core-degraded`/`-recovered`, `age-out-events`, `reassign-device`, `device-status` and `set-switch`): `reads-01`, `reads-11`, `transport-04`, `transport-05`, `transport-07`, `events-03`, `events-04`, `events-05`, `events-07`, `events-08`, `events-09` and the 13 endpoint-discovery cases `discovery-01` to `discovery-13` must each pass. For those, `core-degraded` also takes the discovery service down (its catalogue and identity answers read no session), so a degraded core answers them 503 `core_unavailable` after the service token. Any other outcome fails the test. It also runs agent tokens end to end: an Instance Admin signs in, mints an agent token through `POST /api/tokens/v1/tokens`, reads `GET /devices` and `GET /session` with it as a bearer (no cookie, no CSRF token, the same user), is refused 403 `token_cannot_mint` when the bearer asks for the token list, lists and revokes it with her session, and the next bearer read is 401 `unauthenticated` while her session still reads. [`tests/test_core_isolation.py`](tests/test_core_isolation.py), in the same step, runs the isolation suite through the facade against the core in a two-fleet world (an Instance Admin, both Fleet Owners, a member who holds nothing, device users and a stranger), with the driver's `reassign_device`, `device_status` and `disable_account`: `GET /devices` lists each caller's own devices only, before and after a reassignment and with an older cursor; `GET /events` gives a device's status to its assignee only; a reassignment with both assignees' streams open tells each once within 2 s and nothing of the device reaches the former holder afterwards, a reconnect with her older `Last-Event-ID` included, while the new holder reconnecting from below a status of the former holder's period gets none of it; disabling an account with a stream open ends it with `session_revoked`. Its mutants (`is1` to `is3`: a cached caller served for another credential, `Last-Event-ID` ignored, frames without ids) run only that file, with `-m interop`. By hand:

```sh
PYTHONPATH=../core/src:../core/tests python tests/facade_interop.py --driver interop_driver:make_driver --report core.jsonl --case session-01
```

A pull request that serves more of the contract writes the list anew, and its diff shows which cases moved; read it, since a case that got worse is in it too:

```sh
PYTHONPATH=../core/src:../core/tests python tests/facade_interop.py --driver interop_driver:make_driver --report core.jsonl --revocation-settle-s 2 --expected tests/core_interop_expected.json
```

### Observation interop harness

[`tests/observation_interop.py`](tests/observation_interop.py) replays the 14 observation cases over a real socket against any server that serves `observations/v1`. Its driver seeds each case's world and performs the actions: `sign-in`, `end-session`, `add-reception` and `age-out-events`. It is meant to compare the facade with a reference implementation side by side. The facade has no HTTP adapter for `ObservationScope`, so it can't be pointed at a core for observations.

Observer ids are keyed per caller and cursors are opaque, so their values never match across two implementations. What can be compared is each case's verdict and, for a failed case, its first failure: the step and the unmet expectation, with fresh ids and times masked. The cases check scoping, id forms and cursor behaviour themselves. `--compare LEFT RIGHT` lists every case whose verdict or first failure differs, and exits 1 if there is any. Both reports must cover exactly the published cases; an empty, filtered or damaged report is refused (exit 2) rather than read as agreement. An unknown `--case` id is refused, a run with a failure exits 1, and the harness waits `--revocation-settle-s` (0.3 s by default) after `end-session`, as the Reader API harness does.

- **`FacadeDriver`** serves the facade's observation routes over the fake scope and store on a loopback socket. CI runs every case through it, and all 14 must pass. Self-tests break one rule at a time (through the driver's `prepare` hook) and require the case that guards it to fail at the expected step with the expected unmet expectation, and a comparison of full reports to list that case:
  - a scope that leaks another fleet's observers (`observations-02`);
  - observer ids that are not keyed per caller (`observations-12`);
  - cursors that never leave retention (`observations-08`).
- **A reference implementation's driver** is written on that side and loaded with `--driver module:factory`. The server under test is reached with the synthetic origin `https://reader.example.test` as Host and Origin, so a throwaway stack is configured with that origin.

```sh
PYTHONPATH=src python tests/observation_interop.py --driver facade --report facade.jsonl
PYTHONPATH=src python tests/observation_interop.py --driver some_module:make_driver --report reference.jsonl
PYTHONPATH=src python tests/observation_interop.py --compare facade.jsonl reference.jsonl
```

No run against a reference implementation has been done yet.

## What CI proves, and what it does not

The `reader-backend` workflow replays every published case from `contracts/reader-api/v1/cases`, `contracts/observations/v1/cases` and `contracts/public-map/v1/cases`, read in place and never copied, against this app with the fake adapters, and the public map cases against the feed's own app over a temporary processing store (one runner, parameterised by contract). One pytest item runs per case id. A case whose action the implementation cannot express would be skipped as not applicable; none is. The workflow also runs:

- unit tests of the facade's own rules;
- guard tests: the case count equals the files, every operation is exercised, every world action is mapped, and the routes and declared statuses match the OpenAPI;
- a cross-check of the hand-written validators against the OpenAPI schemas;
- a self-test showing that the runner fails a case whose expectation is not met;
- the facade interop harness against the stub cores, as its own step (above), and the observation interop harness against the facade;
- the app test endpoint's image, run read-only with no capabilities, and the replay of its guarantees over HTTP (in the `test` job);
- the mutation check.

It also replays every session lookup case from `contracts/session-lookup/v1/cases`, read in place, on two targets. One pytest item runs per case and target. A case that does not apply is skipped with its reason, never counted as passed, and a guard fails if a case is skipped without being listed or listed and then run.

- **`http`**: a stub core ([`fakes/stubs.py`](src/mecon_reader_backend/fakes/stubs.py), `StubCore`) on a loopback socket, which serves the contract over the fake world. Each request is sent raw, as the case writes it, and the answer is checked against the case. Each lookup is then sent through `HttpSessionLookup`, which must send exactly the case's body with the service token and map the answer to the same meaning. With an absent or wrong token, the adapter must answer `core_unavailable` and its feed must end with no item. All 26 cases run here.
- **`fake`**: `FakeSessionLookup` called directly, so the fake the facade's own tests use is known to follow the contract. The three service token cases are not applicable, because the fake has no HTTP surface.

It replays every reader-core case from `contracts/reader-core/v1/cases` the same way, on two targets, in [`tests/test_core_cases.py`](tests/test_core_cases.py):

- **`http`**: a stub core ([`fakes/stubs.py`](src/mecon_reader_backend/fakes/stubs.py), `StubReaderCore`) on a loopback socket, which serves every operation over `FakeReaderCore` in the contract's order of checks (service token, request schema, then the fake's answer). Each request is sent raw, as the case writes it, and the answer is checked against the case. All 57 cases run here.
- **`fake`**: `FakeReaderCore` called directly with the case's arguments and its answer turned into the contract's status and body. The cases about the service token (3) and about a body that breaks the request schema (3) are not applicable, because the fake is a Python port; the other 51 run.
- **`adapter`** ([`tests/test_http_core.py`](tests/test_http_core.py)): the `http` target, and then each request again through `HttpReaderCore` against the same stub, from the world as it was before the raw request. The adapter must send exactly the case's body with the service token, and its answer, turned back into the contract's status and body, must meet the same expectation. With an absent or wrong token it must answer `core_unavailable`, and with an absent one send nothing. A request whose body breaks the request schema is sent raw only, because the port takes typed arguments. All 57 cases run here.

The fake core re-checks the caller reference on every call, as the contract requires: a `Caller` whose session is revoked, expired or another user's gets `CoreError("forbidden", "session_ended")`. The facade answers that as a session that no longer resolves (401, cookie cleared), and an open event stream sends `session_revoked` and closes. The fake answers a send to a foreign or missing identity, or an out-of-scope target, with one `not_found`; the facade answers that 403 `forbidden` (`POST /send-attempts` declares no 404). The core's login calls carry `client_address`: the connection's peer, unless the peer is in `FacadeConfig.trusted_proxies` (addresses or CIDRs, default none), when `X-Forwarded-For` is read from the right past trusted proxies. A core's 429 `rate_limited` reaches the browser as the ordinary 202 on login start and `pending` on a poll. The facade caps each user's concurrent `GET /events` streams at `max_streams_per_user` (5): when the user opens one more, the facade ends that user's oldest stream, cleanly and with no frame, so the newest wins and nothing is refused.

[`tests/test_bearer.py`](tests/test_bearer.py) covers the agent token as a bearer: what reaches the lookup (the kind, the Origin, no CSRF token), each denial and `out_of_scope` with no cookie set or cleared, a core that finds the token ended, both credentials at once, malformed headers, the scheme's case, the cache that never holds or serves a bearer (a cookie value presented as a bearer and the reverse included), a Caller of the other kind, the stream closed by the token's revocation and left open by another's, `GET /session`, sign-out, the rate limit, the observation routes and their stream, and that the token is never logged. [`tests/test_tokens.py`](tests/test_tokens.py) covers the token routes: the whole path (mint, use, list, revoke, refused), a presented token refused before the lookup and the core on all three routes with and without a session, the session and CSRF checks, the core's refusals, bodies and ids refused before the core, another person's token, the rate limit, an ended session, an outage, the routes and statuses against the document, the secret never logged; and the HTTP token adapter (paths, bodies, the token, every refusal, answers that break the contract, the contract's own records and refused documents, the refused service token, `malformed_request`, a stall, a redirect, the facade over it, the entry point) and the reader-core adapter's `rate_limited`.

The core adapter's own tests ([`tests/test_http_core.py`](tests/test_http_core.py)) cover:

- every operation's method, path, body and token header;
- every declared refusal and its `CoreError`, refusal codes a status does not carry, `malformed_request` logged once per operation, and `retry_after_s` kept;
- 2xx bodies that break the schema, an undeclared status, a redirect, an oversized answer and a `session_revoked` envelope in a batch;
- a missing, empty or refused token (ERROR once per change), and a token file that changes;
- a core that stalls past the call timeout, and `read_events` bounded by `wait_s` plus the margin;
- the facade over the adapter: a page, a login over the limit answered with the ordinary 202, an outage as 503 with the cookie kept, and a session the core finds ended as 401 with the cookie cleared;
- the copy of the schemas against the document, and the schema check against a real JSON Schema validator on every fixture and broken variants of them;
- the run command wiring both HTTP adapters.

The adapter's own tests ([`tests/test_http_lookup.py`](tests/test_http_lookup.py)) cover:

- every status;
- malformed, oversized and schema-breaking bodies, with the hand-written `Caller` and `Denied` checks cross-checked against the document;
- a redirect, a timeout and a refused connection;
- the request body and the token header, a token file that changes, and no token;
- the feed: comments, unreadable items (unknown types included, cross-checked against `RevocationItem`), split frames, silence past the bound, heartbeats that keep it up, no `subscribed` within its bound and the resolver resubscribing, every non-200 status, malformed items, and the resolver marking it down;
- the refused-token state: ERROR once per change, and `session_lookup` in the health output, which never names a refused token;
- that neither the token nor the cookie value appears in the logs.

This proves the adapters against stubs that serve their contracts, not against a real core. No real core has served these cases to these adapters, so CI does not prove an adapter and a core agree on anything the cases leave open, and it does not prove the adapters' behaviour under real network faults beyond a loopback socket.

The observation cases do not cover a stream's `access_revoked` while open, `resync_required`, the heartbeat or the freshness states; this package's own tests do, but the cases do not pin them for another implementation.

It does **not** prove isolation. The isolation cases (another fleet's devices, contacts, channels, conversations, attempts and events) pass here only because the fake core scopes correctly, and the facade does no scoping at all. The real proof is the core passing the same cases, and later this facade passing them on real adapters. CI also does not prove:

- rate limiting (the public map feed's own per-address limit aside);
- that the public map feed agrees with the processor's decoding of real advertisements: its cases write the projection through the store, past the processor's decoding and signature check, as their keys are made up;
- the login mail;
- any real session store;
- anything about deployment.
