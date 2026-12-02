# Contract inventory and gaps

Every interface between components of this system, the contract that fixes it (or the lack of one), and what has actually been checked. It complements [migration status](MIGRATION_STATUS.md), which tracks the four migration stages of each block, and [components](COMPONENTS.md), which names the interfaces.

Measured on 2026-12-02 from a clean checkout of `main` at commit `c7535bb3e6eb`, by running the validators in `contracts/` (`npm ci && npm test`, plus the four `scripts/mutation-*.mjs` scripts), not by copying figures from the other documents. These tables are copied by hand and will drift after the next contract change: re-measure before relying on them. Where a figure cannot be measured here it says so, and states the source of the figure the repository records.

## Three levels of "done", never mixed

| Level | Meaning | What counts as evidence |
|---|---|---|
| **Contract finalized** | The contract text, schemas and conformance cases are published here, validate, and the cases are checked by a mutation check where one exists. Every contract below is still a **draft**: none is finalized in the sense of a frozen `1.0.0`. | `npm test` in `contracts/` |
| **Reference replayed** | An implementation other than the contract's own fake or reference model replays the same cases and passes, with expected failures named. | A passing CI job of an implementation, or the reference Backend's own CI as its maintainers report it |
| **Hardware or production verified** | The behaviour has been observed on a real device, a real broker or a running deployment. | A recorded measurement, with its date and bounds |

A row below claims the second or third level only where this repository records evidence for it. "Not recorded" means the repository states nothing, which is different from "no".

## How the cases are checked in `contracts/`

Two different things are called a replay, and they are not equal:

- **Static case validation** (the Reader API, observations, session lookup, reader-core and public map): `contracts/` checks that each case file is well formed against its OpenAPI document (real operation, real parameters, a request body that fits or is marked invalid, a declared status and body shape, every operation covered). It does not execute the case against anything. Executing the cases is done by an implementation, for example the facade in `reader-backend/` and the reference Backend's own CI.
- **Executed replay in `contracts/`** (broker, broker discovery, Proxy, coverage ingestion, job lifecycle, device dispatch): a reference model or fake world in this directory executes every case or fixture step and compares the output exactly. That proves the cases and the written rules agree with each other; it does not prove any real implementation conforms.

## Measured results

`npm test` in `contracts/` exits 0: the lint step reports 3 warnings and no errors (unused components: two in the Reader API document and one in reader-core), the validators report `520 fixtures checked, 0 failures`, and the 58 unit tests pass.

| Contract | Version | Cases or fixtures measured |
|---|---|---|
| `reader-api/v1` | `1.0.0-draft.11` | 55 cases (devices 4, events 6, leases 9, messaging 14, send 7, session 15), all 18 operations covered; statically validated |
| `session-lookup/v1` | `1.0.0-draft.3` | 20 cases, both operations covered; statically validated |
| `reader-core/v1` | `1.0.0-draft.3` | 49 cases (events 7, leases 5, reads 10, send 8, session 12, transport 7), all 17 operations covered; the 28 schemas shared with the Reader API are identical |
| `observations/v1` | `1.0.0-draft.4` | 14 cases, all 3 operations covered; statically validated |
| `public-map/v1` | `1.0.0-draft.1` | 22 cases (access 3, events 13, nodes 6), both operations covered; statically validated |
| `raw-capture/v1` | `1.0.0-draft.3` | 6 fixtures (A to F; E holds 10 invalid cases), schema-validated |
| `observation-subscription/v1` | `1.0.0-draft.2` | 4 fixtures (A to D), schema-validated |
| `observation-processing/v1` | `1.0.0-draft.1` | 5 fixtures (A to E), schema-validated |
| `connector/v1` | `1.0.0-draft.2` | 54 cases (downlink 7, gate 19, upstream 28), mapping validated |
| `connector-hold/v1` | `1.0.0-draft.5` | 9 scripted fixtures (A to I, 112 steps) and 32 invalid frames, all rejected |
| `job-lifecycle/v1` | `1.0.0-draft.1` | 9 replayed fixtures (A to I, 275 steps) through a reference model, plus 21 invalid cases |
| `device-dispatch/v1` | `1.0.0-draft.1` | 3 replayed fixtures (I 18 steps, J 24 cases, L 8 runs) plus 23 invalid cases |
| `broker/v1` | `1.0.0-draft.1` | 37 cases, all executed by a fake broker, device and Backend |
| `broker-discovery/v1` | `1.0.0-draft.1` | 43 cases, all executed by a fake selector, brokers, device and Backend |
| `proxy/v1` | `1.0.0-draft.2` | 41 cases, all executed by a fake Proxy and Backend tunnel; the public allowlist is checked equal to the public operations of the OpenAPI documents |
| `coverage-ingestion/v1` | `1.0.0-draft.1` | 41 cases (adapter 10, federation 11, ingestion 20), all executed, plus 25 random orders of the same events converging on one state |

