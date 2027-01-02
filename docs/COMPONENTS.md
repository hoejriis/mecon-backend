# Components and interface ownership

This page has two parts: the eight components that exist in this repository today (below), and the target roles and interface ownership of the complete system (from [Target roles](#target-roles)). What is in production is stated once, in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means); the status column here repeats none of it, and the dated evidence is in [deployments](DEPLOYMENTS.md#restricted-reader-deployment-and-availability). The migration of Backend blocks into this repository is staged; see [migration status](MIGRATION_STATUS.md).

## The eight components

| Component | Directory | Role | Contracts consumed | Contracts published | Status |
|---|---|---|---|---|---|
| core | [`core/`](../core/README.md) | The public Backend core: one Starlette process with twelve modules (messaging, identity, devices, observations, federation, operations, tokens, jobs, coverage sources, custody, leases, diagnostics), SQLite storage, migrations, backup and internal health routes | [`broker`](../contracts/broker/v1/README.md) (the jobs module's transport) | [`session-lookup`](../contracts/session-lookup/v1/openapi.yaml), [`reader-core`](../contracts/reader-core/v1/openapi.yaml) (in part), [`access-tokens`](../contracts/access-tokens/v1/README.md) (in part), [`endpoint-discovery`](../contracts/endpoint-discovery/v1/README.md) (in part), [`device-management`](../contracts/device-management/v1/README.md) (enrolment and reads), [`admin-api`](../contracts/admin-api/v1/README.md) (the broker status), [`connector-hold`](../contracts/connector-hold/v1/README.md) (the hold socket), and the stores of [`job-lifecycle`](../contracts/job-lifecycle/v1/README.md), [`device-dispatch`](../contracts/device-dispatch/v1/README.md) and [`identity-custody`](../contracts/identity-custody/v1/README.md) | Rehearsal only |
| reader-backend | [`reader-backend/`](../reader-backend/README.md) | The Reader API facade (REST and SSE), the anonymous public map feed as a separate app, and the app test endpoint | Through its adapters, among them [`session-lookup`](../contracts/session-lookup/v1/openapi.yaml) (`HttpSessionLookup`), [`reader-core`](../contracts/reader-core/v1/openapi.yaml) (`HttpReaderCore`), [`access-tokens`](../contracts/access-tokens/v1/README.md) (`HttpTokenCore`) and the native coverage credential operations of the Reader API (`HttpCoverageCore`) | [`reader-api`](../contracts/reader-api/v1/openapi.yaml), [`observations`](../contracts/observations/v1/openapi.yaml), [`public-map`](../contracts/public-map/v1/openapi.yaml), the access-token and endpoint-discovery routes, and five reads of [`device-management`](../contracts/device-management/v1/README.md) and [`admin-api`](../contracts/admin-api/v1/README.md) | Facade and map feed in production |
| reader | [`reader/`](../reader/README.md) | The web Reader: GUI, direct BLE and USB, offline cache | [`reader-api`](../contracts/reader-api/v1/openapi.yaml), [`observations`](../contracts/observations/v1/openapi.yaml), [`device-management`](../contracts/device-management/v1/README.md), [`endpoint-discovery`](../contracts/endpoint-discovery/v1/README.md) | None | Served as the restricted Reader |
| connector | [`connector/`](../connector/README.md) | The transparent USB serial-to-MQTT (or hold socket) bridge | [`broker`](../contracts/broker/v1/README.md), [`connector-hold`](../contracts/connector-hold/v1/README.md) | [`connector`](../contracts/connector/v1/README.md) | Implemented; no user deployment recorded |
| capture | [`capture/`](../capture/README.md) | The receive-only observation capture: subscribes to brokers and archives every message unchanged | [`observation-subscription`](../contracts/observation-subscription/v1/README.md) | [`raw-capture`](../contracts/raw-capture/v1/README.md) | In production |
| processing | [`processing/`](../processing/README.md) | Turns the capture archive into deduplicated packets, receptions and hourly aggregates | [`raw-capture`](../contracts/raw-capture/v1/README.md) | [`observation-processing`](../contracts/observation-processing/v1/README.md) | In production |
| coverage | [`coverage/`](../coverage/README.md) | The coverage ingestion service: native and forwarded uploads, catch-up between peers, a store of its own | The credential and consent records of the core (off by default) | [`coverage-ingestion`](../contracts/coverage-ingestion/v1/README.md) | Implemented; no deployment recorded |
| deploy | [`deploy/`](../deploy/README.md) | Caddy configuration, security headers and the compose files of the deployments | None | None | Not a service |

The contracts are in [`contracts/`](../contracts/), with their synthetic fixtures; the version, status and open gaps of each are in the [contract inventory](CONTRACT_INVENTORY.md).

## Target roles

**Only the Device User Reader GUI was MVP1.** The rest of this page describes the complete future system and the ownership of its contracts.

| Component | Responsibility | Must not do |
|---|---|---|
| Reader (React/TypeScript) | GUI, capability-aware navigation, direct supported BLE/USB, selected offline cache later | Online MQTT login, Backend business logic, private-key custody, admin bypass |
| Backend (Python modular monolith; the framework is a target, see below) | Session/auth, user/fleet authorization, message/observation history, send orchestration, device jobs, federation | Implicitly treat operator as user, infer RF ACK/read receipts |
| SQLite | Application state and authorized history per Backend, plus a separate coverage database per full Backend | Serve as MQTT broker or federation transport |
| Mosquitto (broker) | Transparent MQTT routing/ACL, public/private transport profiles | Decrypt traffic, own identities, decide sharing permissions |
| Proxy (target; evolves the broker component) | Stateless public entry: outbound reverse HTTPS tunnel from a local Backend, public route allowlist, bounded forwarding, HTTPS termination (initially) | Persist application data or a queue, log payloads or credentials, hold application authority, expose internal routes |
| Coverage API and ingester (target; in every full Backend) | Accept mobile coverage uploads, store raw eligible observations in a separate coverage SQLite, converge them across same-Deployment peers | Receive message content, share across Deployments by default, depend on a third-party service |
| USB Connector | Transparent serial↔MQTT bridge for attached radio | Inspect plaintext, substitute identity, choose packet routes |
| mecon-firmware | Generic managed-device interfaces, telemetry, updates, native send/receive | Require MECON Backend, override native MeshCore RF independence |
| Companion | Canonical MeshCore identity, native RF, local BLE/USB | Delegate send-as merely from receive delegation |

## Deployment profile composition (target)

The four profiles ([deployments](DEPLOYMENTS.md)) are compositions of the same components. Nothing is added that a profile does not use.

| Component | Cloud Only | Local Only | Local + Proxy | N × Local + Cloud + Proxy |
|---|---|---|---|---|
| Full Backend (Reader, application SQLite, coverage SQLite) | 1, on a cloud host | 1, local | 1, local | N local, plus 1 cloud peer |
| Broker | With the Backend | With the Backend | Local, plus the cloud broker of the Proxy | Local and cloud brokers, plus the Proxy's |
| Proxy and reverse tunnel | No | No | Yes | Yes, separate from the cloud peer |
| USB Connector | Optional | Optional | Optional | Optional |

## Cloud peer versus Proxy

A **cloud full peer** is a Backend: it has accounts, sessions, an application SQLite and a coverage SQLite, holds authorized state and can be the only Backend of a Deployment. The **Proxy** is not a Backend: it has no database, no accounts and no authority, so losing or replacing it loses no application data. The two are separate processes and, in the largest profile, are deployed separately and preferably on independent providers. MQTT through the broker and the reverse HTTPS tunnel are two logically isolated trust boundaries with separate credentials; compromise of one grants nothing on the other.

## Public routes and internal routes

Through the Proxy and any public reverse proxy, by explicit allowlist only ([`proxy/v1/routes.json`](../contracts/archive/proxy/v1/routes.json), checked against the OpenAPI documents below):

| Public route family | Contract | Notes |
|---|---|---|
| Reader REST and SSE, `/api/reader/v1` | [`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml) | Authenticated session, CSRF and Origin checks stay at the Backend |
| Authorized observations | [`observations/v1`](../contracts/observations/v1/openapi.yaml) | Authenticated, capability-scoped |
| Polled anonymous public map, `/api/public/v1` | [`public-map/v1`](../contracts/public-map/v1/openapi.yaml) | Polled, not SSE |
| Coverage upload | [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) (draft); both upload routes are on the Proxy allowlist of [`proxy/v1`](../contracts/archive/proxy/v1/README.md), with `X-API-Key` passed through and never logged | Forwarded with bounds; acknowledged upstream only after durable acceptance; never queued at the Proxy |
| Static Reader assets | None | Served by the Backend |

**Never through the Proxy:** [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml) and [`reader-core/v1`](../contracts/reader-core/v1/openapi.yaml) routes, and any internal management route. They are internal, private-network calls gated by a per-deployment service token, and the allowlist is by public path, never by excluding an internal prefix.

## Coverage

Coverage is standard in every full Backend profile. The coverage API and ingester are independent of message handling and write to their own SQLite file. Raw eligible observations, not only aggregates, converge among the full peers of one Deployment through the federation port (versioned events and cursors, chunked catch-up, deletion tombstones; not SQLite replication). Uploads carry scoped ingestion credentials, consent and revocation, stable observation identifiers (so a retry or an endpoint failover does not duplicate a record), bounded batches, partial acceptance and durable acknowledgment. No raw message content is accepted, and nothing is shared across Deployments by default. An unmodified third-party mapping app that can forward its uploads over HTTP is a supported ingestion source, with best-effort delivery that depends on that app; native MECON clients upload independently and retry durably; no third-party cloud service is required. The ingestion and catch-up interface is published as a draft ([`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md)): a native upload route, a compatibility route for an unmodified MeshMapper app's custom forwarding (best-effort delivery that depends on that app), and the same-Deployment federation catch-up, with 41 replayable cases. The [`coverage/`](../coverage/README.md) service implements the ingest, compatibility and catch-up routes, the read and credential rules and a daily SQLite store and passes all 41 cases; it has not run in any deployment and is not wired into a Backend. It states the owner's policy decisions of 2 December 2026: retention of 365 days at most, tombstones kept retention plus 30 days, the contact key dropped unless the source opts in, scoped credential creation, a recorded consent per source, and who reads raw records ([contract inventory](MIGRATION_STATUS.md#contract-inventory)).

## Interface ownership summary (target)

The per-contract inventory (version, status, measured cases and replays, mutation checks, expected failures, open gaps) and the list of contracts that do not exist yet are in [contract inventory](CONTRACT_INVENTORY.md).

| Interface | Between | Contract status |
|---|---|---|
| Reader API | Reader and a full Backend | Published draft |
| Broker profiles and Proxy | Backend, device, Connector and Proxy | Published drafts ([`broker/v1`](../contracts/broker/v1/README.md), [`proxy/v1`](../contracts/archive/proxy/v1/README.md)): interface only; the tunnel wire protocol is not chosen |
| Broker discovery and failover | Device, Connector, Backend and brokers | Published draft ([`broker-discovery/v1`](../contracts/archive/broker-discovery/v1/README.md)): interface only; target, not built; firmware status stated: what exists, what differs, what is missing |
| Reader endpoint discovery and failover | Reader and every endpoint | Published draft ([`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md)): implemented in part and not deployed (the public core serves the catalogue, identity answer, grants and session exchange, the facade serves the routes, the web Reader chooses an endpoint; the Proxy is not built, and a native client exists in the separate app repository, simulated only); what a browser cannot do is stated; the owner's three choices were answered on 2 December 2026 and none is open |
| Cross-peer sends | Full peers of one Deployment | Published draft ([`cross-peer-sends/v1`](../contracts/cross-peer-sends/v1/README.md)): interface only; target, not built; how peers recognise one send attempt, which single peer transmits when more than one accepted it, what a partition does to an attempt in flight, and how peers of different versions read each other; its record is carried by the federation contract |
| Federation | Full peers | Published draft ([`federation/v1`](../contracts/federation/v1/README.md)): interface only; target, not built; the application-state event and its conflict rules per entity kind, catch-up by cursors and snapshots with tombstones, signed requests between instances, the 3600-second isolation bound on grants and exchanged-session sends, compatibility between versions, the carrying of the attempt record, and retiring a peer with the wipe of its data after convergence and an owner confirmation |
| Join, continuity, retirement and cold recovery | Full peers of one Deployment, a new instance, a Proxy address and the owner | Published draft ([`join-recovery/v1`](../contracts/join-recovery/v1/README.md)): implemented in part and not deployed (a single peer as its Deployment's authority: the recovery file, the signed authority set, manager revocation, root rotation, the sealed root in a backup; the join, retirement, cold recovery and the import of a sealed root, not yet merged, are not built); the pairing code and the Companion's continuity package, what each side proves, administrator approval, the catalogue version that admits a peer, the first catch-up, changing profile without changing the Deployment, retiring and removing a peer, cold recovery from the recovery key and a backup with what it cannot give back, and the devices' authority set and rotation statements signed by the root as the firmware's Deployment authority key; no choice is open: the owner's decisions are of 3 and 12 December 2026 |
| Settings and fleet scopes | Fleet and Settings workspaces, and a Reader for its own user, installation and connected device, with a full Backend | Published draft ([`settings-scopes/v1`](../contracts/settings-scopes/v1/README.md)): interface only; target, not built; who reads and writes the settings of each scope, preview then apply of a device change, confirmation of a destructive change, write-only secrets, scoped invitations, the last-owner rule, audit and capability discovery; co-owner operations are defined and not enabled; the Reader API stays the Device User's contract |
| Access tokens | Fleet and Settings workspaces, tools holding an agent token, and a Connector's hold socket, with a full Backend | Published draft ([`access-tokens/v1`](../contracts/access-tokens/v1/README.md)): implemented in part and not deployed (the public core serves the token operations and the hold-socket token check); agent, bridge and connector tokens, minted from a browser session only, listed and revoked by id by their minter only, each with a capped expiry, checked live on every use, revoked at once and with the changes that end their minter's role or assignment; an agent token reaches the core through the session lookup |
| Admin API | The Deployment workspace of an Instance Admin, with a full Backend | Published draft ([`admin-api/v1`](../contracts/admin-api/v1/README.md)): the core and the facade serve the broker status and the last log events (`readEvents`), the rest is target, not built; accounts (disabling with a retention, enabling, the Instance Admin role), fleets seen in three fields and created for an owner, public observation sources, the infrastructure inventory with health and node actions, the audit, backup and retention state, and federation, broker and Proxy status; every destructive action is previewed and confirmed and every change fails closed when the audit is down; no route reaches a message, a key or the recovery key |
| Device management (enrolment, assignment, firmware update, reads, capabilities) | Fleet Owner workspace, the Reader of a Device User, and every peer that holds a device | Published draft ([`device-management/v1`](../contracts/device-management/v1/README.md)): implemented only in part and not deployed (enrolment in the public core, on with its `[enrolment]` table, and reads; the facade serves the reads of jobs and enrolments; the rest is interface only, target, not built); the allowlist per role, enrolment bound over the Reader's direct connection and proven by the device, assignment and unassignment (and the system's own unassignment when an account is disabled, with the same identity-retirement job and no way for any caller to ask for it), an update by OTA or serial DFU confirmed only by the device's own hello, health, diagnostics and log reads, capability and unsupported answers, jobs owned by the accepting peer and expiring after at most seven days, and an audit of ids; the owner decided its five choices on 3 December 2026 and none is open |
| Coverage ingestion and convergence | Uploaders, Proxy and full peers | Published draft ([`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md)): implemented by the `coverage/` service, not deployed and not wired into a Backend |
| Session lookup, reader-core | Facade and core | Published drafts, internal |
| Connector wire and hold | Connector, broker or Backend | Published drafts |

## Reader / Backend contract

Versioned HTTPS REST and server-sent events (SSE, not WebSocket) for account/session/capabilities, authorized messages/channels/contacts, assigned devices, send attempts/outcomes, selected offline synchronization later. Server-side enforcement is authoritative. Reader is normally served with Backend; MVP1 is served from a separate, access-restricted origin against the existing MECON Backend compatibility API ([Reader API contract](READER_API_CONTRACT.md), [OpenAPI](../contracts/reader-api/v1/openapi.yaml)); see [availability](DEPLOYMENTS.md#restricted-reader-deployment-and-availability).

## Facade and core (staged migration)

The public Reader facade (`reader-backend/`) serves the Reader API and the authorized observation projection; what is deployed is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means). It reaches a core only through four adapters, each with synthetic conformance cases or a stub in this repository:

- [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml): who a session is, and the revocation feed (adapter: `HttpSessionLookup`).
- [`reader-core/v1`](../contracts/reader-core/v1/openapi.yaml): one operation per core-owned capability, such as conversations, send attempts, the event feed and leases (adapter: `HttpReaderCore`).
- [`access-tokens/v1`](../contracts/access-tokens/v1/README.md): mint, list and revoke of access tokens (adapter: `HttpTokenCore`).
- The native coverage credential operations of the [Reader API](../contracts/reader-api/v1/openapi.yaml) (adapter: `HttpCoverageCore`).

These four are internal routes on a private network, gated by a per-deployment service token; they must never be exposed through a public reverse proxy. The public core in [`core/`](../core/README.md) serves the session lookup, the reader-core login and logout operations, `listDevices` (the caller's assigned devices) and `readEvents` (the caller's own events); the facade runs against it for the Reader API session cases, the reader-core cases it serves and an isolation suite over HTTP and server-sent events, and against fakes and a stub for everything else. See [migration status](MIGRATION_STATUS.md).

## Backend / broker / device

Backend may connect to multiple brokers concurrently. Devices use one active broker; signed MECON management authority is separate from MQTT credentials. Transparent USB Connector bridges a local device to broker, not to a second private Reader API. Direct Bluefy BLE adapter uses device capability evidence, not assumed protocol parity.

## Backend / Backend

Same-Deployment mutual authentication, direct HTTPS first, MQTT fallback, stable event identities, deterministic conflict handling, snapshots and tombstones. No executable-job replication or blanket copying of derived plaintext.

## Public contract boundaries

Native MeshCore semantics remain canonical. Generic firmware contracts live in [mecon-firmware](https://github.com/hoejriis/mecon-firmware); MECON-specific user/fleet policy lives in this application. See [target architecture](TARGET_ARCHITECTURE.md) and [security](SECURITY_AND_PRIVACY.md).

## Live packet observation API (cross-client contract)

Two privacy projections over common normalized reception events, each with its own machine-readable contract and synthetic fixtures:

- **Anonymous public projection:** [`contracts/public-map/v1`](../contracts/public-map/v1/openapi.yaml) (a draft), served at `/api/public/v1`: `GET /nodes` and a **polled** `GET /events` with a `since` cursor. It is a polled feed, not SSE, and it supersedes the earlier target path `/api/observations/v1/public`. It is described from the behaviour the reference Backend ships. A public implementation exists in `reader-backend/` (`python -m mecon_reader_backend.public_map`, its own process apart from the facade, with a commented `handle /api/public/v1/*` block in `deploy/Caddyfile`); it is off by default and runs as the third container of the first block on the production host (see the availability record in [deployments](DEPLOYMENTS.md#restricted-reader-deployment-and-availability)). No raw packets, observer identities, keys, private coordinates, source endpoints or privileged metadata. It feeds the [MeshContinuum public map](https://github.com/hoejriis/MeshContinuum).
- **Authenticated capability-scoped projection:** [`contracts/observations/v1`](../contracts/observations/v1/openapi.yaml) (a draft) under `/api/observations/v1/authorized`: per-authorized-user reception evidence with a bounded SSE stream. Direct receptions only (nothing inferred; null means not reported), and an `observer_id` is scoped to the caller. The facade in `reader-backend/` serves it and passes all 14 published cases. Fleet Owner and Admin analytics are future web-only [Fleet Owner](FLEET_OWNER_EXPERIENCE.md) and [Admin](ADMIN_EXPERIENCE.md) interfaces, not Device User Reader tabs. Operational privileges do not grant another user's private plaintext.

The website and Reader never subscribe to Backend MQTT or its SQLite database directly. See the [live observation contract](LIVE_OBSERVATION_API_CONTRACT.md).

## Transitional split during the staged migration

While the Backend moves in blocks, the existing hosted Backend implements Backend semantics, firmware integration and API contracts, and carries only minimal Reader screens that its own end-to-end tests need (for example device provisioning or live observation validation). This repository owns the polished Reader, including the Fleet Owner and Instance Admin screens and analytics views, and the standalone USB Connector. Public MQTT is the canonical USB Connector transport; the hosted Backend provides the compatible broker and device envelopes, authentication and job processing. The public Backend moves in testable blocks (see [migration status](MIGRATION_STATUS.md)): capture and processing, the observation contracts, the Reader API facade, the job lifecycle and device dispatch, and the core (accounts, identity, key custody, domain persistence, federation) last.

## Framework note

The target Backend is described as a Python modular monolith, with FastAPI named in the architecture decision. What is implemented is different: the Reader API facade in `reader-backend/`, the coverage service and the core are Starlette applications, so the repository has one web stack. The core in `core/` is one process with ten modules (messaging, identity, devices, observations, federation, operations, tokens, jobs, coverage sources and custody), its storage, migrations, integrity checks, backup, config and internal health routes. Of the domain, the `identity` module has accounts by invitation, magic-link sign-in bound to the asking Reader by a typed confirmation code, sessions and their revocation, and the operator commands with their audit entries (see [`core/README.md`](../core/README.md)). The `devices` module holds fleets, their owners and members, device records and their assignment to accounts, made by operator commands, and one capability resolver decides every caller-scoped answer. Of the lookup's capabilities, `devices` and `events` read `available` (the core serves `listDevices` and `readEvents`) and every other area reads `unavailable`.

## Native app

The native Apple app lives in the separate public repository [mecon-app](https://github.com/hoejriis/mecon-app), with an upstream import and a Swift Reader API adapter (`MECONReaderAPI`). Its design is kept there. Two decisions are made: the app authenticates to the Reader API exactly as the web Reader does (implemented in the app and checked only against a synthetic Backend) (a host-only session cookie, a CSRF token, the web Reader's origin, and a magic-link sign-in completed by typing the confirmation code the link's page shows into the app, which sends it with `POST /login/{request_id}/confirm`, with no new credential kind). The Backend is planned to push to native apps through the platform push service with minimal content only (the payload carries the conversation ID only, no unread count, never message text, sender, identity or keys), and neither the push token registration nor the sender is built.

## Reader MVP2 offline continuity and desktop USB (approved target)

After the first Reader MVP, the Reader supports encrypted bounded offline cache, trusted local unlock, Backend-issued scoped offline leases, and **direct desktop Chromium Web Serial** to a Companion. With a valid lease, an authenticated and locally unlocked user may send/receive through authorized **BLE or USB** while the Backend is unreachable. Lease expiry blocks outbound local actions; locally unlocked private cache becomes read-only. Browser USB is separate from the headless USB-to-MQTT Connector. Updates require user-confirmed activation and safe draft/attempt-preserving migration. The private Backend remains online authority; no functionality or hardware support is claimed verified. See [Reader MVP2 design](READER_MVP2_DESIGN.md) and [ADR](ARCHITECTURE_DECISIONS.md).
