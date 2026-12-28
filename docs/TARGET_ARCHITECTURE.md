# Target architecture — public MECON application

**Target specification, with the current state stated elsewhere.** What is in production, what is rehearsed and what go-live means is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means); the architecture below is the target, and only what the dated record evidences is implemented. MVP1 was only the Device User Reader GUI. As of 2026-12-08 the staged migration of Backend blocks into this repository is approved and under way (see [migration status](MIGRATION_STATUS.md)). So far this repository holds contracts and conformance cases, the Reader, the USB Connector, the observation capture and processing services, a coverage ingestion service, and a Reader API facade (`reader-backend/`) that serves REST and server-sent events and reaches a core only through the session-lookup and reader-core contracts. The public core is partly built and runs only as a rehearsal, so it does not yet serve production users (dated availability: [deployments](DEPLOYMENTS.md#restricted-reader-deployment-and-availability); a release tag is not a deployment). The migration does not mean the public Backend replaces the hosted Backend, and the later architecture below remains target design until evidenced.

## Design goals

An approachable, self-hostable MeshCore companion service for **individuals and small communities equally**. Preserve independent MeshCore RF operation, allow an ordinary one-site Raspberry Pi deployment, and grow into multi-site/federated deployments without making a cloud operator mandatory. The public Backend and Reader form one application deployment, with a separate MQTT broker and optional transparent USB Connector.

```mermaid
flowchart TB
  subgraph CLIENT["User devices"]
    R["Reader web app · cached shell"]
    BLE["Direct BLE/USB Companion adapter"]
  end
  subgraph SITE["MECON site"]
    B["Backend · API + served Reader"]
    DB[("SQLite · application state")]
    BR["MQTT broker · Mosquitto"]
    USB["Transparent USB Connector"]
  end
  RF["MeshCore Companions / Repeaters / Room servers"]
  OTHER["Other Backend in same Deployment"]
  R <-->|"HTTPS REST + SSE"| B
  R <-->|"supported local BLE/USB"| BLE
  BLE <--> RF
  B <--> DB
  B <--> BR
  USB <--> BR
  USB <--> RF
  BR <--> RF
  B <-->|"direct authenticated HTTPS, MQTT fallback"| OTHER
```

## Components and boundaries

1. **Backend + Reader:** one deployed application. Backend is a Python modular monolith (the framework named in the architecture decision is FastAPI, a target; the facade and the coverage service built so far are Starlette), SQLite application database, versioned HTTPS REST and server-sent events (SSE) APIs, not WebSocket, account/session/authorization, messages/observations/history, device orchestration, and federation. Reader is a TypeScript/React client served by Backend (today a separately deployed restricted Reader for existing hosted-Backend users). An offline-capable shell is possible later; the Reader is not a separately hosted server.
2. **MQTT broker, and the optional Proxy:** standard Mosquitto with transparent transport and topic ACLs; no message decryption, user roles, device identity substitution or business logic. Devices use one active broker profile; Backends may attach to several brokers. The Proxy evolves this component (target): a stateless reverse HTTPS tunnel endpoint with a public route allowlist, beside the broker and logically isolated from it.
3. **USB Connector:** transparent serial-to-MQTT transport for local attached devices, not an identity authority, packet inspector or route planner. Direct browser BLE/USB is a separate Reader-device adapter.
4. **Firmware:** native MeshCore continues working without MECON. The independent [mecon-firmware](https://github.com/hoejriis/mecon-firmware) project defines optional managed-device capabilities, not a requirement to use MECON messaging.

**Reader facade and core (staged).** The target Reader API is served by a facade that owns the HTTP side (cookie, CSRF and Origin checks, request validation, error bodies, the SSE stream) and hands everything else to a core through four adapters: `HttpSessionLookup` (session lookup), `HttpReaderCore` (reader-core), `HttpTokenCore` (access tokens) and `HttpCoverageCore` (native coverage credentials). The adapters are merged; the core (accounts, identity, key custody, domain persistence) is the part that moves last. The internal contract routes (service-token gated, not user-facing) are for a private network only: they must never be reachable through a public reverse proxy.

## Identity and trust

Companion remains canonical custodian of its MeshCore private key. A separately authorized Backend may hold an explicitly delegated copy for online messaging. Reader does not persist private keys. Device signing authority is separate from MQTT credentials. A Deployment has a long-lived authority and Backends have distinct instance identities; broker reachability is not administrative authority.

## Messaging, observations and authorization

The Backend deduplicates packets while preserving independent reception evidence and provenance. Raw observations never confer message decryption rights. Observation reads serve direct receptions only; an unreported value is null, never an estimate. The anonymous public map is a separate, polled feed (`/api/public/v1`, specified by `contracts/public-map/v1`), not SSE and not part of the authorized projection. Device Users read messages addressed to public channels or their authorized identities/private channels; they do not receive a fleet packet-explorer entitlement. Fleet Owner and Instance Admin authority cannot bypass another user's private-message access. See [roles](ROLES_AND_PERMISSIONS.md), [User](USER_EXPERIENCE.md), [Fleet Owner](FLEET_OWNER_EXPERIENCE.md), [Admin](ADMIN_EXPERIENCE.md).

## Continuity, offline and federation

Backends in one Deployment can join via existing authorized continuity material, mutual instance authentication and approval; a separate cold-recovery path exists if no trusted Backend survives. Federation exchanges versioned application events and snapshots, not blindly mirrored SQLite files or executable jobs. Direct HTTPS first, MQTT fallback. Reader's later offline cache contains selected authorized data, encrypted and locally unlocked where supported; no full Backend replica. Unique unsent drafts must not be silently deleted or retransmitted on reconnect.

## Deployment shape

The target has four deployment profiles ([above](#deployment-profiles-target)). A single Raspberry Pi can host Backend+Reader, Mosquitto and USB Connector (the Local Only profile); components can instead be distributed. One administrator/trust domain can have several Backends, multiple fleets and users. See [deployments](DEPLOYMENTS.md), [component contracts](COMPONENTS.md), [privacy](SECURITY_AND_PRIVACY.md) and [roadmap](ROADMAP.md).

## Deployment profiles (target)

Four composable profiles, accepted as the target on 29 November 2026 ([decision](ARCHITECTURE_DECISIONS.md#deployment-profiles-proxy-and-reader-endpoints--accepted-29-november-2026)). **None is shipped**; the single-site diagram above is the Local Only shape. Cloud and Local run identical Backend software, each with its own SQLite, and no peer is a privileged primary. Per-profile operation, failure behaviour and migration are in [deployments](DEPLOYMENTS.md).

Notation: a *full Backend* is Backend, served Reader, application SQLite, and the coverage API and ingester with a separate coverage SQLite. The *Proxy* is a stateless cloud component: a broker plus a reverse HTTPS tunnel endpoint and a public route allowlist.

### Cloud Only

```mermaid
flowchart LR
  subgraph CLIENT["User devices"]
    R["Reader"]
  end
  subgraph CLOUD["Cloud host"]
    B["Full Backend"]
    DB[("App SQLite")]
    CDB[("Coverage SQLite")]
    BR["Broker"]
  end
  DEV["Devices and USB Connectors"]
  R <-->|"HTTPS REST + SSE"| B
  B <--> DB
  B <--> CDB
  B <--> BR
  DEV <-->|"MQTT TLS / WSS"| BR
```

### Local Only

```mermaid
flowchart LR
  subgraph CLIENT["User devices on the site network"]
    R["Reader"]
  end
  subgraph SITE["Local host"]
    B["Full Backend"]
    DB[("App SQLite")]
    CDB[("Coverage SQLite")]
    BR["Local broker"]
  end
  DEV["Devices and USB Connectors"]
  R <-->|"HTTPS on the LAN"| B
  B <--> DB
  B <--> CDB
  B <--> BR
  DEV <-->|"MQTT"| BR
```

No Internet dependency. Remote access is not part of this profile.

### Local + Proxy (recommended)

```mermaid
flowchart LR
  subgraph CLIENT["User devices"]
    R["Reader"]
  end
  subgraph CLOUD["Cloud: stateless Proxy"]
    PX["Proxy: route allowlist, HTTPS termination"]
    CBR["Cloud broker"]
  end
  subgraph SITE["Local host"]
    B["Full Backend"]
    DB[("App SQLite")]
    CDB[("Coverage SQLite")]
    LBR["Local broker"]
  end
  DEV["Devices"]
  R <-->|"direct, on the LAN"| B
  R <-->|"HTTPS via Proxy"| PX
  PX <-->|"outbound reverse HTTPS tunnel, opened by the Backend"| B
  B <--> DB
  B <--> CDB
  B <-->|"MQTT"| LBR
  B <-->|"MQTT TLS / WSS"| CBR
  DEV <-->|"one active broker, LAN first"| LBR
  DEV <-->|"failover"| CBR
```

### N × Local + Cloud + Proxy

```mermaid
flowchart TB
  subgraph CLIENT["User devices"]
    R["Reader"]
  end
  subgraph PXH["Cloud host A: stateless Proxy"]
    PX["Proxy"]
    CBR["Cloud broker"]
  end
  subgraph CLH["Cloud host B: full cloud peer"]
    CB["Full Backend (cloud peer)"]
    CDB[("Own SQLite files")]
    CBR2["Cloud peer's own broker"]
  end
  subgraph S1["Site 1"]
    L1["Full Backend (local peer 1)"]
    D1[("Own SQLite files")]
  end
  subgraph SN["Site N"]
    LN["Full Backend (local peer N)"]
    DN[("Own SQLite files")]
  end
  R <-->|"direct local, else cloud peer, else via Proxy"| L1
  R <--> CB
  R <--> PX
  PX <-->|"outbound tunnel"| L1
  PX <-->|"outbound tunnel"| LN
  L1 <-->|"versioned events, authenticated"| CB
  LN <-->|"versioned events, authenticated"| CB
  L1 <-->|"versioned events, authenticated"| LN
  L1 <--> CBR
  LN <--> CBR
  CB <--> CBR
```

The Proxy preferably runs on a provider independent of the cloud peer, so that one provider outage does not remove both. The diagram shows logical links; which peers reach which broker is a deployment choice. The whole diagram is target design.

### Logical components, process boundaries and trust

| Component | Process and package boundary | Holds | Trusted with |
|---|---|---|---|
| Full Backend | One Python process plus the served Reader assets (target; the facade in `reader-backend/` and the coverage service in `coverage/` are the merged parts, neither deployed) | Application SQLite, coverage SQLite (a separate file), delegated key material where authorized | Accounts, sessions, authorization, messages, observations, coverage, device jobs, federation |
| Coverage API and ingester | Independent logical component inside every full Backend; its own database (the `coverage/` service implements it standalone, not deployed and not wired into a Backend) | Raw coverage observations and their ingestion state | Coverage authorization; never message content |
| Broker | Standalone Mosquitto, independently deployable | Transient connection and session state only | Transport and topic ACLs; no signatures, identity or decryption |
| Proxy | Stateless process that extends the broker component; MQTT and the tunnel are logically isolated | Transient routing and connection state only; no durable application data or queue | HTTPS termination of the public routes it carries (initially); no application authority |
| USB Connector | Headless service beside a radio | Nothing durable of the application | Transport only |
| Reader | Browser app; later a native app | Encrypted bounded cache, never private keys | Nothing beyond what the Backend lease and session grant |

### Dependency graph

```mermaid
flowchart LR
  R["Reader"] --> RA["reader-api"]
  RA --> F["Facade"]
  F --> SL["session-lookup"]
  F --> RC["reader-core"]
  SL --> CORE["Core: accounts, identity, keys, persistence, federation"]
  RC --> CORE
  CAP["capture and processing"] --> OBS["observation reads"]
  OBS --> F
  CORE --> DISP["job lifecycle and device dispatch"]
  DISP --> BRK["broker / Proxy (draft contracts, not built)"]
  CN["USB Connector"] --> BRK
  PX["Proxy route allowlist (draft contract, not built)"] --> RA
  PX --> PM["public map"]
  PX --> COV["coverage upload"]
  COV --> CORE
```

Boxes marked draft contracts have published drafts ([`broker/v1`](../contracts/broker/v1/README.md), [`proxy/v1`](../contracts/proxy/v1/README.md)) and no implementation. The core is the part that moves last ([migration status](MIGRATION_STATUS.md)).

### Public and internal routes

Through the Proxy: the Reader REST and SSE API, the polled anonymous public map feed, the coverage upload routes ([`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md), draft) and static Reader assets, each by an explicit allowlist. **Never** through the Proxy or any public reverse proxy: the session-lookup and reader-core routes and any internal management route. Those stay on a private network behind a per-deployment service token.

### Data custody

Each full peer owns its own copy of the application state it holds and its own coverage store. A peer is not a replica of another peer's file: federation moves versioned events, never SQLite files. The Proxy and the broker own no application data. The cloud operator of a Cloud peer, like any Backend operator, can read what that Backend holds; see [security](SECURITY_AND_PRIVACY.md#endpoint-trust-and-the-proxy-target).

## MVP1 exception

The **first implementation** is a new Bluefy-focused Device User Reader (the web Reader now also has a Fleet workspace built against draft contracts, see [Reader interaction specification](READER_UX.md)). It uses direct BLE where proven and a versioned API on the **existing MECON Backend**, which continues to run MQTT, USB Connector, account and online messaging services. The new public Backend, fleet/admin screens, federation, advanced offline support and deployment packaging are **target-only**. See [MVP1 architecture](MVP1_ARCHITECTURE.md).
