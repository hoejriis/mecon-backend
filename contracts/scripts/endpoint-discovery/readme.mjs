// Generates README.md from profile.json and the case files. Run by gen-endpoint-discovery.mjs.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DIR, emit, readJson } from './common.mjs';
const P = readJson('profile.json');
const counts = Object.fromEntries(readdirSync(join(DIR, 'cases')).filter((f) => f.endsWith('.json') && !f.includes('schema')).map((f) => [f, readJson('cases/' + f).cases.length]));
const total = Object.values(counts).reduce((a, b) => a + b, 0);
const pr = P.parameters;
const bc = P.browser_constraints.map((b) => `| \`${b.id}\` | ${b.constraint} | ${b.effect} |`).join('\n');
const rules = P.rules.map((r) => `- \`${r.id}\`: ${r.text}`).join('\n');
const md = `# Endpoint discovery and failover contract v1 (draft)

The versioned interface for how a Reader, the web Reader and a future native app, learns which endpoints of its Deployment it may use, proves each one is genuine, holds a session on each, chooses one, and moves between them without losing a draft, an event or the identity of a send. Version \`${P.version}\`.

**Draft, implemented in part, not deployed.** The public core signs and serves the catalogue and the identity answer and issues and accepts grants for the session exchange; the Reader API facade serves the catalogue and identity routes and the two exchange routes; the web Reader verifies the catalogue, probes identities, chooses an endpoint and hands over between origins. Not built: the Proxy, a native client, the full form of the \`Mecon-Invite\` header for a bootstrap fetch and a convergence marker from federation (so no instance is ever stale). The cases here are synthetic and run against a fake client and fake Backends of a made-up world, never a real one. Every name in the fixtures uses a reserved example domain or a documentation or private address, and every key in the cases is a label for a stand-in signature; the real Ed25519 vectors are in \`fixtures/wire.json\`. Where the web Reader cannot do something a native app can, this document says so ([browser constraints](#what-a-browser-can-and-cannot-do)); the choices made, three by the owner and four by the contract's author, are under [decided](#decided-2026-12-02) and none is open.

It changes none of the contracts it builds on, [Reader API](../../reader-api/v1/openapi.yaml), [session lookup](../../session-lookup/v1/openapi.yaml), [Reader core](../../reader-core/v1/openapi.yaml) and the [Proxy](../../archive/proxy/v1/README.md): see [what stays unchanged](#what-the-existing-contracts-keep).

| File | What it is |
| --- | --- |
| \`profile.json\` | The contract: the endpoint kinds, parameters, refusal reasons, routes, browser constraints, the numbered rules the cases exercise, what stays unchanged, what the Reader must change, what is needed from other contracts, the decisions and what is not established. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/catalogue.schema.json\` | The signed endpoint catalogue. |
| \`schemas/identity.schema.json\` | The signed identity answer to a challenge. |
| \`schemas/grant.schema.json\` | The session exchange grant and the two bodies that carry it. |
| \`schemas/wire.schema.json\` | The shape of \`fixtures/wire.json\`. |
| \`schemas/handoff.schema.json\` | What a web Reader hands to the next origin. |
| \`schemas/invitation.schema.json\` | What a client holds after parsing an invitation. |
| \`fixtures/world.json\` | The made-up world: two Deployments, three instances, five endpoints and the signed catalogues they can serve, including forged and damaged ones. |
| \`fixtures/wire.json\` | Real Ed25519 and SPKI-pin test vectors from fixed synthetic seeds (a root-chain link, a full and a public catalogue, an identity answer, a grant, a pin) with the exact canonical bytes each signature covers, and the request and answer shapes of the grant, the exchange, the session check and the sign-out of an endpoint that is not active. The validator verifies each with node:crypto. |
| \`fixtures/examples.json\` | A golden example of each document, and documents each schema must refuse. |
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
| \`cases/catalogue.json\` | ${counts['catalogue.json']} cases: signing, the Deployment id, rollback, refresh, revocation, expiry, root rotation, unsafe origins and limits. |
| \`cases/trust.json\` | ${counts['trust.json']} cases: the identity challenge and each way it fails, pinned keys for a native client, what a web client cannot pin or probe. |
| \`cases/sessions.json\` | ${counts['sessions.json']} cases: per-endpoint sessions, the exchange and its refusals, revocation, sign-out, stale authorization, lifetime, sign-in again. |
| \`cases/selection.json\` | ${counts['selection.json']} cases: the order, sessions, measured demotion, equals, no endpoint. |
| \`cases/switching.json\` | ${counts['switching.json']} cases: failover, return with hold-down and its growth, a send in flight, roaming, restart. |
| \`cases/reconcile.json\` | ${counts['reconcile.json']} cases: event cursors and snapshots across origins and instances. |
| \`cases/commands.json\` | ${counts['commands.json']} cases: sends, ambiguous outcomes, no resend to another instance, user checks and new attempts, the web handoff. |
| \`cases/invitation.json\` | ${counts['invitation.json']} cases: the invitation link and its fields in the fragment, the bootstrap origin apart from the link host, each refusal, the QR payload, a typed URL. |
| \`cases/negative.json\` | ${counts['negative.json']} cases: internal routes never requested; nothing of another Deployment used. |

${total} cases in all.

## The three endpoint kinds

A Deployment's [profile](../../../docs/DEPLOYMENTS.md) fixes which of these exist. A Reader may know all three, and a Cloud Only or Local Only Deployment knows fewer.

| Kind | What it is | Instance |
| --- | --- | --- |
| \`local\` | A Local Backend reached directly, by a name or an address on the local network. | The Local Backend. |
| \`cloud\` | A Cloud Backend: a full peer with its own database, no privileged primary. | The Cloud Backend. |
| \`proxy\` | The Local Backend reached through the Proxy over its outbound tunnel. | **The same Local Backend as the local endpoint.** Only the origin and the path differ. |

The preference is the owner's: direct trusted local, then cloud, then local through the Proxy. A \`local\` and a \`proxy\` endpoint share one instance, one database and one set of event cursors, but not one origin, one cookie or one cache.

## Endpoint catalogue

\`GET /.well-known/mecon/endpoints/v1/catalogue\` returns one signed document, the same from every full instance of the Deployment (\`schemas/catalogue.schema.json\`, example in \`fixtures/examples.json\`).

- **Identity.** \`deployment_id\` is \`dep_\` and the first 32 hex digits (128 bits) of the SHA-256 of the 32 raw bytes of the genesis public key, the base64url text decoded first. A derived Deployment id therefore proves its first root key, and a document that carries the right id but another key, even one with the same name, is refused. A Deployment taken over from another peer has a given id instead, and its invitation carries the genesis key (see [Invitations](#invitations)). A public key is written as base64url without padding (43 characters); the document is signed over its RFC 8785 (JCS) canonical form, without the signature.
- **Signed by the root key.** The signature covers every other field. Where the document came from is irrelevant: an endpoint that answers a catalogue is not thereby trusted, and a catalogue served by a cloud instance for a local one is as good as one served by the local one.
- **Instances.** Each entry has a stable \`instance_id\` and the public key that instance signs with. A \`local\` and a \`proxy\` entry of one Local Backend carry the same \`instance_id\` and key.
- **Version and expiry.** \`version\` only rises; a lower one is a rollback and is refused; the same version is accepted again only if its canonical form is identical to the held one of the same form, and a different document under the same version is refused as a version conflict (it may be a mistake, or a key holder showing different endpoints to different clients). An identity answer names the catalogue version the instance serves: a client that sees a higher version than it holds fetches it from that endpoint at once, before any credential goes anywhere in that round, so a client that was offline during a revocation learns of it on its first contact with any honest endpoint; an endpoint that advertises a version it cannot show is refused. The validity is at most 30 days. Past its expiry a catalogue is stale and its endpoints are still used (a Reader that has been offline is not locked out); 90 days after that it is dead and nothing is used until the client is enrolled again.
- **Rotation.** The root key changes by a chain of links, each signed by the key before it. A client enrolled earlier follows the links from the root it holds. A client enrolled after follows them from the genesis key. A catalogue signed by a key with no chain from the root held, or by a root already replaced, is refused. A compromised root key is not recoverable by this mechanism: the Deployment re-enrols its clients.
- **Revocation and removal.** \`revoked_instances\` and an absent endpoint make the client forget it at once: no probe, no session. A new endpoint is adopted and must pass the identity proof before any credential goes to it.
- **Limits.** At most 8 endpoints, each id once, only the three kinds, origins that are \`https\` with a host and an optional port, nothing else.

## Bootstrap and enrolment

A client starts with an invitation that carries the Deployment id and one bootstrap origin, in the format of [Invitations](#invitations) (rules \`inv-format\` to \`inv-result\`). It fetches the catalogue from the bootstrap origin and accepts it only if the document names that Deployment id, its genesis key is the one the invitation carries (field \`g\`) or, when the invitation carries none, the id is the hash of the genesis key, the chain leads to the root key and the signature verifies. The origin's own TLS certificate is checked as for any web request, but the catalogue does not depend on it. There is no trust on first use: a catalogue that merely answers, or is signed by a key neither the invitation nor the id proves, is refused. A Reader enrolled from an invitation without \`g\` keeps refusing the catalogue of a Deployment whose id is given, not derived, and needs a new invitation that carries \`g\`. After enrolment the client signs in at the endpoint it reached (the existing Reader API login), and then the exchange below obtains the rest.

## Invitations

An invitation is how a client learns which Deployment to enrol in and where to fetch its first catalogue. The native app enrols from a universal link or a QR code; a typed URL is kept as a self-hosted single-endpoint mode (see [decided](#decided)).

- **An https URL, fields in the fragment.** The host and path of the link belong to the app's universal-link domain and are not fixed here; a client reads only the fragment. The fragment never reaches the link host, so the Deployment id and the bootstrap origin stay out of that host's logs, and a universal link still hands the app the whole URL. The fields are \`&\` separated \`name=value\` pairs, the values percent-encoded (RFC 3986). The whole invitation is at most ${P.invitation.max_length} characters.

| Field | | Meaning |
| --- | --- | --- |
| \`v\` | required | The format version, \`${P.invitation.format_version}\`. Any other value is refused as \`unsupported_version\`. |
| \`d\` | required | The Deployment id, \`dep_\` and 32 lowercase hex digits. |
| \`o\` | required | The bootstrap origin, percent-encoded. Decoded it is \`https://\`, a lowercase host and an optional port, nothing else. It is validated on its own and need not equal the origin of the link. |
| \`i\` | optional | An opaque invite token, base64url without padding, 22 to 86 characters. |
| \`g\` | optional | The genesis public key of the Deployment, base64url without padding, 43 characters. A Reader enrolls a catalogue whose genesis key equals it, whatever the id is; with no \`g\` the id must be the hash of the genesis key. |

- **Repeats and unknown names.** A known field that appears twice is refused as \`repeated_field\`; a name that is not known is ignored.
- **The invite token.** A client presents \`i\` only on the bootstrap catalogue fetch, in the \`${P.invitation.token_header}\` request header, and never logs it. It is what entitles that fetch to the full form of the catalogue.
- **The QR code.** Its payload is exactly the invitation URL as text. A client that scans a code inside the app parses the fragment of any https URL in the same way, whatever the host of the link.
- **A typed URL.** An https URL with no \`d\` field in its fragment is not an invitation: the client treats its origin as one self-hosted Deployment with a single endpoint, outside the signed-catalogue flow. A typed URL with a \`d\` field is read as an invitation. A typed http URL is refused.
- **The result** is the Deployment id, the bootstrap origin, the invite token (or null) and the genesis key (or null), or one refusal of: ${P.invitation.refusals.map((x) => '`' + x + '`').join(', ')} (\`schemas/invitation.schema.json\`). The checks run in the order https, length, version, repeats, \`d\`, \`o\`, \`i\`, \`g\`.

## Wire details

What a native client needs to write bytes against a Backend; \`fixtures/wire.json\` carries a vector for each (rules \`wire-key\` to \`wire-endpoint-session\`).

- **Signature text.** ${P.wire.signature.text}: a catalogue, a link of the root chain, an identity answer and a grant. It covers the UTF-8 bytes of the ${P.wire.canonical_form}. A public key is ${P.wire.public_key.text}; the Deployment id is derived from the genesis key's raw bytes.
- **Pin text.** A \`pinned_spki\` pin is the ${P.wire.pin.text}.
- **Full catalogue form.** Given with the \`${P.invitation.token_header}\` header on the bootstrap fetch, or with the session cookie of that instance's origin; a request with neither gets the public form.
- **Grant request.** ${P.wire.grant_request}. The Reader API's rule for a state-changing request with the cookie applies unchanged.
- **Exchange.** ${P.wire.exchange}.
- **An endpoint that is not active.** ${P.wire.endpoint_session}.

## Proving an endpoint

\`GET /.well-known/mecon/endpoints/v1/identity?nonce=<nonce>\` returns an answer (\`schemas/identity.schema.json\`) signed by the instance key the catalogue lists for that endpoint. The client sends a fresh nonce on every probe and requires: the pinned Deployment id, the catalogue's instance id, the host it asked, its own nonce and a good signature. Any other answer marks the endpoint \`refused\`, and a refused endpoint is sent nothing: not a cookie, not a grant. The reasons are \`deployment_mismatch\`, \`instance_mismatch\`, \`host_mismatch\` (a relay, such as an endpoint that forwards the genuine answer of another, is caught because the signed host is the other one), \`nonce_mismatch\` (a replayed answer) and \`bad_signature\`; a pinned endpoint adds \`pin_mismatch\`. A refusal is not permanent: the next right answer clears it. The answer also carries \`authz_age_s\`, how long since the instance converged with a peer, and \`id_scope\`, whether it promises ids that are stable across the peers of the Deployment.

An instance behind the Proxy signs the host name the Proxy presented to it. A relay cannot reuse a genuine answer for another host, because the signed host would not match; the Proxy can still read the traffic it terminates, which the Proxy contract states and this one does not change.

## What a browser can and cannot do

The web Reader is a page loaded from one origin. Everything below follows from what a page may do. The native client has none of these limits, and where it is not subject to one, the table says so.

| Id | Constraint | Effect on this contract |
| --- | --- | --- |
${bc}

Taken together:

- **A web Reader works on the origin it was loaded from.** Its authenticated calls go there and nowhere else. It can read the catalogue and the identity answer of other endpoints cross-origin, without credentials, to monitor them. It cannot hold a session on another origin from the same page.
- **A web Reader fails over by opening a new window.** To move to an endpoint of another origin it opens that origin in a new window and hands over its state to it; the window left stays open and says the Reader continued in the other window (see [the handoff](#pwa-origin-and-cache-continuity)). It needs a session at that origin; it does not exchange silently, so an origin it has not signed in at needs a sign-in.
- **A web Reader never uses a Local Backend endpoint.** It does not probe one and does not select one, whatever its state: the owner decided that the Local Backend endpoint is for the native client, with a pinned key and address literals allowed. The web Reader's candidates are the cloud and the proxy, in that order, and it reaches the Local Backend through the Proxy.
- **A native client** can pin a key, use an address literal, keep a session at every endpoint at once, switch in the same process and, if it chooses, discover endpoints on the local network. It still verifies each by the catalogue and the identity proof.

## Sessions

- **One session per endpoint.** A session belongs to the instance that issued it and to the origin the cookie was set for. The cookie of one origin is never sent to another (\`ses-per-endpoint\`); the existing cookie, CSRF token and Origin rules of the Reader API apply at each endpoint unchanged.
- **Exchange (native).** While signed in at the active endpoint, the client asks it for a one-use grant for each other instance that is up, or for another origin of the same instance (\`POST /api/endpoints/v1/grants\`), and presents it to that endpoint (\`POST /api/endpoints/v1/exchange\`), which creates its own session and sets its own cookie as the login does. A grant is signed by the issuing instance, names the audience, the user, a unique id and the session it came from, and lives at most ${pr.exchange_ttl_s} seconds. The audience accepts it once, only if the issuer is an instance of the same Deployment, and only for a user it authorizes itself. The exchanged session ends with the session it came from or after ${pr.exchanged_session_max_s / 3600} hours, and is exchanged again from the active endpoint. A session found to be rejected is dropped and exchanged again.
- **Sign in again.** If the client has no session at an endpoint and no signed-in endpoint to exchange from, it asks the user to sign in there; it sends nothing in the meantime and keeps its drafts. A magic-link sign-in needs the user's mail; if only a local endpoint is reachable and the mail path is not, the user cannot sign in until the exchange or the mail path works. That is a stated cost, not hidden.
- **Revocation.** Signing out revokes the session at every endpoint that answers and queues the rest for retry. A user disabled at one instance stays signed in at the others until the instance converges: a session held for a non-active endpoint is checked on each probe, so a rejected one is found at once; an exchange to a disabled user is refused. Revocation is no faster than convergence among peers, and no faster than a session's lifetime for an instance that cannot be reached.
- **Stale authorization.** An instance that has peers and has not converged with any of them for more than ${pr.stale_authz_s} seconds refuses to issue or accept a grant and refuses a send from an exchanged session with \`403 authorization_stale\`, a definite refusal; its own sign-ins are unaffected. A Deployment with no peers has no such state.

## CORS, CSRF and cookies

The authenticated Reader API stays same-origin, with the host-only secure session cookie, the CSRF token and the Origin allowlist of the Reader API, per instance and per origin. The only cross-origin routes are the catalogue and the identity answer, which are public, read without credentials, answer any origin and, on a private-network origin, a Private Network Access preflight. The exchange route is same-origin and takes a grant instead of a cookie; it is protected by the grant, the Origin allowlist and the audience check. Each instance's Origin allowlist must name every origin it serves, the Proxy's included, and the Proxy must forward the Origin and Host it received, not rewrite them.

## PWA origin and cache continuity

Each endpoint origin is its own web app: its own install, service worker, IndexedDB, encrypted cache and drafts. Nothing is shared and nothing is read across origins without being handed over. The consequence is a deliberate one:

- The cache of one origin is never read by another. The new origin takes a snapshot from the Backend and rebuilds.
- A move to another origin takes a **handoff** (\`schemas/handoff.schema.json\`): the Deployment id, the endpoint left and entered, the drafts (id and text) and for each attempt its state and the instance it is bound to. It carries no credential, session id or cursor. The receiver checks that the origin left is one its own verified catalogue lists, and imports an attempt as it was: a posting attempt arrives ambiguous, and the receiver posts nothing.
- **What protects the handoff.** Nothing seals it: the cache key of one origin is useless to another, and a key sent in the same message would protect nothing. Its protection is the transport: a window message between two windows of the app, sent with the receiver's origin as the target and accepted only if the sender's origin is in the receiver's verified catalogue, so a page of another origin cannot receive or inject it; it is never put in a URL, in storage or in a message to any other origin. The threat covered is a page of another origin, or a script in neither app, reading or forging it. It does not cover a script running inside either of the two origins, which could read the same drafts from that origin anyway, nor the user's own device. The handoff itself runs between two top-level windows, the opener and the window it opened. A hidden frame is used only to prime another origin, so each origin allows framing by the other catalogue origins and nothing else. How reliably browsers and installed apps allow this is not established.
- Every endpoint origin's shell and service worker must be installed before it is needed, since an outage of the origin left is exactly when the new one cannot be fetched. Enrolment primes each one.
- A native client has one store per Deployment, so none of this applies to it.

## Monitoring and choosing

All numbers are reference values the cases pin; see [decided](#decided).

| Parameter | Value |
| --- | --- |
| Probe interval, each configured endpoint | ${pr.probe_interval_s} s; 30 s then ${pr.probe_backoff_max_s} s while none is up; every endpoint is probed again at once on a network change; no jitter in the reference; a client adds its own |
| Down after | ${pr.down_after} consecutive failed probes; the active endpoint also at once on a refused or closed connection (a path that stops answering is seen by the probes, at most 45 s later; an event stream's own 50 s silence rule in the Reader API is unchanged and only ever agrees) |
| Up (return) after | ${pr.up_after} consecutive successful probes |
| Hold-down for a return | ${pr.hold_down_s} s up and ${pr.hold_down_s} s on the current endpoint |
| Growth | doubled for each loss of that endpoint within ${pr.early_failure_s} s of connecting to it, to ${pr.hold_down_max_s} s; reset after ${pr.stable_reset_s} s on it |
| Degraded | up, but under ${pr.degraded_below * 100} percent of the last ${pr.window} probes answered (at least ${pr.window_min}) |
| Catalogue refresh | at once when an identity answer names a higher version (so within one probe interval), and when the user asks |

**Choice.** Only endpoints that are up are candidates, and while any candidate has a live session only those with one. The order is local, then cloud, then proxy (a web client has no local candidate, so cloud then proxy); within a kind the lower measured round trip, then the endpoint already in use, then the id. A degraded endpoint ranks after every healthy one of any kind: the owner's order is kept, and measurement can only demote an endpoint, never promote a lower kind above a healthy higher one. An endpoint that fails identity, or that a web client may not use, is never ranked.

**Failover has no hysteresis, return has.** A lost active endpoint is replaced at once by the best candidate. A better one is returned to only after it has answered three probes in a row, has been up for the hold-down, the client has been on its current endpoint for the hold-down, and no send is in flight. A better endpoint that answers every other probe never reaches three in a row and is never returned to. There is one active endpoint at a time and commands go to it alone; the other endpoints receive probes, session checks and exchanges, never a command.

**Failure modes.**

- *Partition of the client:* with no endpoint reachable the state is \`no_endpoint\`, the app and its cache are still there, drafts are kept, nothing is sent, and probing slows and then returns at once when the network changes. This is not a Backend outage.
- *Partition between Backends:* each peer keeps serving its own state; the client uses the active one only. Past the staleness limit see [stale authorization](#sessions).
- *Restart of a Backend:* the connection is lost, the client fails over, and returns after the hold-down; sessions an instance did not keep are found rejected and exchanged again. The Reader API's existing CSRF refetch is unchanged.
- *Restart of the client:* the catalogue, sessions, cursors, drafts and attempts are kept; the first choice follows the first probes with no hold-down.
- *Roaming:* a network change probes everything at once; an unreachable local endpoint is replaced by failover, and returned to after the hold-down once it is reachable again.

## Events

An event cursor belongs to the user and the instance, not the origin. The client keeps one per instance, persisted, and resumes with it whenever it returns to that instance by any origin, local or through the Proxy. It never presents a cursor to another instance, which would not know it. On the first connection to an instance the client takes an authorized snapshot and then opens the stream; a cursor the instance has dropped is answered as expired and the client takes a snapshot again. Rows held from another instance are merged by id only if the new instance's identity answer says \`id_scope: deployment\`; otherwise they are kept apart as unproven. Which ids are stable across peers belongs to the federation contract, which is not published.

## Sends

- **One endpoint.** A send goes to the active endpoint, never to two. A client that watches both Internet endpoints does not write to both.
- **Identity.** The draft id, the attempt id, the idempotency key and the body never change across a switch.
- **Ambiguous.** A send with no usable answer, or in flight when the connection is lost, is ambiguous. The Reader API already allows the same attempt to be posted again to the same Backend, which deduplicates it; this contract allows at most two such reposts, at ${pr.repost_delays_s.join(' and ')} seconds, only while that instance is active.
- **Bound.** An attempt is bound to the instance it was first posted to. It is **never posted to another instance**, automatically or at a switch, however long it stays ambiguous. A user who wants to know where it stands uses the check-outcome action, which posts the same attempt again, by that action, to an endpoint of the same instance; a user who wants to send again makes a new attempt with a new id, naming the old, and the interface says the first may still arrive. Nothing is ever retransmitted automatically across peers: "never resent automatically" in this repository means never to another Backend, while the same attempt may be posted again to the same Backend, which deduplicates it.
- **Definite.** Only a 4xx answer ends an attempt as rejected, including \`authorization_stale\`. Drafts are never discarded or sent by a switch, a sign-in request or a restart.
- **Duplicate prevention across peers is not claimed.** Two peers that have not converged may each hold an attempt with the same key if a user makes a new attempt. The contract stops the client from causing it by itself; it does not stop a user.
- **The shared rule.** What the peers do about an attempt that more than one of them has accepted, and about a partition, is the [cross-peer sends](../../cross-peer-sends/v1/README.md) contract. It changes none of the client rules above.

## What the existing contracts keep

The versions this contract builds on are \`builds_on\` in \`profile.json\`. The Reader API, the session lookup and reader-core are pinned there by major version (\`${P.builds_on.reader_api}\`, \`${P.builds_on.session_lookup}\`, \`${P.builds_on.reader_core}\`); the draft number of each is read from \`info.version\` in \`../../reader-api/v1/openapi.yaml\`.

${['reader_api', 'session_lookup', 'reader_core', 'internal_routes'].map((k) => `- **${k.replace('_', ' ').replace('_', '-')}.** ${P.unchanged[k]}`).join('\n')}

The routes this contract adds are the four in \`profile.json\`, under \`/.well-known/mecon/endpoints/v1/\` and \`/api/endpoints/v1/\`. The client requests only the four prefixes it names (Reader API, the authorized observations, these two): an internal route, a path with dot or encoded segments or a doubled slash is never requested, and a catalogue origin cannot carry a path.

## What the Reader would change

${P.reader_changes.map((x) => `- ${x}`).join('\n')}

## Needs from other contracts

This contract does not edit them.

${P.needs_from_other_contracts.map((x) => `- **${x.contract}.** ${x.need}`).join('\n')}

## Rules

The cases cite these ids; every one is cited.

${rules}

## Cases and the fake harness

\`endpoint-discovery-reference.mjs\` is a fake client (catalogue check, challenge, monitor, selector, sessions, exchange, stream, sends) and a fake world (instances, endpoints, a path to each, sessions, events), one tick per second. \`validate-endpoint-discovery.mjs\` replays every case against them. A future implementation replays the same case files through its own adapter: the verbs a case uses are \`enrol\`, \`fetch_catalogue\`, \`identity_requests\`, \`advance\`, \`advance_until\`, \`jump\`, \`net\`, \`instance\`, \`roam\`, \`lossy\`, \`serve_identity\`, \`clear_identity\`, \`serve_catalogue\`, \`refresh_catalogue\`, \`swap_pin\`, \`login\`, \`exchange\`, \`disable_user\`, \`converge\`, \`partition\`, \`heal\`, \`logout\`, \`draft\`, \`send\`, \`resolve\`, \`recheck\`, \`new_attempt\`, \`emit\`, \`restart_client\`, \`request\` and \`check\`; the expectations are the contract, and an expectation lists only what it asserts.

The validator refuses a case that could pass without proving anything: a step that asserts nothing (other than time passing and set-up), a case that does not end on an assertion, a refusal with no later control step that shows the same thing accepted, a case citing no rule or a rule that does not exist, and a rule, refusal reason, switch kind or state no case asserts. The mutation check (\`scripts/mutation-endpoint-discovery.mjs\`) breaks each rule of the reference once and each check of the validator once and requires a test to fail for each. \`MUTATION_SHARD=i/n\` runs the i-th of n parts of the selected mutants; CI runs the set in four parts.

## Decided

${P.decisions.length} decisions, each a rule that the cases pin. Three were put to the owner and answered on 2026-12-02, one on 2026-12-10 and one on 2026-12-25, and one of the 2026-12-02 answers was revised by the owner on 2026-12-13; ${P.decisions.length - 5} were the contract's author's to make under the technical design of session and origin trust and switching and of the invitation. Changing one is a new version. No question is open.

${P.decisions.map((d) => `- **${d.id}** (${d.by}). ${d.decision} (rules: ${d.rules.map((x) => '`' + x + '`').join(', ')})`).join('\n')}

## Not established

${P.not_established.map((x) => `- ${x}`).join('\n')}
`;
emit('README.md', md);
