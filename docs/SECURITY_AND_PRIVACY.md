# Security, privacy and authorization — target

**Public product contract.** No implementation or audit is claimed by this document.

## Three independent authorities

1. **Deployment Admin** manages accounts, brokers, sources, infrastructure and operational metadata.
2. **Fleet Owner** manages owned devices and their assignment/configuration/telemetry/sharing.
3. **Device User** may read and send messages for assigned identities and authorized channels.

They are composable, not mutually exclusive. Neither Admin nor Fleet Owner inherits private message access to identities assigned to other users. Backend authorization is enforced server-side. A user can have at most five assigned devices; each device has at most one assigned user.

## Key and message custody

Companion is canonical holder of MeshCore identity keys. A Backend may hold an explicitly delegated copy for authorized online messaging. Reader never stores private keys. Delegated receive identities are receive/decrypt/ACK, not send-as. Device management authority, MQTT transport credentials and message decryption permissions remain separate.

**Hosting limitation:** application isolation prevents administrator **APIs** from reading private user content, but an operator controlling the running Backend and storage is not cryptographically blind. Do not claim end-to-end operator-proof secrecy for hosted Backend decryption.

## Observations

Raw packets and public metadata may be exposed only by source/owner policy; decryption requires separate authorization. Administrator-managed public sources are available to deployment members. Reciprocal fleet sharing is whole-fleet, off by default, optional anonymous, with non-sharing owners unable to consume other fleets' contributions. Withdrawal stops new sharing; historical legitimate contributions persist under retention.

## Sessions, revocation and offline

Invitation-only multi-user service; passkeys and magic links (when email configured), 30-day device sessions with immediate revocation. Disabled users lose access immediately; recoverable data retention 30 days before deletion, devices unassigned. Offline Reader later requires trustworthy local unlock and encrypted cache; otherwise account-independent public shell only. Offline authorization leases expire into read-only private cache; queued drafts require explicit confirmation after reauthentication. Browser storage eviction cannot be guaranteed; never silently delete unique drafts.

## Transport and recovery

HTTPS for Reader APIs (REST, with server-sent events for updates), signed device authority separate from broker auth, mutual authenticated Backend federation, protected continuity packages and separately controlled cold Recovery. The internal contract routes between a Reader facade and a core (session lookup and reader-core, gated by a per-deployment service token) belong on a private network only and must never be reachable through a public reverse proxy; the facade reads that token from a mode-600 file. No public secrets, private instance addresses, production messages or credentials in public docs/issues.

## Endpoint trust and the Proxy (target)

Target design for the [four deployment profiles](DEPLOYMENTS.md). None of it is shipped or audited.

