# Proxy contract v1 (draft)

The versioned interface of the stateless web Proxy: how a Local Backend registers with it over an outbound tunnel, how a public request is routed and forwarded, what it must refuse, and what it must never keep. Version `1.0.0-draft.2`.

**Draft, interface only.** No Proxy implementation exists in this repository, and the tunnel's wire protocol is deliberately not chosen: this contract says what a registration, a forwarded request, a stream and a refusal must be, not how they are framed. The cases are synthetic and run against a fake Proxy and a fake Backend tunnel, never a real one. Hosting feasibility is not measured (see below).

| File | What it is |
| --- | --- |
| `contract.json` | The contract: trust boundaries, public side, tunnel, registration and its refusals, routing, forwarding, upload, streaming, limits, reconnect, persistence, logging, the numbered rules the cases exercise, and the open items. |
| `contract.schema.json` | JSON Schema for `contract.json`. |
| `routes.json` | The public route allowlist, and the internal routes that are never forwarded. |
| `routes.schema.json` | JSON Schema for `routes.json`. |
| `fixtures/world.json` | The made-up world the cases run in: two Deployments, their credentials, the synthetic limit values and the markers that must never reach a log. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/registration.json` | 12 cases: registration, authentication, binding, rotation and revocation. |
| `cases/routing.json` | 14 cases: TLS, the allowlist, internal routes, normalization, host binding, cross-tenant routing. |
| `cases/forwarding.json` | 8 cases: headers, limits, no retry, no queue, upload acknowledgement, no persistence and a closed log. |
| `cases/streaming.json` | 6 cases: event streams, backpressure, tunnel loss, stream bounds, reconnect backoff. |

40 cases in all. Every name, handle, address and marker is made up. A credential handle names a credential the fake knows and is not a secret.

## What the Proxy is

A cloud component with no accounts, sessions, database or application authority. A Local Backend opens an outbound, authenticated tunnel to it over standard HTTPS on port 443, so the site opens no inbound port, and the Proxy carries public requests down that tunnel. Stateless means no durable application data and no durable queue: the live tunnel table, in-flight state and stream buffers are transient and lost on restart, and a replaced Proxy is simply registered again.

The broker and the tunnel are two trust boundaries with separate credentials. A broker login is refused as a tunnel credential.

**HTTPS termination.** The Proxy terminates standard HTTPS for the public routes, so its operator can see the traffic it terminates. That is accepted for the initial design and is not hidden: the mitigations are minimization, no persistence, no payload, query, header or credential logging, the allowlist, and the Backend's own authentication. An end-to-end opaque alternative is not a prerequisite and is not specified.

## Registration

A registration presents a scoped pairing credential (issued for one Deployment, optionally one instance, with the public names it may bind and an expiry) and claims a Deployment, an instance, public names and the contract versions it speaks, over TLS 1.2 or later.

| Refusal | Status | When |
| --- | --- | --- |
| `unauthenticated` | 401 | no credential |
| `credential_invalid` | 401 | unknown, expired, revoked, or not a tunnel credential (a broker login) |
| `deployment_mismatch` | 403 | the claimed Deployment is not the credential's |
| `instance_mismatch` | 403 | the credential names an instance and another is claimed |
| `name_not_granted` | 403 | a claimed public name is not granted |
| `name_in_use` | 409 | a granted name is held by a live tunnel of another Deployment (route hijack) |
| `instance_in_use` | 409 | a live tunnel exists for the same instance, including one not yet seen dead after a crash |
| `unsupported_version` | 426 | no common contract version |
| `rate_limited` | 429 | too many refused registrations from one source |

Plaintext, or TLS below 1.2, is not an HTTP refusal: the handshake fails, so there is no status to assert, and nothing is registered or forwarded.

**After a crash or a release swap.** The old tunnel may not yet be seen dead. Until it is (closed by the peer, found failing when a request is sent into it, or silent for the liveness time, so at most that long) a registration of the same instance is refused with 409 and public requests are not served by the replacement: the request that finds the old tunnel dead gets `502 outcome_unknown`, and every request after it gets `503 upstream_unavailable` until the replacement registers. The Proxy refuses where an MQTT broker takes over a session because a tunnel carries in-flight requests, which must never be split across two Backends, whereas an MQTT session is designed to be taken over.

A tunnel is closed when its credential expires or is revoked, and when it is silent for the liveness time. A rotated credential for the same Deployment is valid beside the old one; an instance re-registers with the new credential after its old tunnel has ended.

## Routing

A request is routed by the public name it asks for, to a live tunnel of the Deployment that bound that name, and to exactly one of them. Nothing in a request (a header, path, query or cookie) selects a Deployment or an instance. The Proxy never retries a request and never queues one: with no live tunnel the answer is `503 upstream_unavailable` at once, and a tunnel lost after a request was sent gives `502 outcome_unknown`.

Before the allowlist is consulted, a target is refused with `400 bad_path` if it has a dot segment, an empty segment, a backslash, a control character, a fragment, or a percent-encoded slash, backslash, dot or NUL in any letter case; an absolute-form target is `400 bad_request`; a server name that differs from the Host name is `421 misdirected`. The Proxy removes `Forwarded`, `X-Forwarded-*`, `X-Original-URL`, `X-Rewrite-URL`, `X-Mecon-*` and hop-by-hop headers from a client request and sets `X-Forwarded-Proto`, `X-Forwarded-For` and `X-Forwarded-Host` itself. Cookie, authorization, x-api-key, origin, CSRF, cursor and idempotency headers pass unchanged, and a `Set-Cookie` comes back unchanged: authentication, CSRF and Origin checks stay at the Backend.

## Public route allowlist

By public path and method, never by excluding a prefix. Each entry below is checked against the OpenAPI document of its contract: the allowlist is exactly that document's operations.

| Method and path | Contract | Kind |
| --- | --- | --- |
| `GET /api/reader/v1/health` | reader-api/v1 | rest |
| `POST /api/reader/v1/login` | reader-api/v1 | rest |
| `GET /api/reader/v1/login/link` | reader-api/v1 | rest |
| `POST /api/reader/v1/login/link` | reader-api/v1 | rest |
| `GET /api/reader/v1/login/link/script.js` | reader-api/v1 | rest |
| `GET /api/reader/v1/login/{request_id}` | reader-api/v1 | rest |
| `POST /api/reader/v1/login/{request_id}/confirm` | reader-api/v1 | rest |
| `GET /api/reader/v1/session` | reader-api/v1 | rest |
| `POST /api/reader/v1/logout` | reader-api/v1 | rest |
| `GET /api/reader/v1/devices` | reader-api/v1 | rest |
| `GET /api/reader/v1/identities` | reader-api/v1 | rest |
| `GET /api/reader/v1/conversations` | reader-api/v1 | rest |
| `GET /api/reader/v1/conversations/{conversation_id}` | reader-api/v1 | rest |
| `POST /api/reader/v1/conversations/{conversation_id}/read` | reader-api/v1 | rest |
| `GET /api/reader/v1/conversations/{conversation_id}/messages` | reader-api/v1 | rest |
| `GET /api/reader/v1/contacts` | reader-api/v1 | rest |
| `GET /api/reader/v1/channels` | reader-api/v1 | rest |
| `POST /api/reader/v1/send-attempts` | reader-api/v1 | rest |
| `GET /api/reader/v1/send-attempts/{attempt_id}` | reader-api/v1 | rest |
| `GET /api/reader/v1/events` | reader-api/v1 | sse |
| `POST /api/reader/v1/leases` | reader-api/v1 | rest |
| `GET /api/reader/v1/leases/keys` | reader-api/v1 | rest |
| `GET /api/observations/v1/authorized/observers` | observations/v1 | rest |
| `GET /api/observations/v1/authorized/snapshot` | observations/v1 | rest |
| `GET /api/observations/v1/authorized/events` | observations/v1 | sse |
| `GET /api/public/v1/nodes` | public-map/v1 | rest |
| `GET /api/public/v1/events` | public-map/v1 | rest |
| `POST /api/coverage/v1/observations` | coverage-ingestion/v1 | upload |
| `POST /api/coverage/v1/forward/meshmapper` | coverage-ingestion/v1 | upload |

The two coverage routes are the upload routes of [`coverage-ingestion/v1`](../../../coverage-ingestion/v1/README.md). The compatibility route is called by an unmodified third-party app that can send only an `X-API-Key` header, so that header passes unchanged like `Authorization`, and it is never logged. The same contract's federation catch-up route is internal to a Deployment's peers and is **never** forwarded.

**Never forwarded:** the session lookup and reader-core routes (internal calls on a deployment's private network, gated by a service token), and every internal management route. They are refused with `404 not_found` like any path outside the allowlist. `routes.json` lists the internal operations only so the validator can prove the allowlist never matches one and the cases refuse each; the Proxy cannot rely on that list, because the deployer chooses the internal base path.

## Limits

Every limit exists and is configuration: `max_header_bytes`, `max_rest_body_bytes`, `max_upload_body_bytes`, `max_concurrent_requests`, `max_streams`, `stream_buffer_bytes`, `slow_consumer_s`, `upstream_timeout_s`, `tunnel_liveness_s`, `registration_failures_per_minute`, `revocation_close_s`. This draft chooses no values; the cases use the synthetic values in `fixtures/world.json`. A body over the bound is `413` and not forwarded: refused before anything is sent when its length is declared, and when it is not declared the Proxy stops at the bound, cancels the request towards the Backend and answers 413. A header block over the bound is `431`. A concurrency or stream bound reached is `503 overloaded` with a retry hint, per Deployment.

## Upload acknowledgement

The Proxy answers an upload with success only by passing on the Backend's own success, which the Backend gives only after durable acceptance. The Proxy keeps nothing to retry. A loss or timeout after the body was sent is `502 outcome_unknown` or `504 upstream_timeout`; the uploader retries with the same observation identifiers, which the Backend de-duplicates. A 2xx answer is always the Backend's.

## Streams

Event streams pass frames in order, with the cursor header and query unchanged, and are never reordered, merged or invented. Each stream has a bounded buffer: when it is full the Proxy stops taking data from the tunnel for that stream, and if the client stays unable to read for the slow-consumer time the Proxy closes that stream. It never drops a frame and carries on. Losing the tunnel ends its streams; the client reconnects with its cursor.

A Backend reconnects with a delay that starts at a base, doubles up to a cap and is jittered between half and all of it.

## Persistence and logging

No database, no queue, no file of application data. Log lines carry only `event`, `deployment_id`, `instance_id`, `route_id`, `status`, `request_bytes`, `response_bytes`, `duration_ms` and `reason`: never a path or query, a header, a cookie, a credential, a body or a client address.

## Cases and the fake harness

`proxy-reference.mjs` is a fake Proxy with a fake Backend tunnel, in memory and deterministic, with a clock the cases advance. `validate-proxy.mjs` replays every case against it, and after every step checks invariants that hold for any conforming Proxy: a 2xx answer is the Backend's, a refused request was not forwarded, a request reached only a tunnel of its own Deployment, no routing header reached the Backend, nothing durable was written, and no log line has a field outside the contract or contains a marker. A future implementation replays the same case files through its own adapter; the step verbs (`register`, `request`, `advance`, `heartbeat`, `drop`, `revoke`, `upstream`, `hold`, `stream_emit`, `stream_read`, `backoff`, `check`) are defined by what the fake does, and the expectations are the contract.

The validator refuses a case that could pass without proving anything: a step that asserts nothing; a log or persistence case that sends no marker or checks no non-empty log; a body-limit case with no body exactly at the bound that passes; a refusal case with no check that nothing reached the Backend. Every rule, every refusal code, every allowlisted route and every internal route must be exercised by a case.

The negative security cases are: internal routes refused (every session lookup and reader-core operation, and internal paths under other prefixes); cross-tenant routing refused (a name another Deployment's tunnel claims, a client header naming another Deployment, a dropped tunnel not served by another's); an unauthenticated registration refused, and the other registration refusals; an oversized body and header refused; and route hijack attempts (a claimed name, a second registration of a live instance, a broker login as a tunnel credential, absolute-form targets, traversal and encoding tricks, mismatched server name and Host).

## Provider feasibility evidence: not yet measured

Nothing below has been measured. No provider is claimed to work, none is mandatory, and no number here is a result. Each item says what has to be measured and how; the answer for a provider is recorded with the provider, version, date and the raw output.

| What | How to measure | Result |
| --- | --- | --- |
| Longest tunnel and SSE connection a tier keeps open | Hold an idle tunnel and an SSE stream with a keepalive; record when the provider ends each and with what signal | not yet measured |
| Idle shutdown or sleep of the service | Leave the service with no traffic for increasing periods; time the first request and the tunnel after each | not yet measured |
| Port 443 carrying a WebSocket or HTTP tunnel and secure WebSocket MQTT at once | Open both through the provider's edge; check upgrade success and the subprotocol | not yet measured |
| MQTT over TCP with TLS (8883) on the tier | Connect a client with a verified certificate; if the tier exposes only HTTP, record that | not yet measured |
| Request, header and body limits at the provider edge | Send bodies and header blocks around the Proxy's configured bounds; record the status the edge returns | not yet measured |
| Per-service connection and memory limits | Open tunnels and streams until refusal; record memory per stream and the count at refusal | not yet measured |
| Multi-instance routing | Run two Proxy instances; check whether a request reaches the instance that holds the Deployment's tunnel, and what the contract's stateless rule forces (for example single instance, or routing by name at the edge) | not yet measured |
| Restart and redeploy behaviour | Redeploy under load; record dropped tunnels and streams and the time for Backends to re-register | not yet measured |
| Certificate issuance and renewal for the public name | Record how the tier issues and renews it, and any limit | not yet measured |
| Cost at the lowest tier for N tunnels and a stated traffic pattern | Run the pattern for a billing period and record the invoice lines | not yet measured |

## Open items

Left for a decision, listed in `contract.json`:

- The tunnel wire protocol and framing, including flow control and keepalive.
- The numeric limits and timeouts beyond the synthetic values in the cases.
- The takeover policy when a Backend re-registers an instance whose old tunnel is not yet detected as dead: this draft refuses until the old one ends.
- How a request is spread over several live instances of one Deployment.
- What a plaintext or old-TLS client sees (a failed handshake, or a redirect on a separate plain port): no application-layer status is asserted by this draft.
- How a scoped pairing credential is issued and delivered.
- Whether an end-to-end opaque alternative to HTTPS termination is offered.
- Provider feasibility, above.
