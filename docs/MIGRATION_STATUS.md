# Migration status

MECON's Backend is moving into this repository one block at a time. Each block has a contract and synthetic conformance cases here, under `contracts/<name>/v1/`, checked by this repository's CI. The block moves in four stages:

1. **Contract published:** the contract and its cases are in this repository.
2. **Private reference passing:** the existing Backend, which is still private, replays the same cases in its own CI.
3. **Public implementation passing:** an implementation in this repository passes the same cases.
4. **Production switched:** a deployment runs on the public implementation behind a switch, with a tested way back.

Private code is removed only after stage 4. Blocks move in this order: capture and processing, then the observation contracts, the Reader API facade, the job lifecycle and device dispatch. The core (accounts, identity, key custody, domain persistence and federation) moves last.

*Status as of 2026-11-27. Each entry records only what has been checked.*

| Block | Contract | 1. Published | 2. Private reference | 3. Public implementation | 4. Production |
|---|---|---|---|---|---|
| Reader API | [`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml) | Yes: draft.11, 55 replayable cases | **Passing at draft.11**, in its own CI job (see below), with three strict expected failures and one case not applicable | In progress: [`reader-backend/`](../reader-backend/README.md) is a facade over session-lookup and core ports; it passes the cases with fake adapters only, in its own CI job. Both HTTP adapters are merged (`HttpSessionLookup` and `HttpReaderCore`, which serve REST and SSE to the Reader and reach the core over the two contracts below); they have run only against fakes and a stub. No public core implementation exists, and an interop run against the reference Backend's reader-core is pending | No: not deployed anywhere |
| USB Connector | [`connector/v1`](../contracts/connector/v1/README.md), [`connector-hold/v1`](../contracts/connector-hold/v1/README.md) | Yes: wire contracts and fixtures | Not applicable: there is no private Connector | [`connector/`](../connector/README.md): passes its unit, fake-device and broker integration tests; the hold contract is at draft.5 (a board whose serial DFU was interrupted after data writing began is reported as needing a UF2 copy and never retried) and the MQTT contract at draft.2: a `busy` or `failed` answer to the gate's `deployment.get` is classified, not read as "not provisioned" (released in v0.9.5), and a stop during a serial DFU transfer ends on a whole frame and closes the port (v0.9.6). No deployed Connector is claimed to run those releases. Known limitation: see below | No |
| Observation reads | [`observations/v1`](../contracts/observations/v1/openapi.yaml) | Draft.4 (`observer_id` is scoped to the caller; observations are direct receptions only, and null means not reported): schemas, fixtures and 14 replayable cases ([`cases/`](../contracts/observations/v1/cases/README.md)) | Replays the cases in its own CI (reported by the reference's maintainers, not independently checked here; the pinned commit and counts are not recorded here) | **Passing**: [`reader-backend/`](../reader-backend/README.md) serves observations/v1; all 14 published cases pass, 14 of 14, none skipped, in its CI job | No |
| Observation capture | [`observation-subscription/v1`](../contracts/observation-subscription/v1/README.md), [`raw-capture/v1`](../contracts/raw-capture/v1/README.md) | Drafts: raw capture draft.3, subscription draft.2; schemas and 10 fixtures | **Replay merged** in the private reference Backend for both (raw capture draft.3, subscription draft.2) | **Passing**: [`capture/`](../capture/README.md) replays all 10 published fixtures (raw capture A to F, subscription A to D), 10 of 10, in its own CI job | **No. Shadow trial only, no parity evidence** (see below) |
| Observation processing | [`observation-processing/v1`](../contracts/observation-processing/v1/README.md) | Draft (`1.0.0-draft.1`): schemas, replayable fixtures and a reference processor | **Replay merged** in the private reference Backend, pinned at commit 20b3f3b | **Passing**: [`processing/`](../processing/README.md) replays all 5 published fixtures (A to E, the crash step included), 5 of 5, in its own CI job | No |
| Session lookup | [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml) | Draft (`1.0.0-draft.3`, adds 422 `malformed_request` and the base-path line): schemas, fixtures and 20 replayable cases ([`cases/`](../contracts/session-lookup/v1/cases/README.md)); cache timing, stream close on revocation and feed-down closing are not replayable and need implementation tests | Replays the cases in its own CI (reported by the reference's maintainers, not independently checked here; the pinned commit and counts are not recorded here) | HTTP adapter merged in `reader-backend/`; fakes and a stub only, no interop run against a real core | No |
| Reader core | [`reader-core/v1`](../contracts/reader-core/v1/openapi.yaml) | Draft.3 (after a core implementer's review; a long-poll batch is a state sync): one operation per `ReaderCore` port method, fixtures and 49 replayable cases ([`cases/`](../contracts/reader-core/v1/cases/README.md)) | Its implementation and the replay of the cases are in review, not yet merged; an interop run of the facade's adapter against it follows | [`reader-backend/`](../reader-backend/README.md): the fake core and a stub core pass the cases (49 of 49 over HTTP; 43 of 49 on the fake, 6 not applicable to a Python port); the `HttpReaderCore` adapter is merged and has run only against that stub; no public core | No |
| Anonymous public map feed | [`public-map/v1`](../contracts/public-map/v1/openapi.yaml) | Draft (`1.0.0-draft.1`): the polled feed at `/api/public/v1` (`GET /nodes`, and `GET /events` with a `since` cursor; not SSE), 22 replayable cases ([`cases/`](../contracts/public-map/v1/cases/README.md)), synthetic fixtures and a case-checker mutation check | Replays the cases in its own CI (reported by the reference's maintainers, not independently checked here; the pinned commit and counts are not recorded here) | Not started | No |
| Job lifecycle and device dispatch | [`job-lifecycle/v1`](../contracts/job-lifecycle/v1/README.md), [`device-dispatch/v1`](../contracts/device-dispatch/v1/README.md) | Draft: schemas, a typed command catalogue, 13 replayable fixtures (job lifecycle A to H and K, device dispatch I to L) and reference models; timing under load and real signing are not replayable and need implementation tests | **Replay merged** in the private reference Backend, pinned at commit fd339c8: every fixture case replayed against its own request and job code in its CI shards, with the cases it cannot express skipped as not applicable and each known gap held as a strict expected failure, per case | Not started | No |
| Broker and Proxy | [`broker/v1`](../contracts/broker/v1/README.md), [`proxy/v1`](../contracts/proxy/v1/README.md) | Draft (broker `1.0.0-draft.1`, Proxy `1.0.0-draft.2`), interface only: broker topic and ACL tables per role with TLS and secure WebSocket rules, one active connection and the Backend's view of a device's broker switch (37 replayable cases); the Proxy's registration, routing, REST and SSE forwarding, limits, no persistence, the public route allowlist drawn from the published OpenAPI documents and negative security cases (41 replayable cases), including both coverage upload routes with `X-API-Key` passed through and never logged. The tunnel wire protocol is not chosen; provider feasibility is not yet measured | Not applicable: there is no private implementation | Not started: only a fake broker, device, Backend and Proxy in `contracts/` replay the cases | No |
| Broker discovery and failover | [`broker-discovery/v1`](../contracts/broker-discovery/v1/README.md) | Draft (`1.0.0-draft.1`), interface only; target, not built: how a device or transparent Connector discovers broker candidates on a trusted LAN (DNS-SD records), verifies them against a provisioned Deployment CA with no trust on first use and CA rotation, keeps one active broker in the order trusted LAN, primary, secondary, switches with hysteresis, backoff and failback, never resends or retransmits on a switch, and what a Backend sees (43 replayable cases). The firmware status is stated as its owner reports it (what exists, what differs, what is missing; the missing items are P4 firmware work, none built); the numeric parameters are open | Not applicable: there is no private implementation | Not started: only a fake selector, brokers, device and Backend in `contracts/` replay the cases. The Connector has the failover part (ordered list, backoff, hold-down, make-before-break return) but no discovery or trust-set update, and its failback probe conflicts with the broker contract's client id rule | No |
| Coverage ingestion and federation catch-up | [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) | Draft (`1.0.0-draft.1`), interface only; target, not built: a native upload route with scoped credentials, consent and durable acknowledgment; a compatibility route for an unmodified MeshMapper app's custom forwarding (best effort, the app does not retry); stable observation identifiers and deduplication across endpoints; the mapping of TX, RX, DISC, TRACE, DEFER and SCOPES with deferred pings and scope answers kept apart from coverage evidence; and the same-Deployment catch-up (events, cursors, chunked pages, tombstones, retention) with deterministic convergence of raw records. 39 replayable cases. Pinned to the third party's published app source; its server contract was not public and was not read. The owner's policy choices of 2 December 2026 are stated in it as rules: 365-day retention at most, tombstones kept retention plus 30 days, the contact key dropped unless the source opts in, scoped credential creation, a recorded consent per source, raw records read by the source owner and, coarsened, the fleet owner, and the compatibility route through the Proxy | Not applicable: there is no private implementation | Not started: only a fake Deployment in `contracts/` replays the cases | No |

## Contract inventory

Every versioned contract in `contracts/`, and the contracts proposed for the deployment profiles. Versions are those in the files as of this writing. *Published* means the contract and its cases or fixtures are in this repository. *Tested* means what replays or runs against it. *Merged* means a public implementation is in this repository. *Deployed* means serving users from this repository's code. The contract owner is this repository unless the row says otherwise; the owner of an implementation is the directory named. The existing per-stage detail is in the table above.

| Contract | Version | Published | Tested | Merged | Deployed |
|---|---|---|---|---|---|
| [`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml) | `1.0.0-draft.11` | Yes, 55 cases | Reference Backend replay: 51 pass, 1 not applicable, 3 strict expected failures; facade passes with fakes | Facade in `reader-backend/` | No |
| [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml) | `1.0.0-draft.3` | Yes, 20 cases | Reference replay reported by its maintainers; facade adapter against fakes and a stub | HTTP adapter in `reader-backend/` | No |
| [`reader-core/v1`](../contracts/reader-core/v1/openapi.yaml) | `1.0.0-draft.3` | Yes, 49 cases | Fake and stub core pass; reference replay in review | HTTP adapter in `reader-backend/`; no public core | No |
| [`observations/v1`](../contracts/observations/v1/openapi.yaml) | `1.0.0-draft.4` | Yes, 14 cases | 14 of 14 in the facade's CI; reference replay reported by its maintainers | Facade in `reader-backend/` | No |
| [`public-map/v1`](../contracts/public-map/v1/openapi.yaml) | `1.0.0-draft.1` | Yes, 22 cases | Reference replay reported by its maintainers | Not started | No |
| [`raw-capture/v1`](../contracts/raw-capture/v1/README.md) | `1.0.0-draft.3` | Yes | 10 fixtures shared with subscription, all replay in `capture/` | `capture/` | Replay parity on 9,314 real captures (2026-12-02); no live-network test; not cut over |
| [`observation-subscription/v1`](../contracts/observation-subscription/v1/README.md) | `1.0.0-draft.2` | Yes | As raw capture | `capture/` | Replay parity as raw capture (2026-12-02); no live-network test; not cut over |
| [`observation-processing/v1`](../contracts/observation-processing/v1/README.md) | `1.0.0-draft.1` | Yes | 5 of 5 fixtures in `processing/` | `processing/` | No |
| [`connector/v1`](../contracts/connector/v1/README.md) | `1.0.0-draft.2` | Yes | Connector unit, fake-device and broker integration tests | `connector/` | Test bench only |
| [`connector-hold/v1`](../contracts/connector-hold/v1/README.md) | `1.0.0-draft.5` | Yes | As `connector/v1` | `connector/` | Test bench only |
| [`job-lifecycle/v1`](../contracts/job-lifecycle/v1/README.md) | `1.0.0-draft.1` | Yes, 14 fixtures with device dispatch | Reference replay merged; reference models here | Not started | No |
| [`device-dispatch/v1`](../contracts/device-dispatch/v1/README.md) | `1.0.0-draft.1` | Yes | As job lifecycle | Not started | No |
| [`broker/v1`](../contracts/broker/v1/README.md) | `1.0.0-draft.1` | Yes, 37 cases | Fake broker, device and Backend replay all 37 in `contracts/` CI, with a mutation check | Not started | No |
| [`broker-discovery/v1`](../contracts/broker-discovery/v1/README.md) | `1.0.0-draft.1` | Yes, 43 cases | Fake selector, brokers, device and Backend replay all 43 in `contracts/` CI, with a mutation check | Not started | No |
| [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) | `1.0.0-draft.1` | Yes, 39 cases | A fake Deployment replays all 39 in `contracts/` CI, with a mutation check | Not started | No |
| [`proxy/v1`](../contracts/proxy/v1/README.md) | `1.0.0-draft.2` | Yes, 41 cases | Fake Proxy and Backend tunnel replay all 41 in `contracts/` CI, with a mutation check | Not started | No |