- **Endpoint trust.** A Reader trusts an endpoint only through an authenticated endpoint catalogue with stable Deployment and instance identifiers and verified TLS; an endpoint that merely answers is not trusted. The draft [`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md) states the signed catalogue (a Deployment id that proves its first root key, root rotation by a chain of links, a public and a full form), enrollment from an invitation with no trust on first use, and an identity proof by challenge for every endpoint; it is interface only and not built. A cross-Deployment endpoint is never accepted.
- **Origin, cookie and CSRF.** Each instance keeps its own origin and its own session cookie (secure, HttpOnly); a session on one instance is not valid on another. The draft states how a native client moves between instances (a one-use grant exchanged for the audience instance's own session) and that a web Reader instead signs in at each origin it uses. CSRF tokens and Origin checks stay at each Backend and are unaffected by the Proxy; the Proxy must forward, not rewrite, the browser Origin it received. CORS is an explicit allowlist per instance. Each origin is its own web app with its own cache; a move to another origin hands over drafts and attempt records and rebuilds the cache from the Backend. The owner decided (2 December 2026) that the web Reader fails over across origins by navigation with a handoff and a visible notice, which may leave an installed app window, and that a Local Backend endpoint is for the native client only, so a browser reaches it through the Proxy. Not tested in any browser.
- **Revocation.** Disabling a user, ending a session or reassigning a device takes effect immediately at every endpoint that is reachable. A peer that cannot be reached, or a cached session on a partitioned peer, learns of a revocation only when it next converges, so stale authorization under partition is a stated risk. The draft bounds it: an instance with peers that has not converged for more than 3600 seconds stops issuing and accepting grants and refuses sends from exchanged sessions; an exchanged session lasts at most 12 hours. These are cases against a fake client, not evidence about a real deployment. Offline revocation can be no faster than the lease (see below).
- **Offline leases.** The maximum offline lease is 7 days, renewed whenever the Reader is online, verified offline against the issuing instance; a lease names its identities and operations and is not extended by the Reader. How a lease issued by one peer is recognised by another is unresolved. See the [Reader MVP2 design](READER_MVP2_DESIGN.md).
- **Proxy TLS visibility.** Standard HTTPS termination at the Proxy is acceptable initially. The Proxy operator can therefore see the plaintext HTTP of the routes it carries, including session cookies and message content in Reader traffic. This is a stated limitation: the Proxy gets no application authority, stores nothing durable, logs neither payloads nor credentials, forwards only allowlisted public routes, re-encrypts into the tunnel, and every request is authorized again by the Backend. No confidentiality from the Proxy operator is claimed. The MQTT broker path is separate: it carries opaque, signed device traffic and does not terminate application sessions.
- **Threat model covered by the Proxy contract.** Route hijack and tunnel registration impersonation, cross-tenant routing, server-side request forgery through forwarding, resource exhaustion and slow-client abuse, credential theft and rotation, and a malicious or compromised Proxy operator (limited to what it terminates). The draft [`proxy/v1`](../contracts/proxy/v1/README.md) states the refusals at the interface level and carries negative security cases against a fake Proxy: internal routes refused, cross-tenant routing refused, unauthenticated and impersonating registrations refused, oversized bodies and headers refused, and route hijack attempts. These are conformance cases for a future implementation, not evidence about one: no Proxy exists, and nothing has been tested against a real one.
- **No duplicate sends.** A client sends a message to one endpoint at a time; an attempt carries a stable identity; an uncertain outcome is shown as unknown and is never retransmitted automatically, including after a failover or recovery. The draft binds an attempt to the instance it was first posted to and never posts it to another, so the client does not cause a duplicate across peers; a user who makes a new attempt can still cause one, and cross-peer prevention of that is not claimed.
- **Encrypted cache.** The Reader's bounded cache stays encrypted and locally unlocked, per account and per origin; a failover to another origin does not read it implicitly.
- **Coverage privacy.** Coverage uploads need scoped ingestion credentials and consent; they carry no raw message content; every record has a retention and deletion rule that converges as a tombstone; nothing is shared across Deployments by default; and the stateless Proxy neither stores nor logs upload payloads. The mechanics are in the draft [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md); it states the retention, tombstone, contact-key, credential-scope, consent and reader rules decided on 2 December 2026.

### App offline versus Backend offline

- **Backend offline:** the Reader app is loaded but no endpoint answers or authorizes. The Reader shows cached read-only data and, with a valid lease and local unlock, may send through a locally attached BLE or USB Companion (an explicit local path).
- **App offline:** the Reader app itself cannot be loaded or has no network at all. Only the already-installed shell and unlocked cache are available. A Backend being up does not help.
- A Backend being down never reads as "message not sent", and a failed local attempt never silently routes to a Backend.

## Reader MVP2 offline continuity and desktop USB (approved target)

After the P3 Reader MVP, the Reader supports encrypted bounded offline cache, trusted local unlock, Backend-issued scoped offline leases, and **direct desktop Chromium Web Serial** to a Companion. With a valid lease, an authenticated and locally unlocked user may send/receive through authorized **BLE or USB** while the Backend is unreachable. Lease expiry blocks outbound local actions; locally unlocked private cache becomes read-only. Browser USB is separate from the headless USB-to-MQTT Connector. Updates require user-confirmed activation and safe draft/attempt-preserving migration. The private Backend remains online authority; no functionality or hardware support is claimed verified. See [Reader MVP2 design](READER_MVP2_DESIGN.md) and [ADR](ARCHITECTURE_DECISIONS.md).