Two figures in the other documents differ from the measurement and are corrected here, not silently: the coverage ingestion cases number 41 (migration status says 39), and the job lifecycle and device dispatch fixtures number 14 files, 12 of them replayed and 2 invalid-document sets (migration status says 13, and omits job lifecycle fixture I, which the contract's own README lists).

### Mutation checks

A mutation check breaks one rule of the checker at a time and requires the suite to fail; a survivor means a case or check proves nothing. Measured by running each script:

| Script | Covers | Result |
|---|---|---|
| `mutation-broker-proxy.mjs` | broker and Proxy cases and checks | 116 of 116 mutants killed, no survivors, none inconclusive |
| `mutation-broker-discovery.mjs` | broker discovery cases and checks | 97 of 97 killed |
| `mutation-coverage-ingestion.mjs` | coverage ingestion cases and checks | 124 of 124 killed |
| `mutation-public-map.mjs` | the public map absence checks | 23 of 23 killed |

No mutation check exists in `contracts/` for the Reader API, session lookup, reader-core, observations, capture, processing, connector, hold, job lifecycle or device dispatch cases. The facade in `reader-backend/` runs its own mutants on its rules (a different object: it checks the implementation, not the cases).

### Public implementations run against the cases

Run once on 2026-12-02 in a clean Python 3.12 container from the same commit, with the locked development requirements (the same command each workflow runs, without its mutation step):

| Implementation | Result | Notes |
|---|---|---|
| `reader-backend/` | 595 passed, 9 skipped | Replays the Reader API, observation, session lookup and reader-core cases with fake adapters and a stub core. The skips are cases not applicable to the target (recorded in its README); the skipped cases were not individually re-derived here |
| `capture/` | 115 passed, 3 skipped | Raw capture and subscription fixtures. The skips were not individually examined here |
| `processing/` | 121 passed, 0 skipped | Processing fixtures |

The USB Connector's test suite was not run for this inventory. Its facade mutation script and the `capture/` and `processing/` mutation scripts were not run either.

## Inventory

Status values: **published draft** (contract and cases in `contracts/`), **in review** (open pull request, not merged), **proposed** (named in the architecture documents, no file), **missing** (needed, not named anywhere as a published or proposed contract). Reference replay is quoted as the repository records it.

| Interface | Between | Contract and version | Status | Cases and replay measured here | Mutation check | Reference replay as recorded | Expected failures | Open gaps |
|---|---|---|---|---|---|---|---|---|
| Reader API | Reader and a full Backend | `reader-api/v1` draft.11 | Published draft | 55 cases, statically validated | No | Private reference Backend passes at draft.11 in its own CI job: 51 pass, 1 not applicable, 3 expected failures. Public facade passes with fake adapters only | 3 strict: two where a session-lookup outage returns 500 instead of 503, one on private channel name uniqueness. 1 not applicable (no offline leases) | No settings or fleet routes; send request carries text only (see chat extensions below); no public core; no interop run against a real core |
| Session lookup | Facade and core | `session-lookup/v1` draft.3 | Published draft, internal | 20 cases, statically validated | No | Reference replay reported by its maintainers; the pinned commit and counts are not recorded | Not recorded | Cache timing, stream close on revocation and feed-down closing are not replayable and need implementation tests; no interop run against a real core |
| Reader core | Facade and core | `reader-core/v1` draft.3 | Published draft, internal | 49 cases, statically validated | No | Reference implementation and its replay are recorded as in review, not merged | 6 of 49 not applicable on the fake core (a Python port): 3 service token, 3 body that breaks the schema | Interop run of the facade's adapter against a reference core not done; no public core |
| Authorized observations | Reader and Backend | `observations/v1` draft.4 | Published draft | 14 cases, statically validated | No | Reference replay reported by its maintainers; pinned commit and counts not recorded | None. Public facade passes 14 of 14 | None recorded beyond the missing public core |
| Anonymous public map | Website and Backend | `public-map/v1` draft.1 | Published draft | 22 cases, statically validated | Yes, 23 mutants, all killed | Reference replay reported by its maintainers; pinned commit and counts not recorded | Not recorded | No public implementation started |
| Observation capture | Broker, ingester and store | `raw-capture/v1` draft.3, `observation-subscription/v1` draft.2 | Published draft | 10 fixtures, schema-validated | No | Replay merged in the private reference Backend (pinned commit not recorded here) | None recorded | A shadow trial of the public service has run bounded and subscribe-only; migration status records replay parity on a set of real captures and no live-network test. Neither is a cutover |
| Observation processing | Capture store and processor | `observation-processing/v1` draft.1 | Published draft | 5 fixtures, schema-validated | No | Replay merged in the private reference Backend, pinned at a recorded commit | None recorded | Public implementation replays 5 of 5 in its own job; no production use |
| Connector wire | USB Connector and broker | `connector/v1` draft.2 | Published draft | 54 cases, mapping validated | No | Not applicable: there is no private Connector | None | Firmware status stated in the contract; the Connector has run against a test bench only |
| Connector hold | Connector and Backend or agent | `connector-hold/v1` draft.5 | Published draft | 9 fixtures, 112 steps, 32 invalid frames rejected | No | Not applicable | None | The needs-UF2-recovery path has run against fakes only, not on hardware |
| Job lifecycle | Backend callers, workers, devices | `job-lifecycle/v1` draft.1 | Published draft | 9 fixtures replayed, 275 steps; 21 invalid cases | No | Replay merged in the private reference Backend, pinned at a recorded commit; each known gap held as a strict expected failure per case (the count is not recorded here) | Held per case in the reference; not enumerated here | Timing under load and real signing are not replayable; no public implementation |
| Device dispatch | Backend and device | `device-dispatch/v1` draft.1 | Published draft | 3 fixtures replayed (50 steps, cases and runs), 23 invalid cases | No | As job lifecycle | As job lifecycle | The command catalogue is a synthetic subset of 8 operations (contact put and remove, message send, packet transmit, config apply, job cancel and get, message get); no public implementation |
| Broker profiles | Backend, device, Connector, broker | `broker/v1` draft.1 | Published draft | 37 cases executed by fakes | Yes, in the shared 116 | Not applicable: no private implementation | None | Eight open items, among them the Backend role ACL to confirm against a running Backend, limit values, the opt-in public profile, and behaviours to verify on a running broker; nothing verified on a real broker |
| Proxy | Backend, Proxy, public clients | `proxy/v1` draft.2 | Published draft | 41 cases executed by fakes | Yes, in the shared 116 | Not applicable | None | Nine open items, among them the tunnel wire protocol (not chosen), numeric limits, takeover policy, instance spreading, pairing credential delivery; provider feasibility not measured |
| Broker discovery and failover | Device, Connector, Backend, brokers | `broker-discovery/v1` draft.1 | Published draft | 43 cases executed by fakes | Yes, 97 mutants, all killed | Not applicable | None | Eleven open items, among them numeric parameters, the LAN broker name form, anchor-rotation visibility, a signed leave-profile; the firmware side is stated and none of the missing firmware items is built |
| Coverage ingestion and catch-up | Uploaders, Proxy, full peers | `coverage-ingestion/v1` draft.1 | Published draft | 41 cases executed, 25 random orders converge | Yes, 124 mutants, all killed | Not applicable | None | Interface only; no ingester or API in a Backend; credential and consent state needs the application-state federation (see missing contracts) |
| Reader endpoint discovery and failover | Reader and every endpoint | `endpoint-discovery/v1` draft.1 | In review (open pull request, not merged) | Read from the pull request diff, not run here: 82 cases in 8 files, at the pull request head read on 2026-12-02 | The pull request carries a mutation script; not run here | Not applicable: no implementation | None | Depends on the Reader API and federation; the catalogue and handoff are target design only |
| Federation (application state) | Full peers | None | Proposed | None | No | None | None | See missing contracts |

Counts: 16 directories under `contracts/`, all published drafts, in 15 rows (raw capture and subscription share one row); 1 contract in review; 1 proposed (federation). Eight items are listed as missing contracts or shared rules below, federation among them.

Not an interface of its own but part of what is built: the facade `reader-backend/` (serves the Reader API and observations over the session-lookup and reader-core ports), `capture/`, `processing/` and `connector/` are implementations; their results are recorded in [migration status](MIGRATION_STATUS.md).

## Missing contracts

Each entry says what exists in part and where. None of these has a file under `contracts/`.

### Admin API

- **Exists in part:** the [administrator experience](ADMIN_EXPERIENCE.md) and [roles](ROLES_AND_PERMISSIONS.md) describe the Deployment workspace, governance (disabling a user, thirty-day recoverable retention, unassigning devices), infrastructure and audit as product behaviour. The Reader API's [session](../contracts/reader-api/v1/openapi.yaml) carries capability states, but no admin capability or operation.
- **Missing:** routes and schemas for accounts and invitations, user disable and the retention period, public source management, infrastructure inventory and health, audit reads, backup and retention settings, with the authorization rule that an administrator reads no private messages. Negative authorization cases (an administrator without a fleet grant touches no fleet).
- **Level reached:** product text only.

### Device Management API

- **Exists in part:** [`job-lifecycle/v1`](../contracts/job-lifecycle/v1/README.md) and [`device-dispatch/v1`](../contracts/device-dispatch/v1/README.md) fix how a typed command reaches one device and how its outcome is recorded; the catalogue is a synthetic subset of eight operations (`config.apply` is the only configuration operation). The Reader API lists a user's own devices read-only. The ownership operations (assignment, transfer, co-owner changes) are described in [fleet owner experience](FLEET_OWNER_EXPERIENCE.md) and the decision register only.
- **Missing:** the HTTP surface a fleet owner uses to create a job (who may ask for which operation on which device), field-level writable allowlists per device role, default preview then apply, over-the-air update, device health and diagnostics reads, assignment and unassignment, and the capability and unsupported-state answers for a stock-firmware device.
- **Level reached:** the Backend-to-device half is a published draft with a reference replay merged (as recorded); the caller-facing half is missing.

### Persistence and runner boundaries (in-process ports)

- **Exists in part:** the facade already reaches the core only through two ports with published contracts (session lookup and reader-core, each also an optional HTTP service). Capture and processing have a store boundary in [`raw-capture/v1`](../contracts/raw-capture/v1/README.md) and [`observation-processing/v1`](../contracts/observation-processing/v1/README.md). Job lifecycle names a worker claiming a job and a transport receiving a delivery.
- **Missing:** a statement, as ports rather than network services, of the persistence interface for the core's domain state (accounts, memberships, assignments, messages, jobs, audit), the runner or worker boundary (claim, lease, heartbeat, restart behaviour), and the transactional guarantees each port must give so that two implementations can be tested with the same port-level cases. Network exposure stays optional.
- **Level reached:** two ports are published; the remainder is implicit in the reference Backend and not written down.

### Federation (application state)

- **Exists in part:** the architecture decisions and [deployments](DEPLOYMENTS.md) say what federation must be (versioned events, stable identities, cursors, snapshots, tombstones, direct HTTPS first with MQTT as fallback, never database replication). [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) already contains a working same-Deployment catch-up for coverage records (events, cursors, chunked pages, tombstones, retention, convergence under random order), which is the only federated data type specified. The endpoint discovery pull request covers per-instance sessions and event cursor reconciliation across instances from the Reader's side.
- **Missing:** the event envelope and identity rules for application state (users, memberships, assignments, revocations, messages, settings), the conflict rules, mutual instance authentication, snapshot and tombstone semantics for each type, revocation propagation and its bound, partition behaviour and compatibility across versions.
- **Level reached:** proposed in text; one data type specified by another contract.

### Join and recovery

- **Exists in part:** [deployments](DEPLOYMENTS.md) describes a short-lived pairing code redeemed by a peer, an approved continuity flow using protected continuity material, a separate cold-recovery path, and states that the exact join, convergence and retirement procedure is unresolved. [security and privacy](SECURITY_AND_PRIVACY.md) names protected continuity packages. The admin experience lists join and recovery as admin tasks.
- **Missing:** the pairing and continuity message flows, what each side proves, what a retired peer's data becomes, how a profile change keeps the Deployment identity, cold recovery when no trusted Backend survives, and negative cases (a stale code, a wrong Deployment, an unapproved join).
- **Level reached:** product and security text only. Depends on federation.

### Settings and fleet scopes, role-scoped reads and writes

- **Exists in part:** [roles and permissions](ROLES_AND_PERMISSIONS.md) fixes who may do what at the level of product features. [access model](ACCESS_MODEL.md) separates three concerns and states that roles, assignments and revocation are Deployment state across peers. The Reader API has read-only reads of the caller's own devices, identities, channels and contacts, and a send with an identity chosen by the caller. The decision register records co-ownership, up to five devices per user, one active assignment per Companion and the rule that an owner or administrator reads no private messages. It lists co-owner invitation, removal and transfer transaction details as still to specify.
- **Missing:** a contract for the settings of each scope (user, application, a directly connected device, fleet, Deployment, individual infrastructure), role-scoped reads and writes, scoped invitations and co-owner operations, device writable allowlists with default preview and apply, infrastructure inventory and health with node actions, write-only secret provisioning, audit, destructive confirmation, backup and retention, federation, broker and Proxy status, capability discovery and the answer for an unsupported state. Synthetic negative authorization fixtures (a user outside the fleet, a co-owner removing the last owner, a device field outside the allowlist).
- **Level reached:** product text and fragments of the decision register.

### Chat extensions

What the current send contract carries, measured in [`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml): a send request has `identity_id`, a `target` (contact or channel) and a `text` of any length of at least one character; an identity has `can_send`, a key prefix and a device; nothing else about identity, scope, payload size or path is in the request or the attempt.

| Extension | What exists in part | What is missing |
|---|---|---|
| Primary identity designation | The decision register names a canonical primary identity per Companion; the `Identity` schema has no primary flag | A way to read which identity is primary and the rule that a send never substitutes another identity for the one chosen |
| Send-authorized versus receive-only identities | The register states delegated receiving up to four identities without send-as; `Identity.can_send` is the only distinction | Distinguishing "may send", "receive only" and "assigned but device absent", with negative cases that a receive-only identity is refused and never silently widened |
| Native payload budget | The text must fit one packet; the contract has no length bound and `invalid` is the only refusal | The actual budget after encoding and region overhead, exposed to the client before send, and an error that is not retryable on overrun |
| Region scope | Scope answers are discussed in the coverage contract and the firmware wire contracts, not in the Reader API | A way to state and read a region scope on a send or channel, and a refusal when the scope would be widened |
| Location sharing | The public map and observation contracts fix privacy projections of location; the register keeps location consent-gated | A representation of a shared location in a message, its consent state and its withdrawal |
| Direct (BLE or USB) versus Backend path | A Backend-path send never carries a local-path attempt; the Reader chooses a path explicitly; the lease contract scopes offline local operations | A capability statement per path, and reconciliation of a local send into Backend history without a duplicate or a silent switch |

Compatible extensions must keep the existing no-silent-double-send, no-uncertain-retry and automatic gateway coordination decisions.

### Cross-peer idempotency and no duplicate RF (shared rule)

- **Exists in part:** the Reader API (`Idempotency-Key` equal to the attempt id, same body returns the same attempt, different body is a conflict, a 5xx is ambiguous and never answered with a new attempt); job lifecycle fixture B (idempotent create) and the at-most-once-per-attempt delivery rule; device dispatch fixture L (origins never repeat, one round adds at most one, an acknowledgement ends further origins); broker discovery (a broker switch never resends); coverage ingestion (stable observation identifiers, deduplication across endpoints); the endpoint discovery pull request (no resend to another instance). The register states that how duplicate sends across peers are prevented is open.
- **Missing:** one rule, stated once and referenced by every contract above, covering the identity of an attempt across peers, which peer may transmit, what a partition does to an in-flight attempt, and how two peers that both accepted the same attempt converge to one transmission. Each existing contract then cites it rather than restating it.
- **Level reached:** the rule holds inside each contract separately; the cross-peer case is open.

## Public documentation hygiene

The public documents carry no tracker numbers. The architecture decision register had two (a cross-reference to a component and one to the GUI work) and now names them in words.
