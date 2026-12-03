# Contract inventory and gaps

Every interface between components of this system, the contract that fixes it (or the lack of one), and what has actually been checked. It complements [migration status](MIGRATION_STATUS.md), which tracks the four migration stages of each block, and [components](COMPONENTS.md), which names the interfaces.

Measured on 2026-12-02 from a clean checkout of `main` at commit `c7535bb3e6eb`, by running the validators in `contracts/` (`npm ci && npm test`, plus the four `scripts/mutation-*.mjs` scripts), not by copying figures from the other documents. These tables are copied by hand and will drift after the next contract change: re-measure before relying on them. Where a figure cannot be measured here it says so, and states the source of the figure the repository records.

The `admin-api/v1` figures were measured on 3 December 2026 on the branch that adds it (`npm test` in `contracts/`: 594 fixtures checked, 292 unit tests; `scripts/mutation-admin-api.mjs`), and need re-measuring once it is merged.

The `join-recovery/v1` figures were measured on 3 December 2026 on the branch that adds it (`npm test` in `contracts/`: 564 fixtures checked, 212 unit tests; `scripts/mutation-join-recovery.mjs`), and need re-measuring once it is merged.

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
| `federation/v1` | `1.0.0-draft.1` | 71 cases (envelope 11, conflict 15, catchup 7, auth 9, revocation 8, compat 7, attempts 6, retire 8), all executed by fake peers, plus 25 random orders of the same events converging on one state |
| `join-recovery/v1` | `1.0.0-draft.1` | 54 cases (invitation 8, proof 6, approval 14, continuity 8, retire 5, recovery 13; 685 steps), all executed by fake peers, joiners and a recovery host; 12 golden documents and 34 documents the schemas must refuse |
| `settings-scopes/v1` | `1.0.0-draft.1` | 88 cases (access 12, write 7, device 20, confirm 7, secrets 8, people 19, audit 5, discovery 4, peers 6), all 14 operations and all 28 error codes covered, all executed by the reference model; the reference is also compared, for every account and every subject, with an oracle written from the roles tables |
| `admin-api/v1` | `1.0.0-draft.1` | 89 cases (access 11, accounts 18, actions 17, audit 6, backup 5, fleets 6, infra 12, sources 8, status 6), all 19 operations and all 28 error codes covered, all executed by the reference model; the reference is also compared, for every account and every operation, with an oracle that lets only an enabled Instance Admin through, and every federation event it makes is checked against the federation schemas |
| `device-management/v1` | `1.0.0-draft.1` | 74 cases (access 6, enrol 16, assign 11, update 18, reads 8, jobs 8, discovery 4, audit 3), all 13 operations and all 30 error codes covered, all executed by the reference model; the allowlist is also compared, for every account and every device, with an oracle written from the roles tables; 18 fixtures and 11 documents the audit schema must refuse |

