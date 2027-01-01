# Endpoint discovery and failover contract v1 (draft)

The versioned interface for how a Reader, the web Reader and a future native app, learns which endpoints of its Deployment it may use, proves each one is genuine, holds a session on each, chooses one, and moves between them without losing a draft, an event or the identity of a send. Version `1.0.0-draft.5`.

**Draft, implemented in part, not deployed.** The public core signs and serves the catalogue and the identity answer and issues and accepts grants for the session exchange; the Reader API facade serves the catalogue and identity routes and the two exchange routes; the web Reader verifies the catalogue, probes identities, chooses an endpoint and hands over between origins. Not built: the Proxy, a native client, the full form of the `Mecon-Invite` header for a bootstrap fetch and a convergence marker from federation (so no instance is ever stale). The cases here are synthetic and run against a fake client and fake Backends of a made-up world, never a real one. Every name in the fixtures uses a reserved example domain or a documentation or private address, and every key in the cases is a label for a stand-in signature; the real Ed25519 vectors are in `fixtures/wire.json`. Where the web Reader cannot do something a native app can, this document says so ([browser constraints](#what-a-browser-can-and-cannot-do)); the choices made, three by the owner and four by the contract's author, are under [decided](#decided-2026-12-02) and none is open.

It changes none of the contracts it builds on, [Reader API](../../reader-api/v1/openapi.yaml), [session lookup](../../session-lookup/v1/openapi.yaml), [Reader core](../../reader-core/v1/openapi.yaml) and the [Proxy](../../archive/proxy/v1/README.md): see [what stays unchanged](#what-the-existing-contracts-keep).

| File | What it is |
| --- | --- |
| `profile.json` | The contract: the endpoint kinds, parameters, refusal reasons, routes, browser constraints, the numbered rules the cases exercise, what stays unchanged, what the Reader must change, what is needed from other contracts, the decisions and what is not established. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/catalogue.schema.json` | The signed endpoint catalogue. |
| `schemas/identity.schema.json` | The signed identity answer to a challenge. |
| `schemas/grant.schema.json` | The session exchange grant and the two bodies that carry it. |
| `schemas/wire.schema.json` | The shape of `fixtures/wire.json`. |
| `schemas/handoff.schema.json` | What a web Reader hands to the next origin. |
| `schemas/invitation.schema.json` | What a client holds after parsing an invitation. |
| `fixtures/world.json` | The made-up world: two Deployments, three instances, five endpoints and the signed catalogues they can serve, including forged and damaged ones. |
| `fixtures/wire.json` | Real Ed25519 and SPKI-pin test vectors from fixed synthetic seeds (a root-chain link, a full and a public catalogue, an identity answer, a grant, a pin) with the exact canonical bytes each signature covers, and the request and answer shapes of the grant, the exchange, the session check and the sign-out of an endpoint that is not active. The validator verifies each with node:crypto. |
| `fixtures/examples.json` | A golden example of each document, and documents each schema must refuse. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/catalogue.json` | 24 cases: signing, the Deployment id, rollback, refresh, revocation, expiry, root rotation, unsafe origins and limits. |
| `cases/trust.json` | 15 cases: the identity challenge and each way it fails, pinned keys for a native client, what a web client cannot pin or probe. |
| `cases/sessions.json` | 11 cases: per-endpoint sessions, the exchange and its refusals, revocation, sign-out, stale authorization, lifetime, sign-in again. |
| `cases/selection.json` | 6 cases: the order, sessions, measured demotion, equals, no endpoint. |
| `cases/switching.json` | 10 cases: failover, return with hold-down and its growth, a send in flight, roaming, restart. |
| `cases/reconcile.json` | 4 cases: event cursors and snapshots across origins and instances. |
| `cases/commands.json` | 16 cases: sends, ambiguous outcomes, no resend to another instance, user checks and new attempts, the web handoff. |
| `cases/invitation.json` | 20 cases: the invitation link and its fields in the fragment, the bootstrap origin apart from the link host, each refusal, the QR payload, a typed URL. |
| `cases/negative.json` | 3 cases: internal routes never requested; nothing of another Deployment used. |

109 cases in all.

## The three endpoint kinds

A Deployment's [profile](../../../docs/DEPLOYMENTS.md) fixes which of these exist. A Reader may know all three, and a Cloud Only or Local Only Deployment knows fewer.

| Kind | What it is | Instance |
| --- | --- | --- |
| `local` | A Local Backend reached directly, by a name or an address on the local network. | The Local Backend. |
| `cloud` | A Cloud Backend: a full peer with its own database, no privileged primary. | The Cloud Backend. |
| `proxy` | The Local Backend reached through the Proxy over its outbound tunnel. | **The same Local Backend as the local endpoint.** Only the origin and the path differ. |

The preference is the owner's: direct trusted local, then cloud, then local through the Proxy. A `local` and a `proxy` endpoint share one instance, one database and one set of event cursors, but not one origin, one cookie or one cache.

## Endpoint catalogue

`GET /.well-known/mecon/endpoints/v1/catalogue` returns one signed document, the same from every full instance of the Deployment (`schemas/catalogue.schema.json`, example in `fixtures/examples.json`).

- **Identity.** `deployment_id` is `dep_` and the first 32 hex digits (128 bits) of the SHA-256 of the 32 raw bytes of the genesis public key, the base64url text decoded first. A derived Deployment id therefore proves its first root key, and a document that carries the right id but another key, even one with the same name, is refused. A Deployment taken over from another peer has a given id instead, and its invitation carries the genesis key (see [Invitations](#invitations)). A public key is written as base64url without padding (43 characters); the document is signed over its RFC 8785 (JCS) canonical form, without the signature.
- **Signed by the root key.** The signature covers every other field. Where the document came from is irrelevant: an endpoint that answers a catalogue is not thereby trusted, and a catalogue served by a cloud instance for a local one is as good as one served by the local one.
- **Instances.** Each entry has a stable `instance_id` and the public key that instance signs with. A `local` and a `proxy` entry of one Local Backend carry the same `instance_id` and key.
- **Version and expiry.** `version` only rises; a lower one is a rollback and is refused; the same version is accepted again only if its canonical form is identical to the held one of the same form, and a different document under the same version is refused as a version conflict (it may be a mistake, or a key holder showing different endpoints to different clients). An identity answer names the catalogue version the instance serves: a client that sees a higher version than it holds fetches it from that endpoint at once, before any credential goes anywhere in that round, so a client that was offline during a revocation learns of it on its first contact with any honest endpoint; an endpoint that advertises a version it cannot show is refused. The validity is at most 30 days. Past its expiry a catalogue is stale and its endpoints are still used (a Reader that has been offline is not locked out); 90 days after that it is dead and nothing is used until the client is enrolled again.
- **Rotation.** The root key changes by a chain of links, each signed by the key before it. A client enrolled earlier follows the links from the root it holds. A client enrolled after follows them from the genesis key. A catalogue signed by a key with no chain from the root held, or by a root already replaced, is refused. A compromised root key is not recoverable by this mechanism: the Deployment re-enrols its clients.
- **Revocation and removal.** `revoked_instances` and an absent endpoint make the client forget it at once: no probe, no session. A new endpoint is adopted and must pass the identity proof before any credential goes to it.
- **Limits.** At most 8 endpoints, each id once, only the three kinds, origins that are `https` with a host and an optional port, nothing else.

## Bootstrap and enrolment

A client starts with an invitation that carries the Deployment id and one bootstrap origin, in the format of [Invitations](#invitations) (rules `inv-format` to `inv-result`). It fetches the catalogue from the bootstrap origin and accepts it only if the document names that Deployment id, its genesis key is the one the invitation carries (field `g`) or, when the invitation carries none, the id is the hash of the genesis key, the chain leads to the root key and the signature verifies. The origin's own TLS certificate is checked as for any web request, but the catalogue does not depend on it. There is no trust on first use: a catalogue that merely answers, or is signed by a key neither the invitation nor the id proves, is refused. A Reader enrolled from an invitation without `g` keeps refusing the catalogue of a Deployment whose id is given, not derived, and needs a new invitation that carries `g`. After enrolment the client signs in at the endpoint it reached (the existing Reader API login), and then the exchange below obtains the rest.

## Invitations

An invitation is how a client learns which Deployment to enrol in and where to fetch its first catalogue. The native app enrols from a universal link or a QR code; a typed URL is kept as a self-hosted single-endpoint mode (see [decided](#decided)).

- **An https URL, fields in the fragment.** The host and path of the link belong to the app's universal-link domain and are not fixed here; a client reads only the fragment. The fragment never reaches the link host, so the Deployment id and the bootstrap origin stay out of that host's logs, and a universal link still hands the app the whole URL. The fields are `&` separated `name=value` pairs, the values percent-encoded (RFC 3986). The whole invitation is at most 2048 characters.

| Field | | Meaning |
| --- | --- | --- |
| `v` | required | The format version, `1`. Any other value is refused as `unsupported_version`. |
| `d` | required | The Deployment id, `dep_` and 32 lowercase hex digits. |
| `o` | required | The bootstrap origin, percent-encoded. Decoded it is `https://`, a lowercase host and an optional port, nothing else. It is validated on its own and need not equal the origin of the link. |
| `i` | optional | An opaque invite token, base64url without padding, 22 to 86 characters. |
| `g` | optional | The genesis public key of the Deployment, base64url without padding, 43 characters. A Reader enrolls a catalogue whose genesis key equals it, whatever the id is; with no `g` the id must be the hash of the genesis key. |

- **Repeats and unknown names.** A known field that appears twice is refused as `repeated_field`; a name that is not known is ignored.
- **The invite token.** A client presents `i` only on the bootstrap catalogue fetch, in the `Mecon-Invite` request header, and never logs it. It is what entitles that fetch to the full form of the catalogue.
- **The QR code.** Its payload is exactly the invitation URL as text. A client that scans a code inside the app parses the fragment of any https URL in the same way, whatever the host of the link.
- **A typed URL.** An https URL with no `d` field in its fragment is not an invitation: the client treats its origin as one self-hosted Deployment with a single endpoint, outside the signed-catalogue flow. A typed URL with a `d` field is read as an invitation. A typed http URL is refused.
- **The result** is the Deployment id, the bootstrap origin, the invite token (or null) and the genesis key (or null), or one refusal of: `not_https`, `missing_field`, `bad_field`, `repeated_field`, `unsupported_version`, `too_long`, `bad_origin` (`schemas/invitation.schema.json`). The checks run in the order https, length, version, repeats, `d`, `o`, `i`, `g`.

## Wire details

What a native client needs to write bytes against a Backend; `fixtures/wire.json` carries a vector for each (rules `wire-key` to `wire-endpoint-session`).

- **Signature text.** base64url without padding of the 64 raw Ed25519 bytes, 86 characters: a catalogue, a link of the root chain, an identity answer and a grant. It covers the UTF-8 bytes of the RFC 8785 (JCS) of the document without its signature field. A public key is base64url without padding of the 32 raw Ed25519 bytes, 43 characters; the Deployment id is derived from the genesis key's raw bytes.
- **Pin text.** A `pinned_spki` pin is the base64url without padding of the SHA-256 of the DER SubjectPublicKeyInfo of the leaf certificate, 43 characters.
- **Full catalogue form.** Given with the `Mecon-Invite` header on the bootstrap fetch, or with the session cookie of that instance's origin; a request with neither gets the public form.
- **Grant request.** POST /api/endpoints/v1/grants: session cookie, X-CSRF-Token from that endpoint's GET /api/reader/v1/session, Origin on its allowlist; body {"audience_instance_id"}; answer 200 with the grant. The Reader API's rule for a state-changing request with the cookie applies unchanged.
- **Exchange.** POST /api/endpoints/v1/exchange: no cookie, no CSRF token, Origin on the audience endpoint's allowlist; body {"grant"}; answer 200, Set-Cookie __Host-mecon_session (host-only, Secure, HttpOnly, SameSite=Strict, Path=/), body {"expires"}.
- **An endpoint that is not active.** check: GET /api/reader/v1/session with that endpoint's cookie (also yields its csrf_token); sign-out: POST /api/reader/v1/logout with cookie, X-CSRF-Token, Origin; 204 revoked, 401 already gone.

## Proving an endpoint

`GET /.well-known/mecon/endpoints/v1/identity?nonce=<nonce>` returns an answer (`schemas/identity.schema.json`) signed by the instance key the catalogue lists for that endpoint. The client sends a fresh nonce on every probe and requires: the pinned Deployment id, the catalogue's instance id, the host it asked, its own nonce and a good signature. Any other answer marks the endpoint `refused`, and a refused endpoint is sent nothing: not a cookie, not a grant. The reasons are `deployment_mismatch`, `instance_mismatch`, `host_mismatch` (a relay, such as an endpoint that forwards the genuine answer of another, is caught because the signed host is the other one), `nonce_mismatch` (a replayed answer) and `bad_signature`; a pinned endpoint adds `pin_mismatch`. A refusal is not permanent: the next right answer clears it. The answer also carries `authz_age_s`, how long since the instance converged with a peer, and `id_scope`, whether it promises ids that are stable across the peers of the Deployment.

An instance behind the Proxy signs the host name the Proxy presented to it. A relay cannot reuse a genuine answer for another host, because the signed host would not match; the Proxy can still read the traffic it terminates, which the Proxy contract states and this one does not change.

## What a browser can and cannot do

The web Reader is a page loaded from one origin. Everything below follows from what a page may do. The native client has none of these limits, and where it is not subject to one, the table says so.

| Id | Constraint | Effect on this contract |
| --- | --- | --- |
| `bc-mixed-content` | A page served over https cannot fetch an http origin (mixed content). A cookie named with the host prefix requires Secure. | Every endpoint origin is https. A plain-http Local Backend on a LAN address is out of the contract, for both clients. |
| `bc-secure-context` | The service worker, the cache encryption (Web Crypto) and installation need a secure context. | A Local Backend served over plain http cannot host the web Reader at all; this is the same rule as above, stated for the page. |
| `bc-cert-trust` | A page trusts what the operating system and browser trust and cannot pin a key or add an anchor. A failed TLS handshake is reported to the page as a network error with no reason. | A Local Backend endpoint cannot be vouched for by a page, so the web Reader never uses one: the Local Backend is reached from a browser only through the Proxy. The native client pins the key. |
| `bc-ip-literal` | Public authorities do not issue certificates for private addresses. | An endpoint on a private address literal is pinned_spki and usable by a native client only; the web Reader never uses a local endpoint at all. |
| `bc-private-network` | A page from a public origin that fetches a private-network origin may be blocked, or need a preflight the private endpoint answers, or a user permission, depending on the browser and its version. The page sees a network error either way. | It does not arise for the web Reader, which never probes a local endpoint. A native client is not a page and is not subject to it. |
| `bc-cors-cookies` | The session cookie is host-only and the Reader API allows no cross-origin requests. A cross-site cookie needs SameSite=None, which several browsers block or partition. | The authenticated API is reached only from the shell's own origin. Only the catalogue and the identity answer are readable cross-origin, without credentials. |
| `bc-storage` | IndexedDB, Cache Storage, the service worker registration and local storage belong to one origin. | The encrypted cache, the drafts and the attempt records do not follow a move to another origin. They move by a handoff, and the new origin rebuilds its cache from the Backend. |
| `bc-pwa-scope` | An installed web app is scoped to one origin. Opening another origin may leave the app window on some platforms and open it in an in-app browser view on others. | A web client switches endpoints of different origins by opening the other origin in a new window, which may leave the installed app window on some platforms. Whether the new window stays inside the installed app depends on the platform and is not established here. |
| `bc-no-discovery` | A page cannot browse the local network (no multicast DNS, no raw sockets). | A web client knows only the endpoints in its catalogue. This contract specifies no network discovery of endpoints; a native client may add one, and then still verifies every endpoint by the catalogue and the identity proof. |

Taken together:

- **A web Reader works on the origin it was loaded from.** Its authenticated calls go there and nowhere else. It can read the catalogue and the identity answer of other endpoints cross-origin, without credentials, to monitor them. It cannot hold a session on another origin from the same page.
- **A web Reader fails over by opening a new window.** To move to an endpoint of another origin it opens that origin in a new window and hands over its state to it; the window left stays open and says the Reader continued in the other window (see [the handoff](#pwa-origin-and-cache-continuity)). It needs a session at that origin; it does not exchange silently, so an origin it has not signed in at needs a sign-in.
- **A web Reader never uses a Local Backend endpoint.** It does not probe one and does not select one, whatever its state: the owner decided that the Local Backend endpoint is for the native client, with a pinned key and address literals allowed. The web Reader's candidates are the cloud and the proxy, in that order, and it reaches the Local Backend through the Proxy.
- **A native client** can pin a key, use an address literal, keep a session at every endpoint at once, switch in the same process and, if it chooses, discover endpoints on the local network. It still verifies each by the catalogue and the identity proof.

## Sessions

- **One session per endpoint.** A session belongs to the instance that issued it and to the origin the cookie was set for. The cookie of one origin is never sent to another (`ses-per-endpoint`); the existing cookie, CSRF token and Origin rules of the Reader API apply at each endpoint unchanged.
- **Exchange (native).** While signed in at the active endpoint, the client asks it for a one-use grant for each other instance that is up, or for another origin of the same instance (`POST /api/endpoints/v1/grants`), and presents it to that endpoint (`POST /api/endpoints/v1/exchange`), which creates its own session and sets its own cookie as the login does. A grant is signed by the issuing instance, names the audience, the user, a unique id and the session it came from, and lives at most 60 seconds. The audience accepts it once, only if the issuer is an instance of the same Deployment, and only for a user it authorizes itself. The exchanged session ends with the session it came from or after 12 hours, and is exchanged again from the active endpoint. A session found to be rejected is dropped and exchanged again.
- **Sign in again.** If the client has no session at an endpoint and no signed-in endpoint to exchange from, it asks the user to sign in there; it sends nothing in the meantime and keeps its drafts. A magic-link sign-in needs the user's mail; if only a local endpoint is reachable and the mail path is not, the user cannot sign in until the exchange or the mail path works. That is a stated cost, not hidden.
- **Revocation.** Signing out revokes the session at every endpoint that answers and queues the rest for retry. A user disabled at one instance stays signed in at the others until the instance converges: a session held for a non-active endpoint is checked on each probe, so a rejected one is found at once; an exchange to a disabled user is refused. Revocation is no faster than convergence among peers, and no faster than a session's lifetime for an instance that cannot be reached.
- **Stale authorization.** An instance that has peers and has not converged with any of them for more than 3600 seconds refuses to issue or accept a grant and refuses a send from an exchanged session with `403 authorization_stale`, a definite refusal; its own sign-ins are unaffected. A Deployment with no peers has no such state.

## CORS, CSRF and cookies

The authenticated Reader API stays same-origin, with the host-only secure session cookie, the CSRF token and the Origin allowlist of the Reader API, per instance and per origin. The only cross-origin routes are the catalogue and the identity answer, which are public, read without credentials, answer any origin and, on a private-network origin, a Private Network Access preflight. The exchange route is same-origin and takes a grant instead of a cookie; it is protected by the grant, the Origin allowlist and the audience check. Each instance's Origin allowlist must name every origin it serves, the Proxy's included, and the Proxy must forward the Origin and Host it received, not rewrite them.

## PWA origin and cache continuity

Each endpoint origin is its own web app: its own install, service worker, IndexedDB, encrypted cache and drafts. Nothing is shared and nothing is read across origins without being handed over. The consequence is a deliberate one:

- The cache of one origin is never read by another. The new origin takes a snapshot from the Backend and rebuilds.
- A move to another origin takes a **handoff** (`schemas/handoff.schema.json`): the Deployment id, the endpoint left and entered, the drafts (id and text) and for each attempt its state and the instance it is bound to. It carries no credential, session id or cursor. The receiver checks that the origin left is one its own verified catalogue lists, and imports an attempt as it was: a posting attempt arrives ambiguous, and the receiver posts nothing.
- **What protects the handoff.** Nothing seals it: the cache key of one origin is useless to another, and a key sent in the same message would protect nothing. Its protection is the transport: a window message between two windows of the app, sent with the receiver's origin as the target and accepted only if the sender's origin is in the receiver's verified catalogue, so a page of another origin cannot receive or inject it; it is never put in a URL, in storage or in a message to any other origin. The threat covered is a page of another origin, or a script in neither app, reading or forging it. It does not cover a script running inside either of the two origins, which could read the same drafts from that origin anyway, nor the user's own device. The handoff itself runs between two top-level windows, the opener and the window it opened. A hidden frame is used only to prime another origin, so each origin allows framing by the other catalogue origins and nothing else. How reliably browsers and installed apps allow this is not established.
- Every endpoint origin's shell and service worker must be installed before it is needed, since an outage of the origin left is exactly when the new one cannot be fetched. Enrolment primes each one.
- A native client has one store per Deployment, so none of this applies to it.

## Monitoring and choosing

All numbers are reference values the cases pin; see [decided](#decided).

| Parameter | Value |
| --- | --- |
| Probe interval, each configured endpoint | 15 s; 30 s then 60 s while none is up; every endpoint is probed again at once on a network change; no jitter in the reference; a client adds its own |
| Down after | 3 consecutive failed probes; the active endpoint also at once on a refused or closed connection (a path that stops answering is seen by the probes, at most 45 s later; an event stream's own 50 s silence rule in the Reader API is unchanged and only ever agrees) |
| Up (return) after | 3 consecutive successful probes |
| Hold-down for a return | 60 s up and 60 s on the current endpoint |
| Growth | doubled for each loss of that endpoint within 300 s of connecting to it, to 900 s; reset after 600 s on it |
| Degraded | up, but under 80 percent of the last 20 probes answered (at least 10) |
| Catalogue refresh | at once when an identity answer names a higher version (so within one probe interval), and when the user asks |

**Choice.** Only endpoints that are up are candidates, and while any candidate has a live session only those with one. The order is local, then cloud, then proxy (a web client has no local candidate, so cloud then proxy); within a kind the lower measured round trip, then the endpoint already in use, then the id. A degraded endpoint ranks after every healthy one of any kind: the owner's order is kept, and measurement can only demote an endpoint, never promote a lower kind above a healthy higher one. An endpoint that fails identity, or that a web client may not use, is never ranked.

**Failover has no hysteresis, return has.** A lost active endpoint is replaced at once by the best candidate. A better one is returned to only after it has answered three probes in a row, has been up for the hold-down, the client has been on its current endpoint for the hold-down, and no send is in flight. A better endpoint that answers every other probe never reaches three in a row and is never returned to. There is one active endpoint at a time and commands go to it alone; the other endpoints receive probes, session checks and exchanges, never a command.

**Failure modes.**

- *Partition of the client:* with no endpoint reachable the state is `no_endpoint`, the app and its cache are still there, drafts are kept, nothing is sent, and probing slows and then returns at once when the network changes. This is not a Backend outage.
- *Partition between Backends:* each peer keeps serving its own state; the client uses the active one only. Past the staleness limit see [stale authorization](#sessions).
- *Restart of a Backend:* the connection is lost, the client fails over, and returns after the hold-down; sessions an instance did not keep are found rejected and exchanged again. The Reader API's existing CSRF refetch is unchanged.
- *Restart of the client:* the catalogue, sessions, cursors, drafts and attempts are kept; the first choice follows the first probes with no hold-down.
- *Roaming:* a network change probes everything at once; an unreachable local endpoint is replaced by failover, and returned to after the hold-down once it is reachable again.

## Events

An event cursor belongs to the user and the instance, not the origin. The client keeps one per instance, persisted, and resumes with it whenever it returns to that instance by any origin, local or through the Proxy. It never presents a cursor to another instance, which would not know it. On the first connection to an instance the client takes an authorized snapshot and then opens the stream; a cursor the instance has dropped is answered as expired and the client takes a snapshot again. Rows held from another instance are merged by id only if the new instance's identity answer says `id_scope: deployment`; otherwise they are kept apart as unproven. Which ids are stable across peers belongs to the federation contract, which is not published.

## Sends

- **One endpoint.** A send goes to the active endpoint, never to two. A client that watches both Internet endpoints does not write to both.
- **Identity.** The draft id, the attempt id, the idempotency key and the body never change across a switch.
- **Ambiguous.** A send with no usable answer, or in flight when the connection is lost, is ambiguous. The Reader API already allows the same attempt to be posted again to the same Backend, which deduplicates it; this contract allows at most two such reposts, at 2 and 4 seconds, only while that instance is active.
- **Bound.** An attempt is bound to the instance it was first posted to. It is **never posted to another instance**, automatically or at a switch, however long it stays ambiguous. A user who wants to know where it stands uses the check-outcome action, which posts the same attempt again, by that action, to an endpoint of the same instance; a user who wants to send again makes a new attempt with a new id, naming the old, and the interface says the first may still arrive. Nothing is ever retransmitted automatically across peers: "never resent automatically" in this repository means never to another Backend, while the same attempt may be posted again to the same Backend, which deduplicates it.
- **Definite.** Only a 4xx answer ends an attempt as rejected, including `authorization_stale`. Drafts are never discarded or sent by a switch, a sign-in request or a restart.
- **Duplicate prevention across peers is not claimed.** Two peers that have not converged may each hold an attempt with the same key if a user makes a new attempt. The contract stops the client from causing it by itself; it does not stop a user.
- **The shared rule.** What the peers do about an attempt that more than one of them has accepted, and about a partition, is the [cross-peer sends](../../cross-peer-sends/v1/README.md) contract. It changes none of the client rules above.

## What the existing contracts keep

The versions this contract builds on are `builds_on` in `profile.json`. The Reader API, the session lookup and reader-core are pinned there by major version (`mecon-reader-api/1`, `mecon-session-lookup/1`, `mecon-reader-core/1`); the draft number of each is read from `info.version` in `../../reader-api/v1/openapi.yaml`.

- **reader api.** Unchanged: no operation, schema or status is altered. The operations of this profile are new routes under their own prefixes. One additive item is listed under needs_from_other_contracts.
- **session lookup.** Unchanged for every existing operation. A grant exchange creates an ordinary session; how a stale exchanged session is denied is listed under needs_from_other_contracts.
- **reader core.** Unchanged for every existing operation. Issuing and accepting a grant are session operations and so the core's; their port is listed under needs_from_other_contracts.
- **internal routes.** Never part of any endpoint: no catalogue entry, grant or probe reaches a session-lookup or reader-core route.

The routes this contract adds are the four in `profile.json`, under `/.well-known/mecon/endpoints/v1/` and `/api/endpoints/v1/`. The client requests only the four prefixes it names (Reader API, the authorized observations, these two): an internal route, a path with dot or encoded segments or a doubled slash is never requested, and a catalogue origin cannot carry a path.

## What the Reader would change

- api/client.ts: the single API base and the single held CSRF token become a registry of endpoints, each with its own base, session record and token. A web build keeps the same-origin base for authenticated calls.
- A catalogue store and verifier, an identity prober and a monitor (probe schedule, per-endpoint status and measured availability, the selector of this profile) that run beside the existing session logic.
- api/eventStream.ts: the last event id is held in memory and for one connection only; it must be kept per instance, persisted, and dropped on a change of instance.
- messaging/sendFlow.ts: an attempt records the instance it was posted to; the automatic repost stays on that instance and stops at a switch; an ambiguous attempt offers a check-outcome action; the interface names the instance an ambiguous attempt is bound to.
- offline/cache.ts: rows carry the instance they came from; the existing unproven mark is used for rows from an instance that does not promise stable ids. The cache stays per origin.
- A send flow that keeps an attempt waiting on 429 (Retry-After) and on 401 (until a session exists) and posts it again to the same instance only, instead of ending it. A handoff exporter and importer (web), and priming of each endpoint origin's shell and service worker at enrolment. The service worker already leaves /api/ alone and must leave the well-known routes alone too.
- A sign-out that fans out to every endpoint holding a session, with a retry queue.
- The native client, when it exists, adds the exchange client, per-endpoint cookie jars, pinned public keys and in-process switching; the web Reader does none of those.

## Needs from other contracts

This contract does not edit them.

- **proxy/v1.** Pass the client's source address on to the instance (or apply the identity route's per-source limit itself), because the instance counts 600 requests a minute per source and endpoint. Allowlist the four routes of this profile, forward the Host and Origin it received unchanged and the CORS answers of the catalogue and identity routes untouched, and never cache the identity answer. The Proxy contract is not changed by this one.
- **reader-api/v1.** Document 403 authorization_stale as a code of the existing 403, for sends and other writes on an exchanged session; no other change. Each origin an instance serves is on its Origin allowlist.
- **session-lookup/v1.** A session created by an exchange is marked as such with its end time; a write on an exchanged session under stale authorization is denied with a reason the facade maps to 403 authorization_stale.
- **reader-core/v1.** Two core operations, issue a grant for a signed-in session and accept a grant and create a session, so that a public facade never holds the instance key or sessions.
- **federation (proposed, unpublished).** A marker of the last convergence with a peer, to compute the authorization age; and ids that are stable across the peers of a Deployment, for id scope deployment.

## Rules

The cases cite these ids; every one is cited.

- `cat-signed`: A catalogue is accepted only when its signature verifies under the root key the client trusts. The transport that delivered it (any endpoint, in any state) is irrelevant to its authenticity.
- `cat-genesis`: At enrolment the client holds a Deployment id from the invitation (dep_ and 32 hex digits) and, when the invitation carries g, the genesis public key. The catalogue must name that id. When the invitation carries a genesis key, the catalogue's genesis key must equal it and the id need not be derived from it, so a Deployment with a given id (one taken over from another peer) can enrol; otherwise the id must be the first 32 hex digits of the SHA-256 of the raw bytes of the catalogue's genesis public key. A document whose genesis key fails either test, whatever that key is called, is refused as genesis_mismatch; an invitation without g never enrols a given id. The root chain must lead from the genesis key to the root key that signed the document.
- `cat-chain`: A root key changes only by links, each signed by the key before it. A client enrolled after a rotation verifies every link from the genesis key; a client already enrolled verifies the links from the root it holds.
- `cat-deployment`: A catalogue naming another Deployment than the one pinned is refused, signed or not.
- `cat-rollback`: A catalogue with a version lower than the one accepted is refused and the held one stays. The same version is accepted again only if its canonical form (RFC 8785, without the signature) is identical to the held one of the same form; a different document under the same version is refused as a version conflict and the held one stays. Every re-issue raises the version, an expiry-only extension included: a catalogue re-signed with a later expiry at the same version is refused everywhere, so an issuer who wants clients to stay valid issues the extension as a new version.
- `cat-refresh`: The client learns of a newer catalogue from the catalogue version in an identity answer (at once, see id-catalogue-version) and fetches it when the user asks; it verifies it as above. There is no timer: a catalogue that changes changes its version.
- `cat-update`: An endpoint absent from a newer catalogue is forgotten: it is no longer probed, and its session record is deleted. A new one is adopted and proven by its identity before any use.
- `cat-revoked`: An instance the catalogue lists as revoked is dropped like an absent endpoint, every endpoint of it, at once. The active endpoint is replaced by the failover rule if it was one of them.
- `cat-expiry`: A catalogue past its expiry is stale: its endpoints are still used. Past the expiry and a grace of 90 days it is dead: no endpoint is used until the client is enrolled again. A document already expired when fetched is refused.
- `cat-forms`: A catalogue has a public form and a full form. The public form lists no endpoint with a pinned key or an address literal; a catalogue marked public that lists one is refused. A caller with no session of the instance and no invitation token is given the public form; a caller with a session of that instance, or presenting the invitation token (see inv-token), is given the full form. A refresh that is given the public form never removes a held entry only the full form carries; only a full form or a revoked instance does.
- `inv-format`: An invitation is an https URL of at most 2048 characters. Its host and path belong to the universal-link domain of the app and are not fixed by this contract; a client reads only the fragment. An invitation whose link is not https is refused as not_https, and one longer than 2048 characters as too_long.
- `inv-fragment`: The fields of an invitation sit in the fragment, never in the query, so that they never reach the link host and stay out of its logs. The fragment is & separated name=value pairs, the values percent-encoded as RFC 3986 says. The query is ignored: a field found only there is missing. A known field (v, d, o, i, g) that appears twice is refused as repeated_field; a name that is not known is ignored, for forward compatibility.
- `inv-fields`: v=1 is the format version and is required: another value is refused as unsupported_version, and a missing one as missing_field. d is required and is the Deployment id, dep_ and 32 lowercase hex digits; a missing d is missing_field, and one that does not match is bad_field. o is required (see inv-origin). i is optional (see inv-token); a malformed i, or a value that is not valid percent-encoding, is bad_field. g is optional: the genesis public key of the Deployment, base64url without padding, 43 characters (the key text of wire-key); a malformed g, or one that is not valid percent-encoding, is bad_field.
- `inv-origin`: o is the bootstrap origin, percent-encoded. Decoded it must be https, a lowercase host and an optional port, with no path, query, fragment or user information; any other value is refused as bad_origin. It is validated on its own and is not required to equal the origin of the link: the link is on the project domain of the app, and the bootstrap origin is the Deployment's own.
- `inv-token`: i is an opaque invite token: base64url, 22 to 86 characters, no padding. It is what "the invitation" means in cat-forms. A client presents it only on the bootstrap catalogue fetch, in the Mecon-Invite request header, sends it nowhere else and never logs it. An invitation with no i yields an invite token of null and sends no header.
- `inv-qr`: The payload of a QR code is exactly the invitation URL as text; there is no scheme of its own. A client that scans a QR code inside the app parses the fragment of any https URL as above, whatever the host of the link.
- `inv-typed`: A user may type a URL. An https URL with no d field in its fragment is not an invitation: the client treats its origin as one self-hosted single-endpoint Deployment, outside the signed catalogue flow, and nothing of this contract's catalogue, identity proof or exchange applies to it. A typed URL with a d field is read as an invitation. A typed http URL is refused as not_https.
- `inv-result`: A parser returns deployment_id, bootstrap_origin, invite_token and genesis_key (the last two a string or null), or exactly one refusal code of this closed list: not_https, missing_field, bad_field, repeated_field, unsupported_version, too_long, bad_origin. The checks run in this order: https, length, version, repeats, d, o, i, g.
- `cat-origin`: Every endpoint origin is https, a host name or address and an optional port, with no user information, path, query or fragment.
- `cat-limits`: A catalogue has at most 8 endpoints, each id once, only the three kinds, and a validity of at most 30 days.
- `cat-rotation`: The root key is replaced by a chain link; a catalogue signed by a key with no chain from the root held is refused, and so is the old root once it has been replaced.
- `id-proof`: Before a credential is sent to an endpoint, the client sends a fresh challenge and requires an identity answer signed by the instance key the catalogue lists for that endpoint, naming the pinned Deployment, that instance, the host probed and the challenge. A credential is never sent to an endpoint that has not passed.
- `id-catalogue-version`: An identity answer names the version of the catalogue the instance serves. A client that sees a version higher than the one it holds fetches the catalogue from that endpoint at once, before any credential is sent to any endpoint in that round, and applies it. If the endpoint cannot show a valid catalogue of at least that version, the endpoint is refused and gets nothing. So a client that was offline during a revocation learns of it on its first contact with any honest endpoint, and a revoked endpoint that claims an old version is still dropped by the catalogue the honest one serves.
- `id-rate`: The identity route answers at most 600 requests a minute per source address and then 429 with Retry-After. The arithmetic: a client probes each endpoint every 15 seconds, 4 a minute, so 600 serves about 150 clients behind one address, and an operator may raise the limit. A client treats a 429 as no answer: from an endpoint that is up it counts no failure and the endpoint stays up, from one that is not up it neither proves nor fails it, and in both the next probe waits Retry-After. The keeping is bounded: an endpoint that has answered only 429 since its last proven answer for longer than 45 seconds (the down window, three probe intervals) is counted down, so a Proxy that answers 429 in front of a dead instance does not keep it ranked for the next failover. The Proxy must pass the source address on, or apply the limit itself.
- `id-refusals`: An identity answer that fails in any of these ways marks the endpoint refused and sends it nothing: another Deployment, another instance, another host (a relayed answer), another challenge (a replayed answer), a signature the listed key does not make, or, for a pinned endpoint, another public key. A later right answer clears the refusal.
- `tls-pin`: A native client accepts a pinned endpoint only when the pin of the leaf certificate's key is listed in the catalogue entry, and checks it before the identity exchange; it never falls back to the system store.
- `wire-key`: A public key is the 32 raw bytes of an Ed25519 public key as base64url without padding, 43 characters; the Deployment id is dep_ and the first 32 hex digits of the SHA-256 of the genesis key's 32 raw bytes.
- `wire-signature`: A signature (of a catalogue, a root-chain link, an identity answer or a grant) is the 64 raw bytes of an Ed25519 signature as base64url without padding, exactly 86 characters, over the UTF-8 bytes of the RFC 8785 (JCS) canonical form of the document without its signature field. A link of the root chain is signed over its from and to fields.
- `wire-pin`: A pin in a pinned_spki entry is the SHA-256 of the DER SubjectPublicKeyInfo of the leaf certificate, as base64url without padding, 43 characters.
- `wire-grant`: POST /api/endpoints/v1/grants is a state-changing request with the session cookie: the Reader API rule applies unchanged. It carries the session cookie __Host-mecon_session, X-CSRF-Token taken from GET /api/reader/v1/session of that endpoint, and an Origin on that endpoint's allowlist. The body is {"audience_instance_id": "<instance id>"} and the answer is 200 with the grant document.
- `wire-exchange`: POST /api/endpoints/v1/exchange carries no cookie and no CSRF token, an Origin on the audience endpoint's allowlist, and the body {"grant": <the grant document as received>}. The answer is 200 and sets __Host-mecon_session with the attributes of a Reader API sign-in (host-only, Secure, HttpOnly, SameSite=Strict, Path=/); its body is {"expires": <unix seconds>}, the end of the exchanged session.
- `wire-endpoint-session`: For an endpoint that is not active, the session check is the Reader API's GET /api/reader/v1/session with that endpoint's cookie, which also yields that endpoint's csrf_token. Sign-out is POST /api/reader/v1/logout with the cookie, X-CSRF-Token and Origin: 204 when revoked; 401 means the session is already gone and counts as signed out.
- `tls-web`: A web client marks a pinned endpoint unsupported, without probing it. That is not a failure and the endpoint is not a candidate.
- `web-no-local`: A web client never probes or selects a local endpoint, whatever its state, and never uses an endpoint that needs a pinned key. Its candidates are cloud and proxy endpoints only, in that order; it reaches the Local Backend through the proxy endpoint.
- `web-navigate`: A web client holds a session only for origins it signed in at, makes no exchange of its own, and moves to an endpoint of another origin by opening that origin in a new window that receives a handoff, with a visible notice. An origin with no session needs a sign-in there.
- `sel-order`: Among the candidates the order is local, cloud, proxy (for a web client, cloud then proxy); within a kind the lower measured round trip, then the endpoint the client is on, then the id.
- `sel-eligible`: A candidate is an endpoint that is up. A refused, unsupported, down or unknown endpoint is not.
- `sel-session`: While any candidate has a live session, only candidates with a live session are ranked. If none has one, the best candidate is chosen and the client asks for a sign-in.
- `sel-measured`: An endpoint that is up but answered fewer than 80 percent of its last 20 probes (with at least 10 probes) is degraded and ranks after every healthy one. The order is the owner's; measurement only demotes.
- `sel-stay`: Among equals the client stays where it is.
- `sel-none`: With no candidate the client says so, keeps drafts and cache, sends nothing, and probes at 15, 30, then every 60 seconds; a reachable endpoint is probed again at once when the network changes.
- `sw-failover`: The active endpoint is replaced at once when its connection is refused or closed, or when three consecutive probes of it have failed (at most 45 seconds after a path stops answering). The next candidate is taken without waiting.
- `sw-failback`: A better candidate is returned to only when it has answered three consecutive probes, has been up for the hold-down, and the client has been on its current endpoint for the hold-down.
- `sw-growth`: The hold-down for an endpoint is 60 seconds, doubled for each loss of that endpoint within 300 seconds of connecting to it, to at most 900 seconds, and back to 60 after 600 seconds on it.
- `sw-safe-point`: A return waits while a send is in flight. A failover does not: the in-flight send becomes ambiguous.
- `sw-roam`: A change of network probes every endpoint at once. It resets no hold-down.
- `sw-restart`: A restarted client keeps its catalogue, sessions, cursors, drafts and attempts, chooses again from its first probes, and applies no hold-down to that first choice.
- `sw-quiet`: The failure of an endpoint that is not active changes nothing about the connection.
- `ses-per-endpoint`: A session belongs to one endpoint. Its session id is sent to that endpoint only.
- `ses-exchange`: A native client keeps a session for every endpoint that is up: it asks the signed-in instance for a one-use grant for the other instance and presents the grant there. A grant names the issuer, the audience instance, the user, a unique id, and a lifetime of at most 60 seconds.
- `ses-exchange-refusals`: A grant is refused for an unknown issuer, an issuer of another Deployment, a bad signature, another audience, expiry, replay, a user the audience does not authorize, or a stale audience. Only the audience accepts it, once.
- `ses-lifetime`: An exchanged session ends at the end of the session it came from or twelve hours after the exchange, whichever is first; the client exchanges again from the active endpoint. A session got by exchange from an exchanged session inherits the end of the first one: a chain of exchanges never outlives the sign-in it started from.
- `ses-reauth`: A client with no session at the endpoint it has left asks the user to sign in there; it never signs in silently and sends nothing until then.
- `ses-revocation`: Signing out revokes the session at every endpoint that answers and queues the rest. A session found rejected is deleted and exchanged again; an exchange refused for a disabled user stays refused until the instance converges.
- `ses-stale`: An instance with peers that has not converged with at least one of them for more than 3600 seconds (so only an instance cut off from every peer is stale; one that still converges with some peer is not, and a user disabled at a peer it cannot reach is learnt only when it converges with that peer) refuses to issue or accept a grant and refuses a send from an exchanged session with 403 authorization_stale; it still serves its own sign-ins.
- `rec-cursor`: An event cursor belongs to the user and the instance, not the origin. It is kept per instance, resumed when the client returns to that instance by any origin, and never presented to another instance.
- `rec-snapshot`: On the first connection to an instance the client takes a snapshot, then opens the stream; it shows live only after both.
- `rec-resync`: A cursor the instance has dropped is answered with an expired-cursor error; the client discards it and takes a snapshot.
- `rec-id-scope`: Rows held from another instance are merged by id only when the new instance answers id scope deployment; otherwise they are kept apart as unproven.
- `cmd-one`: A command goes to the active endpoint only, never to two.
- `cmd-identity`: A draft id, an attempt id and the idempotency key of an attempt, and its body, never change across a switch.
- `cmd-ambiguous`: A send with no usable answer, or one in flight when the connection is lost, is ambiguous. The client may post the same attempt again to the same instance at most twice, 2 and 4 seconds later, while that instance is active; the instance acts once.
- `cmd-bound`: An attempt is bound to the instance it was first posted to. It is never posted to another instance, automatically or at a switch, however long it stays ambiguous.
- `cmd-recheck`: The user may check an ambiguous attempt: the same attempt is posted again, by that action, to an endpoint of the instance it is bound to, and to none other.
- `cmd-explicit`: A new attempt for the same draft is made only by an explicit user action, with a new attempt id; the old attempt stays as it was and the new one names it.
- `cmd-definite`: An attempt ends as rejected only on a status the Reader API documents for POST /send-attempts as a definite refusal: 400, 403 (including authorization_stale and sending_disabled), 404, 409 or 422. The attempt was not created; a new send is a new attempt by the user. Any other status, a 4xx the list does not name included, is ambiguous.
- `cmd-waiting`: A 429 keeps the attempt: it is not created, waits Retry-After seconds and is then posted again, as the same attempt, to the same instance. A 401 keeps the attempt too: the session record for that endpoint is dropped, the client asks for a sign-in or exchanges, and the same attempt is posted again to the same instance once a session exists. Neither is ever posted to another instance and neither discards the draft.
- `web-handoff`: A web client hands over to the next origin in a window message between two windows of its own app: the sender targets the receiver's origin and the receiver checks the sender's origin against its verified catalogue, both ways. The handoff carries draft ids and texts and attempt states, never a credential, a session id or a cursor, and it is never put in a URL, in storage or in a message to any other origin. Nothing seals it: its protection is the origin check, which covers a page of another origin and a script that is not in either app; it does not cover a script running inside either of the two origins, which could read the same data anyway.
- `cmd-draft`: Drafts are never discarded or sent by a switch, a sign-in request or a restart.
- `neg-cross-deployment`: An endpoint, a catalogue or a grant of another Deployment is never used, however it arrives.
- `neg-internal`: The client requests only the route prefixes of this profile; an internal route, a path with dot or encoded segments, or a doubled slash is never requested. A catalogue origin carries no path.
- `neg-cookie`: A session id is never sent to an endpoint other than the one that issued it.
- `part-client`: When the client can reach no endpoint, it is not a Backend outage: the app and its cache are still there, and nothing is sent.

## Cases and the fake harness

`endpoint-discovery-reference.mjs` is a fake client (catalogue check, challenge, monitor, selector, sessions, exchange, stream, sends) and a fake world (instances, endpoints, a path to each, sessions, events), one tick per second. `validate-endpoint-discovery.mjs` replays every case against them. A future implementation replays the same case files through its own adapter: the verbs a case uses are `enrol`, `fetch_catalogue`, `identity_requests`, `advance`, `advance_until`, `jump`, `net`, `instance`, `roam`, `lossy`, `serve_identity`, `clear_identity`, `serve_catalogue`, `refresh_catalogue`, `swap_pin`, `login`, `exchange`, `disable_user`, `converge`, `partition`, `heal`, `logout`, `draft`, `send`, `resolve`, `recheck`, `new_attempt`, `emit`, `restart_client`, `request` and `check`; the expectations are the contract, and an expectation lists only what it asserts.

The validator refuses a case that could pass without proving anything: a step that asserts nothing (other than time passing and set-up), a case that does not end on an assertion, a refusal with no later control step that shows the same thing accepted, a case citing no rule or a rule that does not exist, and a rule, refusal reason, switch kind or state no case asserts. The mutation check (`scripts/mutation-endpoint-discovery.mjs`) breaks each rule of the reference once and each check of the validator once and requires a test to fail for each. `MUTATION_SHARD=i/n` runs the i-th of n parts of the selected mutants; CI runs the set in four parts.

## Decided

15 decisions, each a rule that the cases pin. Three were put to the owner and answered on 2026-12-02, one on 2026-12-10 and one on 2026-12-25, and one of the 2026-12-02 answers was revised by the owner on 2026-12-13; 10 were the contract's author's to make under the technical design of session and origin trust and switching and of the invitation. Changing one is a new version. No question is open.

- **dc-repost** (owner, 2026-12-02: "Same Backend only"). An ambiguous attempt may be posted again, as the same attempt with the same idempotency key, to the same instance, at most twice, 2 and 4 seconds later, while that instance is active; the instance deduplicates it. It is never posted to another instance, so "never resent automatically" means never to another Backend. (rules: `cmd-ambiguous`, `cmd-bound`)
- **dc-web-switch** (owner, 2026-12-02: "Navigate with handoff"; revised 2026-12-13: "New window (Recommended)"). The web Reader moves between endpoints of different origins (cloud and proxy) by opening the other origin in a new window of its app. That window receives the drafts and attempt states by the handoff, with a visible notice. The window left stays open and says the Reader continued in the other window. On an installed iOS app the new window may open outside the app window. Seamless in-process switching is the native client's. (rules: `web-navigate`)
- **dc-local-native** (owner, 2026-12-02: "Local only via native app"). The Local Backend endpoint is for the native client only, with a pinned key and address literals allowed. The web Reader never probes or selects a local endpoint; its candidates are cloud and proxy, in that order, and it reaches the Local Backend through the Proxy. (rules: `web-no-local`, `tls-pin`, `tls-web`)
- **dc-stale-limit** (the contract's author). An instance with peers that has not converged with at least one of them for more than 3600 seconds stops issuing and accepting grants, and refuses sends from exchanged sessions with 403 authorization_stale; its own sign-ins are unaffected. The limit is a parameter of this contract: changing it is a new version. (rules: `ses-stale`)
- **dc-session-life** (the contract's author). An exchanged session lasts at most 12 hours and never beyond the session it came from. That bounds how long a native client can fail over while the instance that issued its grant is unreachable; when it ends, the client exchanges again, or the user signs in. (rules: `ses-lifetime`)
- **dc-catalogue-visibility** (the contract's author). The catalogue is public in a public form that carries names, kinds and keys only, and never an address literal or a pinned key; the full form, with those entries, is given only with a session of the instance or with the invitation, and a signed-in client refreshes with its session. (rules: `cat-forms`)
- **dc-parameters** (the contract's author). The numbers in this profile (probe 15 s, down after 3, up after 3, hold-down 60 s growing to 900 s, degraded below 80 percent of 20 probes, and the rest of the parameters) are the starting values. They are kept until a measured trial gives a reason to change them; a change is a new version of the contract and of the cases that pin it. (rules: `sw-failback`, `sw-growth`, `sel-measured`)
- **dc-enrol-link** (owner, 2026-12-10 (as reported by the native app's coder, not quoted)). The native app enrols from a universal link or a QR code that carries the Deployment id and the bootstrap origin; a typed URL stays as a self-hosted single-endpoint mode. (rules: `inv-format`, `inv-qr`, `inv-typed`)
- **dc-invite-fragment** (the contract's author). The fields of an invitation sit in the fragment of an https URL, not in the query: the fragment never reaches the link host, so the Deployment id and the bootstrap origin stay out of that host's logs. A universal link hands the app the whole URL, fragment included. The host and the path are the app's and are not fixed by this contract. (rules: `inv-format`, `inv-fragment`)
- **dc-invite-fields** (the contract's author). An invitation has the version v=1, the Deployment id d, the percent-encoded bootstrap origin o, an optional invite token i and an optional genesis public key g, as & separated pairs. A repeated known field is refused, an unknown name is ignored, the whole is at most 2048 characters, and the refusal is one code of a closed list of seven. (rules: `inv-fields`, `inv-result`)
- **dc-invite-origin** (the contract's author). The bootstrap origin of an invitation is an explicit field validated on its own, and is not required to equal the origin of the link: a universal link works only on domains fixed in the app, so the link host is one project domain while each Deployment's bootstrap origin is its own, often self-hosted. (rules: `inv-origin`)
- **dc-invite-token** (the contract's author). The invite token is an opaque base64url value of 22 to 86 characters, presented only on the bootstrap catalogue fetch in the Mecon-Invite request header and never logged by a client. It is what entitles that fetch to the full catalogue form. (rules: `inv-token`, `cat-forms`)
- **dc-wire** (the contract's author, the texts confirmed on the contract's Issue). A signature is written as base64url without padding of its 64 raw bytes (86 characters), a pin as base64url without padding of the SHA-256 of the leaf certificate's DER SubjectPublicKeyInfo (43 characters). The grant request is an ordinary state-changing request with the session cookie (cookie, CSRF token, allowlisted Origin); the exchange carries a grant and no cookie and answers with the session cookie and the end of the session; an endpoint that is not active is checked and signed out of through the Reader API routes with its own cookie and token. Real vectors for each are in fixtures/wire.json. (rules: `wire-signature`, `wire-pin`, `wire-grant`, `wire-exchange`, `wire-endpoint-session`)
- **dc-invite-qr** (the contract's author). The QR payload is the invitation URL as text, with no scheme of its own, and the app parses the fragment of any https URL it scans, so that a code does not depend on the link domain. A typed https URL with no d field is not an invitation but a single self-hosted endpoint, and a typed http URL is refused. (rules: `inv-qr`, `inv-typed`)
- **dc-given-id** (owner, 2026-12-25). A Deployment taken over from another peer keeps the id its devices already pinned, which is not the hash of its genesis key. The invitation carries the genesis key (g), and a Reader enrolling from it accepts a catalogue whose genesis key equals g whatever the id is; a Reader enrolling from an invitation without g keeps the derived-id rule and refuses such a catalogue until it is given a new invitation. An enrolled Reader is unchanged. (rules: `inv-fields`, `cat-genesis`)

## Not established

- The cases run against a fake client and fake Backends only; the parts implemented in the public core, the facade and the web Reader are checked by their own tests, and no deployment runs them together.
- The cases run against a stand-in signature with the interface of Ed25519; fixtures/wire.json carries the real Ed25519 and SPKI-pin vectors, verified with node:crypto, but no client or Backend has been tested against them. Canonical form is RFC 8785 as in the coverage contract; the reference's sorted-key JSON agrees with it only for documents of objects, arrays, strings and integers, which these are.
- The behaviour of browsers for Private Network Access, an installed app opening another origin in a new window, a handoff over a window message, popup blocking, and priming in a partitioned hidden frame is described, not tested.
- Whether the tunnel of the Proxy preserves the Host the instance signs is not established; the Proxy contract does not say.
- The measured availability, round trip and probe cost of real endpoints are unknown; the numbers are reference values.
- The universal-link domain, its association file and the rendering and scanning of a QR code belong to the app and are not specified or tested; the cases parse text. The reference stands in for presenting the invite token with a flag on the catalogue fetch; the header itself is described, not exercised.
- Convergence among peers and ids stable across peers belong to the unpublished federation contract; id scope is only what an instance claims.
