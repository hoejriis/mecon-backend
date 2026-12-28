# MECON architecture decision register

**Authority:** accepted product and architecture decisions of the MECON project, as reflected in the linked public specifications. Decisions describe the **target**, not a statement that every capability is shipped. For implementation availability see [capabilities](https://github.com/hoejriis/MeshContinuum/blob/main/docs/CAPABILITIES.md).

## How to use this register

1. Read this register before reopening architectural questions. Accepted decisions are defaults unless explicitly superseded by the project maintainers.
2. Detailed normative specifications and API contracts remain authoritative for field-level behavior; reconcile contradictions rather than silently picking one.
3. When a decision changes, record the old and new decision, rationale and affected specifications; update all affected documents and issues.
4. Do not record an unverified proposal as an accepted decision. Mark uncertain details **Open / verification required**.
5. Public documentation must not expose internal implementation repositories, issue IDs, priorities, credentials, private keys or customer data.

## Accepted decisions

| ID | Area | Accepted decision | Detailed reference |
|---|---|---|---|
| ADR-001 | Product independence | MECON is an optional, self-hostable/hosted layer over MeshCore. Native radio messaging continues without MECON; the public firmware is independently usable by other managers. | [Product target](https://github.com/hoejriis/MeshContinuum/blob/main/docs/PRODUCT_TARGET.md) |
| ADR-002 | Deployment | A Deployment is a long-lived administrator/trust domain with its own cryptographic authority. It can contain **multiple fleets, users and Backend instances**; a Deployment is **not** synonymous with one fleet. | [Target architecture](TARGET_ARCHITECTURE.md), [Product target](https://github.com/hoejriis/MeshContinuum/blob/main/docs/PRODUCT_TARGET.md) |
| ADR-003 | Roles | Instance Admin, Fleet Owner and Device User are composable capabilities, not mutually exclusive account types. Instance administration does not automatically confer fleet ownership or device-use rights. | [Roles](ROLES_AND_PERMISSIONS.md), [Access](ACCESS_MODEL.md) |
| ADR-004 | Device assignment | A device belongs to exactly one fleet and is assigned to **at most one Device User**; Companions are not concurrently shared. On enrollment, assignment defaults to a Fleet Owner unless explicitly assigned otherwise. A Device User can have **up to five assigned devices**. Fleet ownership, physical management and messaging access are distinct. | [Access](ACCESS_MODEL.md) |
| ADR-005 | Messaging privacy | Admins and Fleet Owners may inspect authorized operational metadata but cannot use those roles to read another Device User's private messages. Users read their own authorized identities, public channels and private channels for which they have membership/keys. Observation alone grants no decryption permission. | [Roles](ROLES_AND_PERMISSIONS.md), [Security](SECURITY_AND_PRIVACY.md) |
| ADR-006 | Key custody | Companion is canonical custodian of its MeshCore private key. An explicitly authorized Backend may hold delegated key material for online messaging. Application APIs enforce role isolation; this is **not** cryptographic protection against the operator of a Backend holding keys. Reader must not persist private keys. | [Target architecture](TARGET_ARCHITECTURE.md), [Trust](https://github.com/hoejriis/MeshContinuum/blob/main/docs/TRUST_AND_PRIVACY.md) |
| ADR-007 | Delegated receiving | A primary Companion may later receive/decrypt/native-ACK for up to four additional delegated identities, **without unrestricted send-as**. Capability is conditional on real hardware and Backend acceptance. | [Access](ACCESS_MODEL.md) |
| ADR-008 | Observation sources | Only an Instance Admin may add global observation sources. Observation/packet metadata can be shared under explicit permissions; private messages remain separately protected. Public live activity is an independently approved, privacy-filtered projection. | [Roles](ROLES_AND_PERMISSIONS.md), [Live API](LIVE_OBSERVATION_API_CONTRACT.md) |
| ADR-009 | Backend architecture | Public Backend target: Python/FastAPI modular monolith, TypeScript/React Reader, SQLite and Mosquitto, with separate transparent USB connector and independently implemented firmware contracts. **Refined 29 November 2026 (ADR-022):** the broker component evolves into a deployable broker with an optional stateless web Proxy; it remains standard Mosquitto semantics and is not a second mandatory service. | [Target architecture](TARGET_ARCHITECTURE.md), [Deployments](DEPLOYMENTS.md) |
| ADR-010 | Federation | A Deployment may have multiple peer Backends. Federation synchronizes versioned authoritative application state; brokers are transport infrastructure, not databases or authorization authorities. Devices use prioritized broker connections; Backend instances can attach to multiple brokers. **Preserved unchanged on 29 November 2026:** a device keeps one active broker and its existing trusted-LAN, primary and secondary failover; the four deployment profiles (ADR-021) build on it. | [Target architecture](TARGET_ARCHITECTURE.md), [Product target](https://github.com/hoejriis/MeshContinuum/blob/main/docs/PRODUCT_TARGET.md) |
| ADR-011 | Reader MVP | Initial public Reader is Device User messaging, Bluefy-first on iPhone/iPad, with direct BLE where verified and a versioned Backend API for authorized online services. Fleet/Admin UI and public Backend replacement are later phases. | [Reader vision](PRODUCT_VISION.md), [Reader API](READER_API_CONTRACT.md) |
| ADR-012 | Send safety | BLE and Backend sends are explicit separate paths; never silently double-send or automatically retry an uncertain attempt. Distinguish queued, duty-held, transmitted, acknowledged, timed-out, failed and unknown using actual evidence. | [Reader API](READER_API_CONTRACT.md) |
| ADR-013 | Backend management | Device-management authority is authenticated independently from MQTT transport and device connectivity. Signed management, identity and capabilities must be validated at the appropriate boundary. *Implementation note (2026-12-19, release v0.9.43; re-read 2026-12-24 at release v0.9.51):* the public core signs each device request with its own manager key and, as a single peer, signs the authority set that lists it, with manager revocation and root rotation; since v0.9.46 it can also take over a running Deployment by a rotation statement and import its handover bundle; tested against the firmware's public vectors, not run against a real device and not deployed. | [Product target](https://github.com/hoejriis/MeshContinuum/blob/main/docs/PRODUCT_TARGET.md) |
| ADR-014 | Public live view | Anonymous map and authorized fleet/admin diagnostics are separate projections of normalized reception events. Public output is consent-gated and cannot expose raw packets, private content, private coordinates, observer identities or RF diagnostics. | [Live API](LIVE_OBSERVATION_API_CONTRACT.md) |
| ADR-015 | Availability | Public docs describe the target while availability pages distinguish beta, pre-release and verified features. The hosted Backend is invitation-only; public Reader/Backend features are not implied shipped. | [Capabilities](https://github.com/hoejriis/MeshContinuum/blob/main/docs/CAPABILITIES.md) |
| ADR-016 | User lifecycle | Disabling a user revokes application access immediately; their private data is recoverably retained for 30 days, then deleted; assigned devices become unassigned. Offline radio revocation is constrained by physical/cryptographic realities. | [Access](ACCESS_MODEL.md), [Security](SECURITY_AND_PRIVACY.md) |
| ADR-017 | Sessions | Email magic-link login establishes a device session targeting 30 days, with immediate revocation on explicit logout or disablement. | [Security](SECURITY_AND_PRIVACY.md) |
| ADR-018 | Backend pairing | One Backend creates a short-lived pairing code, the other redeems it; both retain mutually authenticated instance keys. | [Target architecture](TARGET_ARCHITECTURE.md) |
| ADR-019 | USB Connector downlink | The Connector relays broker messages to a device only while the device itself reports an enrolled Deployment record, and fails closed otherwise; an unenrolled device gets uplink only. For an enrolled device unsigned reads are relayed too, with no signature check on relayed content. A `busy` answer to the device's `deployment.get` probe is retried and a `failed` answer closes the gate only after three in a row; neither is read as "not enrolled" at once. Owner decision, 18 November 2026. | [Implementation design](USB_CONNECTOR_IMPLEMENTATION_DESIGN.md) |
| ADR-020 | Serial DFU recovery | On the nRF52 boards tested, a serial DFU interrupted after data writing has begun (past the erase) is recoverable only by a UF2 copy with both the stock DFU tool and the Connector, including a clean stop. UF2 is the accepted field recovery; firmware releases from v0.3.22 carry a `recovery_uf2` asset per nRF52 variant. The Connector detects the state and reports `needs-uf2-recovery` instead of retrying serial. | [Migration status](MIGRATION_STATUS.md#known-limitation-serial-dfu-recovery) |
| ADR-021 | Deployment profiles | The public Backend has four composable deployment profiles: **Cloud Only**, **Local Only**, **Local + Proxy** (recommended general-purpose profile) and **N × Local + Cloud + Proxy**. A hosted managed service is a product offering, not a fifth Backend architecture. Cloud and Local run identical Backend software, each with its own SQLite; there is no privileged cloud primary. Backends in a Deployment are peers. Owner direction, 29 November 2026. Target, not shipped. | [Deployments](DEPLOYMENTS.md), [Target architecture](TARGET_ARCHITECTURE.md#deployment-profiles-target) |
| ADR-022 | Broker and Proxy | The Proxy evolves the existing broker component: a broker-only form and a broker plus stateless web Proxy form. Stateless means no durable application data and no durable queue; transient routing and connection state is allowed. A local Backend reaches the Proxy by an outbound authenticated reverse HTTPS tunnel, so a site opens no inbound port. MQTT and the tunnel are logically separate trust boundaries. **Standard HTTPS termination at the Proxy is acceptable initially**, with plaintext exposure minimized and no persistent application data, payload logging, credential logging or application authority; the upstream tunnel is encrypted, a public route allowlist is enforced and Backend authentication still applies. An end-to-end opaque transport is **not** a prerequisite. A Proxy operator is not claimed to be unable to see traffic it terminates. Owner-approved, 29 November 2026. | [Deployments](DEPLOYMENTS.md), [Security](SECURITY_AND_PRIVACY.md#endpoint-trust-and-the-proxy-target) |
| ADR-023 | Reader endpoint preference | The web Reader and the future native app know every configured endpoint: direct trusted Local, the Cloud peer, and Local via Proxy. Preference order: **direct trusted Local, then Cloud, then Local via Proxy.** Configured endpoints are monitored, and the client fails over and recovers automatically with bounded hysteresis, preserving drafts, event reconciliation and attempt identities. An uncertain send is **never** retransmitted automatically (extends ADR-012 across endpoints). The contract is a published draft, [`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md). *Implementation note (2026-12-24, release v0.9.51):* the public core, the facade and the web Reader implement the signed catalogue, the identity answer, grants and the session exchange (not deployed); the Proxy is not built; a native client exists in the separate app repository, checked only against fakes, the contract's wire vectors and a synthetic Backend. Owner-approved, 29 November 2026. | [Reader API contract](READER_API_CONTRACT.md#multi-endpoint-operation-proposed), [Security](SECURITY_AND_PRIVACY.md#endpoint-trust-and-the-proxy-target) |
| ADR-024 | Mobile coverage | Coverage is standard in every full Backend profile: an independent coverage API and ingester, with a **separate coverage SQLite**, apart from the application database. Every full peer of one Deployment converges on the same eligible **raw** coverage observations, not on aggregates only. The stateless Proxy forwards the HTTP upload route and stays stateless; it acknowledges upstream only after durable acceptance. Cross-Deployment sharing is off by default. An unmodified third-party mapping app's custom HTTP forwarding is a supported ingestion source as well as a test client, with best-effort, upstream-dependent delivery; native MECON clients upload independently and retry durably, and no third-party cloud service is required. Owner-approved, 29 November 2026. Contract published as a draft: [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md). | [Components](COMPONENTS.md#coverage), [Deployments](DEPLOYMENTS.md) |
| ADR-025 | Observation pipeline | Each receiver (capture, coverage) writes to its own append-only inbox in daily files. Capture flushes about every 5 s or 5,000 rows; coverage uploads share one durable commit within 1 s and are still acknowledged only after it. One processor drains both into the application database about every 5 s, never less often than every 10 s, so ingestion never waits on the application database's lock. Raw-capture retention follows the Instance Admin's observation retention setting (365 days by default). Owner-accepted, 7 December 2026. Partly built: the coverage group commit and daily files; the capture and processor halves are not. | [ADR-025](#adr-025-observation-pipeline-per-receiver-inboxes-batched-commits-and-one-processor--accepted-7-december-2026), [`raw-capture/v1`](../contracts/raw-capture/v1/README.md), [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md), [`observation-processing/v1`](../contracts/observation-processing/v1/README.md) |

## Confirmed refinements — 17 November 2026

- **Fleet co-ownership (supersedes single-owner cardinality):** each fleet must have at least one owner and may have multiple equal co-owners (for example, two parents managing a family fleet). Existing single-owner storage must be migrated, not treated as the current target. The last owner cannot be removed without a replacement/ownership transfer. Co-ownership alone never grants another user's private-message access.
- **Companion assignment:** Companions are not shared between users. Each is attached to exactly one fleet and at most one active Device User, defaulting to a Fleet Owner. Reassignment requires a fresh MeshCore identity, retirement of the old identity, authorization revocation and cache lifecycle handling.
- **Cross-fleet observation sharing:** opt-in whole-fleet reciprocal sharing, off by default; non-sharing fleets cannot consume other fleets' shared observations, while approved public sources remain accessible. Withdrawal stops future contributions; legitimately shared history follows retention. Observation rights never imply decryption. Opting in also covers the public map: a sharing fleet's observations may be published there under the public live-feed rules, and a non-sharing fleet's never are (owner clarification, 8 December 2026). Sharing is strongly recommended in the community but not mandatory; it stays opt-in because the observation flow can reveal an observer's location by triangulation, and location is opt-in as a general rule. Fleet membership alone never hides a node from the public map; only data obtained through a privileged route without that opt-in stays off.
- **Public live-feed publication:** approved detailed specification (published with the MeshContinuum website): approved public coordinates only, 15-second live activity effects, 15-minute maximum public catalogue cache, approximately five-minute profile aggregates, 24-hour/seven-day packet counts, no raw packet or observer identity exposure, source-rights and privacy validation before production.
- **Cached Reader, not standalone:** Reader depends on a Backend for sustained operation. A bounded encrypted cache with trusted local unlock and a time-limited offline lease permits cached operation during disconnection; expired lease limits private data to read-only and prevents outbound actions. Reconnect must preserve drafts and avoid ambiguous duplicate sends.
- **Offline lease and unlock (18 November 2026):** the lease lasts at most 7 days and is renewed silently whenever the Reader is online; a disabled or revoked user's offline local sending therefore ends at most 7 days after the last renewal, and offline revocation cannot be faster than that. Local unlock is a passkey through the WebAuthn PRF extension only (owner decision, 2026-11-18, superseding an earlier passkey-with-PIN-fallback decision); there is no PIN. A browser without PRF gets no offline cache and works online only, with an explanation. Leases are Ed25519-signed by the Backend and verified offline; see the [Reader API](READER_API_CONTRACT.md#offline-lease-m3-draft).

## Primary fleet device profiles — 17 November 2026

These are **nonexclusive fleet-facing profiles**, not new firmware families or substitutes for reported capabilities. Backend connectivity and Backend manageability are distinct.

| Profile | Connectivity | Role and custody | Typical security posture |
|---|---|---|---|
| Personal Companion | BLE/USB by default; optional Wi-Fi/MQTT | Assigned to exactly one fleet and one Device User (default: a fleet owner); canonical primary user identity, potentially up to four delegated receive identities; may hold narrowly scoped Deployment continuity material | Normal |
| Repeater Gateway | Direct Backend transport via Wi-Fi/MQTT or transparent USB Connector | MeshCore repeater plus observation gateway and authorized RF transmit origin for Backend-constructed user messages. Does not need user private keys. Fleet infrastructure rather than personal Companion assignment | Hardened |
| RF-only Repeater | No direct Backend transport; reachable via LoRa through managed infrastructure | MeshCore repeater and fleet infrastructure; remotely manageable over authorized RF operations where firmware capabilities, routing and reachability permit | Hardened |

A stock-firmware Companion can be enrolled by authorized identity/key material with a reduced MECON feature set; managed telemetry/configuration requires demonstrated compatible device capabilities. The firmware supports additional configurations; these profiles are the primary defaults, not exhaustive or hardcoded device classes.
References: [component responsibilities](COMPONENTS.md), firmware conformance.

## Room Server scope — accepted 17 November 2026

**Decision:** The MeshCore Room Server remains supported for upstream/stock compatibility, but is **not a primary MECON fleet profile or a target for new Room Server-specific development**. The three default profiles remain Personal Companion, Repeater Gateway and RF-only Repeater. Existing generic firmware role support and already implemented operations are retained; do not remove or break stock-compatible behavior. Generic security/conformance work applies where relevant, but must not create a separate MECON Room Server product, special firmware edition, dedicated Reader workflow or Backend feature solely for this role.

**Rationale:** Backend-managed history, identities, delivery and future Backend store-and-forward cover normal MECON needs with a unified Reader experience. A stock Room Server remains useful as an independent RF-only service during total Backend absence, which is deliberately not MECON's primary operating model. Future store-and-forward is a Backend capability, not a Room Server firmware fork. This changes product scope, not a claim that Backend store-and-forward is implemented.

**Affected work:** Backend device inventory, firmware conformance. Earlier Room Server support work remains as implementation history, not a mandate for new product features.

## Automatic observation-driven send origins — accepted 17 November 2026

For Backend-path P2P/DM, public-channel and private-channel messages, the user selects the authorized sender identity and destination, **not the transmitting gateways**. Backend owns eligibility, reachability, origin selection and sequencing. If the user's Companion is connected and able to send, it transmits first; otherwise Backend randomly chooses an eligible connected Repeater Gateway. After **confirmed actual RF transmission**, wait a **10–15-second observation window**; gateways that have positively observed the same native packet are satisfied and must not be instructed to transmit it. Randomly choose one still-unheard eligible gateway as the next origin and repeat, until all eligible gateways have observed or transmitted, or authorization, expiry, duty/airtime or safety bounds end the attempt. Native repeater forwarding is unchanged. One logical message/native packet identity is preserved where routing permits; no gateway holds the user's key. Transmission evidence, observations and ACKs are distinct; lack of observation does not prove absence of transmission.

**Supersedes** the earlier manual multi-origin selection/default no-automatic-follow-up model, specifically for this authorized, bounded, single Backend-path coordinated send. The Reader's BLE-versus-Backend no-silent-double-send boundary remains: this is **not** permission to switch an uncertain BLE attempt to Backend. Pending technical contract details: exact window selection, route/scope packet equivalence, observation latency and race handling. A valid native P2P/DM ACK correlated to the logical message **immediately stops scheduling further gateway origins**, even if some gateways have not heard the original packet; cancel still-pending dispatches where safe, but do not claim to retract already-transmitted or irrevocably queued RF work. Public and private channel messages continue observation-driven propagation because no recipient-wide native ACK exists. Target behavior only, not verified implementation.

## Reader navigation and separate Admin GUI — revised 17 November 2026

> **Superseded on 29 November 2026** by [Reader navigation, connectivity header and compact GUI](#reader-navigation-connectivity-header-and-compact-gui--29-november-2026): the five tabs and the separate management GUI below are history, not the target.

**Supersedes the earlier approved three-tab Chats/Channels/Map navigation and capability-gated phone Fleet tab.** The Device User web Reader now follows [MeshCore One](https://github.com/Avi0n/MeshCoreOne) as closely as practicable in layout, navigation and workflows: **persistent Chats / Nodes / Map / Tools / Settings bottom tabs**, with channels accessible within Chats (as in MC1), and conversations, nodes, maps and tools presented in MC1-familiar flows. Use original React/TypeScript components and official MECON branding under Apache-2.0; do not copy MC1 GPLv3 source or protected artwork. Preserve authorized messaging, Backend/Companion transport clarity, live observation Map privacy, device assignment, key custody and offline policy. **Fleet Owner and Instance Admin management GUI is deferred and web-only**; do not add Fleet to Device User tabs or scope management UX into MVP1. Roles remain composable and Backend-enforced. Desktop/tablet web may adapt responsively without abandoning the MC1 interaction model. This is target UX, not implemented/verified.

**Affected:** Reader UX, MVP1 implementation design, vision, plan/architecture, visual examples, and the Reader MVP work. Earlier three-tab and phone Fleet decisions are superseded, not alternatives.

## First public Reader integration deployment — accepted 17 November 2026

The first deployed Reader MVP1 is an **independently deployed public-repository React/TypeScript Reader on its own restricted origin**, connected through the versioned authorized Reader API to the **existing hosted MECON Backend**. This is an **access-restricted integration deployment** for **exactly the existing hosted-Backend users**: reuse the existing Backend's identity, session and capability authority, with no independent Reader account database, self-signup, wider invite population or separate privileges. Fleet Owner/Admin management capabilities remain distinct from Device User messaging access. All Reader API and live-update endpoints enforce the same Backend permissions; access to the new hostname must not bypass authentication. Configure secure cross-origin session/CORS/CSRF/WebSocket handling and HTTPS; details of cookie/domain strategy remain an implementation/security contract, not a new identity provider. The existing hosted Reader, Backend, USB and MQTT functions stay in service; this is **not** a public beta, cutover, or public Backend replacement. Deploy incrementally after secure auth/API integration and minimum shell acceptance; BLE and advanced features may follow without delaying the first restricted integration deployment. Production RF writes and general public release still require their own separate approval.

**Supersedes** MVP1-plan language that a deployed Reader necessarily waits until all hardware/privacy final release gates or a separate public beta authorization; those gates still apply to **public beta/GA**, not this restricted integration environment. **Affected:** [MVP1 plan](MVP1_PLAN.md), [MVP1 architecture](MVP1_ARCHITECTURE.md), [Deployments](DEPLOYMENTS.md), the public Reader work. Target decision; no claim that DNS, TLS, SSO/session interoperability or deployment is currently implemented.

## Reader MVP1 implementation design baseline — confirmed 17 November 2026

[MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md) is the consolidated approved specification for MC1-familiar five-tab Chats/Nodes/Map/Tools/Settings navigation (navigation since superseded by the [29 November 2026 decision](#reader-navigation-connectivity-header-and-compact-gui--29-november-2026)), Channels within Chats and deferred web-only Fleet/Admin management, MeshContinuum brand assets, live **observation** Map (not inferred RF routes), same-user restricted Reader deployment, explicit BLE-versus-Backend send path and safe delivery evidence. **First deployable milestone** is the authenticated Reader shell on the restricted origin; BLE hardware conformance and complete messaging are subsequent milestones, not blockers for the shell. The existing hosted services remain operational. Work that depends on hardware, API or integration evidence is gated on that evidence rather than on new UX decisions. This clarifies delivery sequencing, **not** authorization for public beta or any unverified hardware claim.

## Reader MVP2 offline BLE/USB and safe updates — accepted 17 November 2026

**Clarifies the existing cached-Reader decision** rather than superseding Backend authority: after the Reader MVP, the next prepared Reader increment comprises encrypted local cache/lease, safe updates/migration, and **direct laptop browser USB Companion access**. A previously authenticated Device User with trusted local unlock and an **unexpired, Backend-issued, identity/operation-scoped offline lease** may send and receive through a locally attached **BLE or USB Companion even while the Backend is unreachable**. No new identity authority, private key custody in Reader, offline Backend gateway operations, or automatic resend of uncertain attempts. Lease expiry blocks outbound local actions and permits only locally unlocked read-only private cache; unavailable trusted unlock exposes only account-independent shell. Exact lease security parameters and Web Serial/firmware interoperability require contract and hardware verification. Browser USB is **not** the separate headless USB-to-MQTT Connector. This programme precedes broad Fleet and Admin GUI design and does **not** accelerate the public Backend replacement. Target, not implemented/verified.

[Normative MVP2 design](READER_MVP2_DESIGN.md).

## Standalone USB Connector implementation sequencing — confirmed 17 November 2026

The independent **public standalone USB serial-to-MQTT Connector** is the next implementation-ready connectivity slice. This **does not change** the already accepted transparent-transport architecture or move the public Backend rebuild forward. The public Connector owns native serial framing, transparent signed envelopes, MQTT transport, headless Linux/Pi Zero 2 W operation and benchmarks. The existing hosted Backend owns topic/auth mapping, enrollment, arbitration and signed result/job processing. A synthetic versioned USB↔MQTT contract and fake serial/broker harness are the first deliverables; production interoperability requires real hardware/Backend evidence. Browser Web Serial is a separate direct Reader transport. [Implementation design](USB_CONNECTOR_IMPLEMENTATION_DESIGN.md). This is target scope, not verified deployment.

## Dual Reader direction and MC1 GUI reference — accepted 17 November 2026

**Supersedes the earlier tentative native-fork investigation framing; preserves ADR-011.** The React/TypeScript **web Reader remains mandatory** and retains its **Apache-2.0 license**. [MeshCore One](https://github.com/Avi0n/MeshCoreOne) replaces the stock MeshCore app as primary **GUI inspiration**. Implement original React components with MECON branding; do not copy GPLv3 MC1 application source or protected artwork/assets into the web Reader without explicit licensing clearance. Approved navigation, roles, map privacy and API contracts remain settled.

A separate native Apple **mecon-app fork of MC1 is the accepted future direction**, reusing MC1 native features as much as practicable and integrating MECON Backend for authorized online use. MC1 application GPLv3 and Swift MeshCore library MIT licensing, dependency/assets, App Store distribution and upstream maintenance require verification. Native RF operation remains independently possible; MECON Backend permissions, key custody and bounded offline policy apply to MECON online integration. **Fleet Owner and Instance Admin GUI use cases remain web-only for now.** Native integration is not implemented/verified. tracks the design as long-term work.

## Deployment profiles, Proxy and Reader endpoints — accepted 29 November 2026

**Decision.** The public Backend deployment taxonomy is replaced by four composable profiles (ADR-021). They differ only in which peers exist and which brokers they use; every full Backend runs the same software with its own SQLite.

Target behaviour of each profile; not built.

| Profile | Full Backends | Brokers and Proxy | Internet dependency |
|---|---|---|---|
| Cloud Only | One complete cloud Backend, Reader, SQLite and broker | Broker on the same cloud host, no tunnel | Required |
| Local Only | One complete local Backend, Reader, SQLite and broker | Local broker only | None |
| Local + Proxy (recommended) | One complete local stack | Local broker plus a lightweight cloud broker and stateless Proxy | Optional: the site works locally without it |
| N × Local + Cloud + Proxy | N local full peers and one full cloud peer | A separate stateless cloud broker and Proxy, preferably on a provider independent of the cloud peer | Optional for the local peers |

**Refined ADR-009.** The broker role is unchanged in kind (standard Mosquitto wire and ACL semantics, no decryption, no identity, no business logic) and gains an optional stateless Proxy form. The Proxy is an evolution of the broker component, not a second mandatory service. Cloud Only and Local Only use the broker without a tunnel; the full profile has a separate cloud full peer and a separate Proxy.

**Preserved ADR-010.** Devices keep one active broker and the existing trusted-LAN, primary and secondary failover. Backends connect concurrently to both Internet brokers where both are present. Brokers stay transport, never a database or an authorization authority. Federation between peers stays an exchange of versioned application events, not SQLite replication.

**Proxy HTTPS termination.** Standard termination at the Proxy is acceptable initially (ADR-022). The consequence is stated rather than hidden: the Proxy operator can see traffic it terminates. The mitigations are minimization, no persistence, no payload or credential logging, no application authority, an encrypted upstream tunnel, a public route allowlist and Backend authentication. Whether to move to an end-to-end opaque transport later is open.

**Reader endpoint preference.** Direct trusted Local, then Cloud, then Local via Proxy (ADR-023). A client that knows both Internet endpoints does not write to both: a send goes to one endpoint at a time, and an attempt whose outcome is uncertain is shown as unknown, never resent on its own. The contract that makes this safe (endpoint catalogue, per-instance session, reconciliation across peers) is a published draft, [`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md), interface only and not built.

**Coverage.** Standard in every full profile with its own database and raw-observation convergence among same-Deployment peers (ADR-024). The ingestion and catch-up contract is published as a draft ([`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md)); the owner's policy decisions of 2 December 2026 are rules in it.

**Terminology.** *Local*: a full Backend on the operator's own network. *Cloud*: a full Backend on a cloud host. *Proxy*: the stateless cloud component (broker plus tunnel and route allowlist). *Peer*: a full Backend in the Deployment. A *Deployment* keeps its identity when a profile changes ([Deployments](DEPLOYMENTS.md#migrating-between-profiles)).

**Not a cutover.** None of this is shipped as a product. The public core does not yet serve users (go-live is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means)), no broker or Proxy implementation exists in this repository, and nothing here replaces the hosted Backend yet. Parts of it are implemented and tested, and not deployed: the public core signs and serves the endpoint catalogue, identity answer, grants and session exchange and can be a single peer's Deployment authority, the facade serves the discovery routes, and the web Reader verifies the catalogue and chooses an endpoint (release v0.9.43, checked 2026-12-19); the Proxy, federation between peers and joining a peer are not built. See [migration status](MIGRATION_STATUS.md#contract-inventory).

**Affected:** [Target architecture](TARGET_ARCHITECTURE.md), [Components](COMPONENTS.md), [Deployments](DEPLOYMENTS.md), [Security](SECURITY_AND_PRIVACY.md), [Access model](ACCESS_MODEL.md), [Reader API contract](READER_API_CONTRACT.md), [Reader MVP2 design](READER_MVP2_DESIGN.md), [Migration status](MIGRATION_STATUS.md), [Roadmap](ROADMAP.md).

## Reader navigation, connectivity header and compact GUI — 29 November 2026

**Supersedes** the 17 November 2026 [five-tab navigation and separate Admin GUI](#reader-navigation-and-separate-admin-gui--revised-17-november-2026) for the target web Reader, and every wording that keeps Fleet out of the Reader or puts management in a separate GUI. The owner led this design and approved it for development on 29 November 2026. It changes no native app scope, and grants no permission.

**Navigation.**
- **Bottom bar:** Chats, Map, Fleet and Settings, in that order, on phone, tablet and desktop. Channels stay within Chats.
- **Fleet** shows only to Fleet Owners and Instance Admins, and its contents are scoped separately:
  - An owner sees the devices of the fleets they own.
  - An administrator sees the Deployment's infrastructure, without any right over fleet devices.
  - An account that holds both roles sees both.
  - Neither role implies the other. The detailed workspace is the Fleet workspace design.
- **Nodes is replaced by Fleet.** A Device User's own assigned devices are reached from Settings (Device Settings).
- **Tools is removed** without a replacement, since it had no function.
- **Server-side authorization stays authoritative:** a tab or a section that shows is never a grant.

**Top bar.**
- It keeps the branding.
- It shows connectivity: the Backend, and the carried device over USB or BLE, with the controls to connect that device.
- It keeps four states apart: a transport that is unavailable, a browser that does not support it, a device that is not connected, and the actual connection state.
- The Chat workspace's header also shows the primary or current authorized sender identity, the assigned or directly connected device, and the actual send path, keeping identity apart from transport, as the Chat workspace specifies.
- Showing a connection never changes a send path.

**Settings.**
- Its contents depend on the signed-in account's roles and capabilities.
- It has a left menu:
  - User Settings
  - App Settings, for this browser. It holds Notifications, because a push subscription belongs to the browser; the preferences shown there are the account's.
  - Device Settings: the owner's list names it "Device Settings (connected USB/BLE)". Read by the coder as the account's own devices, as the Backend knows them, in one list, with the device connected to this browser over USB or BLE marked. Where the Device Management API is served, its detail and controls (such as a health read) appear on the same entry, not in a second list. A connected device the account does not hold is shown apart, as connected only. This keeps the connected device and gives the old Nodes list a home; where the Settings design says otherwise, it wins.
  - Fleet Settings, a deep link from Fleet
  - User Admin, for an Instance Admin and a Fleet Owner, each with distinct rights
  - System Settings, for the Deployment's configuration
- An ordinary Device User sees only the first three, with limited changes to their own device.
- The detailed design is the Settings design. A Backend's or cloud node's own settings and status are reached through Fleet (the Fleet workspace design).

**Compact layout.**
- Less whitespace and padding, fewer multi-line elements, and dense single-line rows where they fit, on phone, tablet and desktop, without losing accessibility.
- Split panes scroll independently, with a fixed header, navigation and composer. Every workspace shares this pattern, which the Chat workspace defines.

**Map.** Its current function and appearance stay, apart from the shared shell and layout. A substantive Map redesign is deferred to a later design.

**Preserved.**
- Messaging safety: explicit BLE, USB and Backend paths, no silent switch of an attempt, and no retry of an uncertain send (ADR-012).
- Private-message isolation from Fleet Owners and Instance Admins.
- Composable roles.
- Key custody.
- The observation Map's privacy rules.
- Every existing contract, hardware, privacy and RF release gate.

The Fleet and Admin workspaces are web only: they are part of the web Reader and not of a native client.

**Settled by the contract since Reader API draft.15.** The Reader API `Session` carries the optional `capabilities.fleet` and `capabilities.admin`. The Reader shows Fleet, or the role-gated Settings sections, to an Instance Admin or to the owner of a fleet with no device yet only when the session reports the matching capability as `available`, and shows none when it is absent. See the open-questions entry below for the implementation state.

**Affected:**
- [Reader UX](READER_UX.md)
- [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md)
- [User experience](USER_EXPERIENCE.md)
- [Product vision](PRODUCT_VISION.md)
- [Roles and permissions](ROLES_AND_PERMISSIONS.md)
- [Fleet Owner experience](FLEET_OWNER_EXPERIENCE.md)
- [Admin experience](ADMIN_EXPERIENCE.md)
- [MVP1 architecture](MVP1_ARCHITECTURE.md)
- [MVP1 plan](MVP1_PLAN.md)
- [Visual examples](READER_VISUAL_EXAMPLES.md)
- [Acceptance](MVP1_ACCEPTANCE.md)
- the repository README

Implementation note (2026-12-08): the four-tab shell, connectivity header, role-aware Settings and Fleet workspace are implemented in the Reader and contained in release v0.9.20, which the restricted Reader served on 2026-12-12; none is verified on real devices, and the Fleet and admin screens have run against a mock Backend only. See [what the Reader implements](READER_UX.md#what-the-reader-source-implements-release-v0920).

Implementation note (2026-12-19): which bottom tabs show follows the session's capabilities (`visibleTabs(session.capabilities)` in the Reader source, since draft.15 of the Reader API): Chats, Map and Settings always, and Fleet only when the session reports the `fleet` or `admin` capability as `available`. The Reader's acceptance specs expect tabs by the session's roles (released in v0.9.44); no result of running them against a deployment is recorded here.

## ADR-025 Observation pipeline: per-receiver inboxes, batched commits and one processor — accepted 7 December 2026

**Status: Accepted by the owner on 7 December 2026 (answers received by 16:13 UTC), as proposed, with three choices:**
- **No separate fast path** for the observation-driven send origins. Their observation window is set with this pipeline's delay in mind (see below).
- **Daily inbox files**, by UTC day.
- **The retention of raw captures** follows the Instance Admin's observation retention setting, 365 days by default.

It describes a target. Part of it is built, as the implementation note below says.

**Implementation note (read from the code on 2026-12-19 at release v0.9.43 and re-read on 2026-12-24 at release v0.9.51, where the capture, processing and coverage code has changed only in its tests and CI scripts; the decision above is unchanged).** The sentence "None of it is built", which this section carried when the decision was accepted, is no longer true of the coverage side. Built: the coverage service's group commit (one writer, a request waits at most 1 second, a 2xx only after the commit, at most 5,000 items per group) and its daily files by UTC day (`days/YYYY-MM-DD.sqlite3`, only today's file takes commits, with a non-authoritative identifier index beside them), all tested and not deployed. Not built: the capture inbox as daily files and its 5-second or 5,000-row flush (capture still flushes every second at 500 rows into one archive file, `MAX_BATCH` 500, and its default retention is 90 days with no link to an Instance Admin setting); a processor that drains two inboxes into an application database in one transaction per drain (the processor reads the capture archive in batches of at most 500 and writes its own store; its default drain interval is 3 seconds, not the 5 to 10 seconds stated here). The `raw-capture/v1` limit of 5,000 captures per append is likewise not applied by the archive, which refuses more than 500. The open point on deduplication across coverage files is answered in the code by that index, which the text does not record.

**Question.** The target design has two receivers that both expect large volumes: packet observations from the brokers (capture) and app observations from coverage uploads. The owner asked whether a different pipeline would be better. A delay of 10 to 15 seconds from receipt to the application database is acceptable.

### The problem, measured

Measured on the private reference Backend on 7 December 2026. That Backend keeps ingestion and the application in one SQLite database with one write lock.

- **Load:** about 60,400 broker messages in under three hours. That is about 6 messages a second.
- **Stalls:** commits that took 10 to 25 seconds. They hit the broker's authentication path and the normalisation step. The cause is contention: ingestion writes, application reads and application writes all wait for the same write lock.
- **Checkpoints:** the write-ahead log grew to about 2 GB before a checkpoint completed.

The public design as drafted today makes the same choices in smaller form. The capture archive commits about once a second, at most 500 rows per commit, each commit with a full sync. The processor reads that archive in batches of at most 500. A coverage upload commits on its own, one transaction per request.

### The proposal

Four changes. The numbers are draft values for the contracts, not measured limits.

1. **Per-receiver inboxes, flushed in larger batches.** Each receiver writes to its own append-only inbox, in its own SQLite files, with one writer. Capture flushes about every 5 seconds or at about 5,000 rows, whichever comes first. Each flush is one durable commit. Today it is every second or 500 rows, each with a full sync. At 6 messages a second that is about 30 rows per flush and 17,280 durable commits a day, instead of 86,400.
2. **Group commit for coverage uploads.** Concurrent uploads share one durable write. A request waits at most 1 second for the next shared write to start. Its 2xx reply still comes only after its own records are durable.
3. **One processor.** It parses, deduplicates and normalises. It drains both inboxes every 5 to 10 seconds into the application database, in one application-database transaction per drain. The position it has reached in each inbox commits in the same transaction. No ingestion path ever waits on the application database's lock.
4. **Daily inbox files.** An inbox is a series of files, one per UTC day. The writer only ever writes to the current file. Retention becomes a file delete, not a large delete inside a live database. Checkpoints stay small, because only the current file has a write-ahead log that grows.

### What stays the same

- **The durable acknowledgement.** A coverage upload's 2xx reply still comes only after its accepted records are committed. The Proxy still passes on only the Backend's own success (ADR-024).
- **Nothing acknowledged is lost on a crash.** A capture batch the inbox has answered `available` for, and a coverage record a 2xx has acknowledged, survive a crash. The processor's drain is one transaction with its inbox positions, so a crash repeats nothing and loses nothing.
- **What an unacknowledged capture batch can lose.** On a crash, capture can lose the rows still in its memory buffer. That is at most one flush interval, about 5 seconds, of QoS 0 broker messages, plus anything held while the inbox could not be written. QoS 0 is already best effort: the broker does not resend a message that a subscriber did not get. Today the window is about 1 second.
- **The 365-day retention** of coverage records stays at most 365 days. An expired record is never served or sent; its file is deleted once all of its records have expired.
- **The separate coverage SQLite of ADR-024.** The coverage inbox is that database, kept as time-split files. Coverage stays apart from the application database. Peers still converge by events, never by copying files.
- **SQLite and the standard broker (ADR-009).** No new server process is required.

### The delay budget

The budget from receipt to the application database is 10 to 15 seconds.

- **Capture.** A message waits up to 5 seconds for its flush. It then waits up to one drain interval for the processor, and the drain itself takes time. With a 5-second drain interval and a drain that takes at most 2 seconds, the worst case is about 12 seconds and the mean about 6 seconds. With a 10-second drain interval the worst case is about 17 seconds and the mean about 9 seconds. So a 10-second interval meets the budget on average but not in the worst case. The default is 5 seconds; 10 seconds is the most the processor may stretch to under load.
- **Coverage.** A request waits at most 1 second for its group write. The record then waits for the next drain. The worst case is about 8 seconds at a 5-second drain interval.
- **A drain is small.** At 6 messages a second, a 5-second drain carries about 30 captures. A burst is bounded per drain (500 items per inbox, as the processing contract already says). If more is pending, the next drain starts at once.

### Alternatives considered and rejected

- **Postgres.** It allows concurrent writers and would remove the single write lock. It adds a database server to every full Backend, with its own memory, upgrades, backups and administration. The Local Only profile and a small single-board host would carry that cost for a load of a few messages a second. ADR-009 chose SQLite for this reason. Rejected.
- **A message broker as the queue.** A broker with persistent queues or streams could buffer between the receivers and the processor. ADR-010 and ADR-022 keep brokers as transport, never a database, and the Proxy has no durable queue. Coverage needs a durable acknowledgement, which a queue would have to give before the Backend has the record. It would add a component to every profile. Rejected.
- **Keep one database and tune it.** Larger batches, a shorter lock hold, a busy timeout and a cap on the write-ahead log would all help. They do not remove the cause. Ingestion and the application would still wait on one write lock, so a long application transaction still stalls the broker's authentication path. Retention would still be a large delete inside the live database. Long readers would still hold back checkpoints. Rejected as the end state. The same tuning still applies inside each file of the new design.

### Effect on the four profiles (ADR-021)

Every full Backend runs the same pipeline: a capture inbox, a coverage inbox, one processor and the application database. The Proxy is unchanged.

- **Cloud Only.** One Backend with both inboxes and the processor. Fewer durable commits reduce the load on shared cloud storage.
- **Local Only.** The same, with no Internet dependency. Nothing new must be installed.
- **Local + Proxy.** The same locally. The Proxy still forwards coverage uploads and keeps nothing. A request may now wait up to 1 second longer for its reply. The Proxy's `upstream_timeout_s` has no value yet; it must allow for that second.
- **N × Local + Cloud + Proxy.** Each peer has its own inboxes and its own processor. Coverage federation is unchanged: peers exchange events from the coverage inbox.
- **A small single-board host.** This is the profile that gains most. Durable commits drop from about 86,400 to about 17,280 a day, which matters on flash storage. Each file stays small. Retention costs one file delete instead of a long delete. Memory is the cost: capture holds up to 5 seconds of messages, and its buffer must be larger than one flush (5,000 rows). With small payloads that is a few megabytes. The worst case is bounded by the existing receive bound per message, and a small host can lower it.

### Migration and compatibility

- **`raw-capture/v1`:** one append may hold up to 5,000 captures instead of 500. An archive that conforms to the earlier draft refuses more than 500, so a producer sends no more than its archive accepts until both move. The capture implementation in this repository still flushes every second at 500 rows and keeps one archive file.
- **`coverage-ingestion/v1`:** the acknowledgement and retry semantics are unchanged. Group commit changes only when the reply comes, by at most 1 second. A client cannot tell a group write from a single one.
- **`observation-processing/v1`:** the processor reads two inboxes and commits one transaction per drain. Its cursor already commits with its output; the change is one cursor per inbox. The processor in this repository still writes to its own store, not to an application database.
- **Existing capture data.** An existing single archive file can stay as the first, closed file of the inbox. The capture sequence continues across files, so a processor's cursor stays valid.
- **The observation-driven send origins** (accepted 17 November 2026) wait 10 to 15 seconds for gateways to observe a packet. Their evidence is read through this pipeline, with no separate fast path (owner, 7 December 2026). Its worst case is about 12 seconds, so the send-origin window must be set with that delay in mind; the window's value is settled where the send origins are specified.

### Open points

- **Deduplication across coverage files.** A coverage identifier must be found in any file inside retention. Whether that needs a small identifier index beside the files is not settled.
- **More than one capture writer.** The draft assumes one capture writer per Backend. Several ingester instances would need either one inbox each, or one shared writer.
- **The drain interval under load.** Whether 10 seconds is ever needed, or whether 5 seconds with the per-inbox bound is enough, has not been measured.
- **Whether the processor is its own process or a thread** of the Backend. The contracts do not depend on it.
- **Numbers on a real host.** None of the new numbers has been measured on a single-board host or under a real feed.

**Contracts drafted with this decision:** [`raw-capture/v1`](../contracts/raw-capture/v1/README.md), [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) and [`observation-processing/v1`](../contracts/observation-processing/v1/README.md). Each marks the new rules with ADR-025.

## Open questions

Implementation-specific interfaces, test thresholds, migration and release gates are tracked in the project's issues. In particular:
- **Deployment profiles (unresolved, 29 November 2026):**
  - Proxy: the draft [`broker/v1`](../contracts/broker/v1/README.md) and [`proxy/v1`](../contracts/proxy/v1/README.md) state registration authentication to a Deployment and instance, route-hijack and cross-tenant refusal, resource limits, backpressure, reconnect, credential rotation and the broker's restart and session semantics at the interface level. Still open: the tunnel wire protocol, the numeric limits, how a request is spread over several instances, how a pairing credential is issued, and whether to offer an end-to-end opaque alternative to HTTPS termination.
  - Reader endpoints: the draft [`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md) states the catalogue, enrollment, the session exchange, cache continuity, the hysteresis values and the handling of an ambiguous send. Decided by the owner on 2 December 2026, as its README records: a repost only to the same Backend, navigation with a handoff for the web Reader, and the Local Backend endpoint for the native client only (a browser reaches it through the Proxy). No question is open there.
  - Federation: the draft [`federation/v1`](../contracts/federation/v1/README.md) states the event, conflict, cursor, snapshot, catch-up and tombstone protocol, mutual instance authentication by signed requests, the revocation bound and compatibility; the draft [`cross-peer-sends/v1`](../contracts/cross-peer-sends/v1/README.md) states how duplicate sends are prevented and its record is carried by it. Decided by the owner on 3 December 2026, as its README records: an isolated peer keeps honouring ingestion credentials and consent records ("No, keep accepting"), and a peer retired while unreachable that returns holding unacknowledged events keeps its data and is not wiped ("No, keep its data"). No question is open there.
  - Coverage: the contract states the credential, consent, retention, deletion and compatibility-adapter mechanics, its deviations from the third-party format, and the owner's policy decisions of 2 December 2026 as rules. Still open: the credential token format and minting interface, the reading surface for raw records, the bound on how long a peer may honour a revoked credential, and what is shared across Deployments (nothing by default).
  - Join and recovery: the draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md) states the pairing code and the continuity package, what each side proves, approval, the catalogue version that admits a peer, how a profile change keeps the Deployment identity, retirement and removal from the catalogue, and cold recovery from a recovery key and a backup with its limits. It carries the owner's wipe decision of 2 December 2026 and, of 3 December 2026, keep-the-data (the returning peer's data stays, exported by hand), the owner alone holding the recovery key wrapped by a passphrase with no second copy, and one holder being enough for a cold recovery, and of 12 December 2026 that the catalogue root key is also the firmware's Deployment authority key, sealed to the recovery key in every backup. The coder settled three technical security choices as drafted: the root signing key is held only by peers an administrator names signers (none by default), credentials restored from a backup are all revoked after a recovery, and a pairing code lives 900 seconds. Nothing in the draft is left open to the owner.
  - Admin API: the draft [`admin-api/v1`](../contracts/admin-api/v1/README.md) states what an Instance Admin does to the Deployment itself: accounts (disabling with a 30-day recoverable retention, enabling, the Instance Admin role), fleets seen in three fields and created for an owner, public observation sources, the infrastructure inventory with stated health and node actions, the audit, backup and retention state, and federation, broker and Proxy status. Every route needs the Instance Admin principal and no fleet principal; no route or field can carry a message, a key, a credential or the recovery key; a destructive action is previewed and confirmed; every change is audited and refused while the audit is down. It applies the owner's answers of 2 and 3 December 2026 as its README records them. The owner decided on 3 December 2026 that an Instance Admin may name themselves the owner of a new fleet only when theirs is the only enabled account. The first administrator of a new Deployment and the sign-in flow are not specified.
  - First-admin bootstrap and broker provisioning for each profile, including the deploy template and how a scoped pairing credential for a Proxy is issued; neither is specified.
  - Lowest-tier hosting feasibility (long-lived connections, idle shutdown, MQTT over TCP and WebSocket, multi-instance routing, limits and cost): **not yet measured**; no provider is mandatory and none is claimed supported.
  - Public broker profile: the opt-in broader profile's abuse, size and connection limits.
- Co-owner invitation/removal/transfer transaction details and migration from single-owner storage require implementation specification.
- Reader offline lease parameters and trusted-unlock availability need implementation and hardware/browser verification; the bounded-cache principle is settled.
- Third-party public-feed redistribution rights and privacy/security validation are **release gates**, not reasons to reopen the approved publication model.
- Detailed cross-fleet authorization tests and integration are implementation work, not a new decision on whether reciprocal sharing is permitted.
- **Reader role signal (settled in the contract; resolved here):** the Reader API session carries `capabilities.fleet` and `capabilities.admin` since draft.15 (an optional, additive signal that grants nothing; the server authorizes every operation). The Reader's tabs and role-gated Settings sections follow `visibleTabs(session.capabilities)`: Fleet shows only when `fleet` or `admin` is `available`. Implementation state: since release v0.9.51 the public core reports `fleet` as `available` for an account that owns a fleet (an empty one included) and `admin` for an Instance Admin, read on each call and granting nothing (an agent token reports an area only when it was minted with it), so a Reader in front of the core shows the Fleet tab to those accounts and to nobody else. The core is not deployed, and whether the hosted Backend reports them is not verified here.

## Superseded or rejected interpretations

- **One fleet must have exactly one owner:** superseded by the 17 November 2026 co-ownership decision; a fleet has one or more co-owners.
- **Companions are shared among users:** rejected; only one active user assignment per Companion.
- **Reader works indefinitely without a Backend:** rejected; bounded cached operation only.
- **One Deployment equals one fleet:** not accepted; the documented target explicitly allows multiple fleets per Deployment.
- **Admin/Fleet Owner as a private-message superuser:** rejected.
- **Delegated receive implies send-as:** rejected.
- **MECON or cloud service is necessary for ordinary MeshCore RF:** rejected.
- **An observed packet may automatically be exposed publicly or decrypted:** rejected.
- **BLE and Backend can both transmit the same draft automatically:** rejected.
- **Five bottom tabs (Chats / Nodes / Map / Tools / Settings) and a separate web-only management GUI with no Fleet tab:** superseded on 29 November 2026 by the four-tab Reader with a role-gated Fleet tab and role-aware Settings.

## Maintaining decisions

When changing an accepted decision, record: ID, previous behavior, new behavior, reason, decision date, migration/compatibility implications, and links to the updated normative docs. Contributors should treat discrepancies as a design-blocking question, not infer a new policy from issue title prefixes or legacy notes.