Two figures in the other documents differ from the measurement and are corrected here, not silently: the coverage ingestion cases number 41 (migration status says 39), and the job lifecycle and device dispatch fixtures number 14 files, 12 of them replayed and 2 invalid-document sets (migration status says 13, and omits job lifecycle fixture I, which the contract's own README lists).

### Mutation checks

A mutation check breaks one rule of the checker at a time and requires the suite to fail; a survivor means a case or check proves nothing. Measured by running each script:

| Script | Covers | Result |
|---|---|---|
| `mutation-broker-proxy.mjs` | broker and Proxy cases and checks | 116 of 116 mutants killed, no survivors, none inconclusive |
| `mutation-broker-discovery.mjs` | broker discovery cases and checks | 97 of 97 killed |
| `mutation-coverage-ingestion.mjs` | coverage ingestion cases and checks | 124 of 124 killed |
| `mutation-public-map.mjs` | the public map absence checks | 23 of 23 killed |
| `mutation-federation.mjs` | federation cases and checks | 357 of 357 killed, no survivors, none inconclusive |
| `mutation-join-recovery.mjs` | join and recovery cases and checks | 314 of 314 killed, no survivors, none inconclusive |
| `mutation-settings-scopes.mjs` | settings and fleet scopes reference, catalogue and checks | 490 of 490 killed, no survivors, none inconclusive |
| `mutation-admin-api.mjs` | Admin API reference and checks | 535 of 535 killed, no survivors, none inconclusive |
| `mutation-device-management.mjs` | device management reference, allowlist and checks | 477 of 477 killed, no survivors, none inconclusive |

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
| Coverage ingestion and catch-up | Uploaders, Proxy, full peers | `coverage-ingestion/v1` draft.1 | Published draft | 41 cases executed, 25 random orders converge | Yes, 124 mutants, all killed | Not applicable | None | Interface only; no ingester or API in a Backend; credential and consent records travel as the `credential` and `consent` kinds of `federation/v1` |
| Reader endpoint discovery and failover | Reader and every endpoint | `endpoint-discovery/v1` draft.1 | Published draft | 87 cases in 8 files, read from the merged contract; replayed by fakes in `contracts/` CI | The contract carries a mutation script; its count is not re-measured here | Not applicable: no implementation | None | Depends on the Reader API; the stale-authorization marker it needed is defined by `federation/v1`; the catalogue and handoff are target design only |
| Cross-peer sends (attempt identity, which peer transmits, partition, compatibility) | Full peers of one Deployment; cited by the Reader API, endpoint discovery, job lifecycle and device dispatch | `cross-peer-sends/v1` draft.1 | Published draft | 31 cases executed by fake peers, a no-duplicate check after every step | Yes, 133 mutants, all killed | Not applicable: no implementation | None | Interface only; the record is carried by `federation/v1`; two peers that both transmit before they hear of each other send twice and the contract only shows it; a hand-off between peers is not defined |
| Federation (application state: events, conflict rules, catch-up, mutual instance authentication, revocation bound, compatibility, attempt record carriage, retiring a peer) | Full peers of one Deployment | `federation/v1` draft.1 | Published draft | 71 cases in 8 files executed by fake peers, plus 25 random orders of the same events converging on one state | Yes, 357 mutants, all killed | Not applicable: no implementation | None | Interface only; the signature is a stand-in; the fields of each entity beyond those the conflict rules read are the core's and are not defined; joining a peer and cold recovery are the join and recovery contract's; no open question: the owner decided on 3 December 2026 that an isolated peer keeps honouring ingestion credentials and consent, and that a peer retired while unreachable keeps its data |
| Join, continuity, retirement and cold recovery (pairing code and continuity package, what each side proves, approval, the catalogue version that admits a peer, root key hand-over and rotation, changing profile with the same Deployment id, removal from the catalogue, recovery from a recovery key and a backup) | Full peers of one Deployment, a new instance, a Proxy address and the owner | `join-recovery/v1` draft.1 | Published draft | 54 cases in 6 files (685 steps) executed by fake peers, joiners and a recovery host, with three invariants checked after every step | Yes, 314 mutants, all killed | Not applicable: no implementation | None | Interface only; the signature and the sealing are stand-ins; the recovery guard is reachability from the new host and cannot show an old peer is gone; no choice is open: the coder settled as technical security design, as drafted, that only named signers hold the root key (none by default), that credentials restored from a backup are all revoked, and that a pairing code lives 900 seconds; the owner decided on 3 December 2026 that he alone holds the recovery key wrapped by a passphrase with no second copy (loss means no recovery), that one holder is enough for a recovery, and that a returning retired peer's data stays and is exported by hand; the first administrator of a new Deployment, catalogue renewal and the Proxy's pairing credential are not specified; endpoint discovery must read the `recovery` marker the recovered catalogue carries, and rate-limit the join hello |
| Settings and fleet scopes (role-scoped reads and writes, preview and apply, secrets, invitations, owner operations, audit, discovery) | Fleet and Settings workspaces; a Reader for its own user, installation and connected device | `settings-scopes/v1` draft.1 | Published draft | 88 cases in 9 files executed by a reference model, two of its peers exchanging events of the authorization, preview and apply rules, with an exhaustive check of every account against every subject | Yes, 490 mutants, all killed | Not applicable: no implementation | None | Interface only; no Backend serves it; co-owner operations are defined and answer `not_enabled`; the owner answered five questions on 3 December 2026 (an Instance Admin who is not a Fleet Owner reads a fleet's name, owners and sharing state only; a Fleet Owner invites a person with no account directly into their own fleet; the other three as drafted), and the coder placed who grants the Instance Admin role in the Admin API; no owner choice is open; the apply of a fleet's defaults to devices, the sign-in flow, fleet creation and account lifecycle belong to contracts that are not written |
| Admin API (accounts and the Instance Admin role, disabling with retention, fleets seen in three fields and created for an owner, public sources, infrastructure inventory and node actions, audit, backup and retention state, federation, broker and Proxy status) | The Deployment workspace of an Instance Admin | `admin-api/v1` draft.1 | Published draft | 89 cases in 9 files executed by a reference model, with an exhaustive check of every account against every operation and the federation events it makes checked against the federation schemas | Yes, 535 mutants, all killed | Not applicable: no implementation | None | Interface only; no Backend serves it; no route or field can carry a message, a key or a credential, and the validator refuses one that could; the owner's answers of 2 and 3 December 2026 are applied as they stand (an Instance Admin who is not a Fleet Owner reads a fleet's name, owners and sharing state only; retention is at most 365 days and a marker is kept 30 days beyond it; a contact is dropped unless the source opted in; an isolated peer keeps accepting; a retired peer's data is wiped after convergence and kept when it returns holding events nobody else has; the recovery key is held by the owner alone, wrapped, and no route reads or exports it); the owner decided on 3 December 2026 that an Instance Admin names themselves the owner of a new fleet only when theirs is the only enabled account; no choice is open; public sources are not yet a federated kind; node actions end in a state the contract only says is requested |
| Device management (enrolment and first pairing, assignment and unassignment, firmware update by OTA or serial DFU, health, diagnostics and log reads, capability discovery, the per-role allowlist, job states, audit by ids) | Fleet Owner workspace and the Reader of a Device User; every peer | `device-management/v1` draft.1 | Published draft | 74 cases in 8 files executed by a reference model, an oracle over every account and every device, a random walk of operations with invariants checked after every step, and the update runs through to the device confirming the new version | Yes, 477 of 477 killed, no survivors, none inconclusive | Not applicable: no implementation | The owner decided its five choices on 3 December 2026 (only the Fleet Owner starts an update; the owner opens every enrolment; the assigned user reads health only; no downgrade; only the named account completes an enrolment), so none is open; interface only; the proof of an enrolment and the firmware's own fields are stand-ins; needs ops in the device dispatch catalogue, a `device` kind in federation and a source for releases |

Counts: 23 directories under `contracts/`, all published drafts, in 21 rows (raw capture and subscription share one row); none proposed. Three sections below list what is still missing, device management only in part (its contract is published); none of the cross-peer rule, federation, join and recovery, the settings and fleet scopes and the Admin API is a missing contract any more.

Not an interface of its own but part of what is built: the facade `reader-backend/` (serves the Reader API and observations over the session-lookup and reader-core ports), `capture/`, `processing/` and `connector/` are implementations; their results are recorded in [migration status](MIGRATION_STATUS.md).

## Missing contracts

Each entry says what exists in part and where. None of these has a file under `contracts/`.

### Device Management API

- **Published:** [`device-management/v1`](../contracts/device-management/v1/README.md) (draft.1) states the caller-facing half: the per-role allowlist, enrolment and first pairing, assignment and unassignment, a firmware update by OTA or serial DFU with its preview, confirmation, phases, cancel and recovery state, health, diagnostics and log reads, capability and unsupported answers, job states and ownership, and an audit of ids. [`job-lifecycle/v1`](../contracts/job-lifecycle/v1/README.md) and [`device-dispatch/v1`](../contracts/device-dispatch/v1/README.md) remain the Backend-to-device half and are not changed.
- **Still missing:** the ops the device dispatch catalogue does not yet hold (an update offer, `health.get`, `diagnostics.get`, `logs.get`, `identity.assign`, `identity.retire`), a `device` kind in federation so that a peer that did not enrol a device knows it, a source of releases (who publishes and withdraws one), removing a device from a fleet and the retirement of its identity (Admin API), and applying a fleet's defaults to its devices (the field-level allowlist and the preview and apply of a setting are in [`settings-scopes/v1`](../contracts/settings-scopes/v1/README.md)).
- **Level reached:** interface only; a reference model replays the cases. Not built, not run on a device.

### Persistence and runner boundaries (in-process ports)

- **Exists in part:** the facade already reaches the core only through two ports with published contracts (session lookup and reader-core, each also an optional HTTP service). Capture and processing have a store boundary in [`raw-capture/v1`](../contracts/raw-capture/v1/README.md) and [`observation-processing/v1`](../contracts/observation-processing/v1/README.md). Job lifecycle names a worker claiming a job and a transport receiving a delivery.
- **Missing:** a statement, as ports rather than network services, of the persistence interface for the core's domain state (accounts, memberships, assignments, messages, jobs, audit), the runner or worker boundary (claim, lease, heartbeat, restart behaviour), and the transactional guarantees each port must give so that two implementations can be tested with the same port-level cases. Network exposure stays optional.
- **Level reached:** two ports are published; the remainder is implicit in the reference Backend and not written down.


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

## Public documentation hygiene

The public documents carry no tracker numbers. The architecture decision register had two (a cross-reference to a component and one to the GUI work) and now names them in words.