### Proposed contracts (not published)

These have no version, no file in `contracts/`, no tests, no implementation and no deployment. They are proposed until published, and the profiles that depend on them are target design only.

| Proposed contract | Purpose | Planned dependency |
|---|---|---|
| Reader endpoint discovery and failover | Authenticated endpoint catalogue, per-instance session, origin and revocation rules, SSE cursor reconciliation, safe command handling across peers. The device and Connector side, broker discovery and failover, is published as a draft above | Planned: Reader and native client work, federation |
| Federation | Backend-to-backend versioned events, cursors, catch-up, tombstones | Planned: the core, which moves last |
| Coverage ingestion and convergence | The contract is published as a draft above. Still to do: the coverage ingester and API in a Backend, the application-state federation that carries credentials and consent, the reading surface for raw records, and the credential and consent interfaces | Planned: coverage ingester and federation port |

Contracts owned elsewhere: the firmware wire contracts belong to the [mecon-firmware](https://github.com/hoejriis/mecon-firmware) project. The connector contracts here depend on them.

### Dependencies and stages

Independently testable today: capture and processing, observation reads, the public map feed, the session-lookup and reader-core contracts, the Reader API, the connector contracts, job lifecycle and device dispatch, the broker and Proxy contracts and the broker discovery contract (which depend on nothing in the core), and the coverage ingestion contract (a fake Deployment replays its cases). Each has its own conformance cases and can be tested without the others. The proposed contracts add: endpoint discovery (depends on the Reader API and federation), coverage ingestion in a Backend (depends on federation and the Proxy route), federation (depends on the core). No contract has reached stage 4, and nothing here implies a production cutover or a change to the hosted Backend.

### Unresolved decisions

The list of unresolved design decisions for the deployment profiles is kept in the [decision register](ARCHITECTURE_DECISIONS.md#open-questions).

## Reader API, stage 2

The private Backend vendors `contracts/reader-api/v1` at draft.11 and replays each case in a dedicated CI job, which its server test gate requires. Its results at draft.11, 55 cases:

- **51 cases pass.**
- **1 case is not applicable** (`leases-04`): it covers a Backend that offers no offline leases, and this one always offers them.
- **3 cases are strict expected failures:**
  - `session-15` and `session-16`: during a session-lookup outage the reference Backend answers an error (500) instead of the contract's 503 `unavailable`.
  - `messaging-12`: private channel names. The contract makes them unique within a fleet, but the reference Backend still makes them unique across the instance. The decision is taken and the change is pending.

Each expected failure is marked so that the job fails once the case starts passing unannounced.

Earlier, at draft.10, the replay found that the login request accepted unknown body fields that the contract forbids; that is fixed, and production has refused such a request with 422 since 2026-11-22.

## Observation capture: shadow trial

The public `capture/` service, release v0.9.2, has run since 2026-11-25 as a bounded 7-day shadow trial beside the hosted Backend. Its bounds:

- **Subscribe-only:** it holds a subscribe-only login and publishes nothing.
- **Time-bounded:** 7 days from 2026-11-25.
- **No cutover:** the hosted Backend remains the only capture path that serves users.

State so far: connected and subscribed, but it has received **no** observation traffic, because no observer publishes to that broker yet. There is therefore **no capture-parity evidence**. A connected subscriber is not parity, and the trial does not count as stage 4.

## Known limitation: serial DFU recovery

On the nRF52 boards tested, a serial DFU that is interrupted after data writing has begun (past the erase) can only be recovered by a UF2 copy with both the stock DFU tool and the Connector, including the Connector's clean stop. A later serial DFU may print success while the application never starts. UF2 is the accepted field recovery. From firmware v0.3.22 (a pre-release at the time of writing), releases carry a `recovery_uf2` asset for each nRF52 variant (listed in the release's update set). The Connector's clean stop (v0.9.6) avoids one way of interrupting a transfer; it does not make an interrupted one recoverable. The Connector detects that state and reports it as `needs-uf2-recovery` (connector-hold 12.9), and never retries a serial DFU for that device; that has run against fakes only, not yet on hardware.
