# Contract inventory and gaps

Every interface between components of this system, the contract that fixes it (or the lack of one), and what has actually been checked. It complements [migration status](MIGRATION_STATUS.md), which tracks the four migration stages of each block, and [components](COMPONENTS.md), which names the interfaces.

Re-measured on 2026-12-04 from `main` at commit `450e418d` plus this change, by running the validators in `contracts/` (`npm ci && npm test`) and every `scripts/mutation-*.mjs` script (each in its own copy of the directory, in parallel), not by copying figures from the other documents. These tables are copied by hand and will drift after the next contract change: re-measure before relying on them. The facade figures from `pytest` in `reader-backend/` (602 passed, 38 skipped, 59 expected failures) were measured on 3 December 2026 and were not re-run for this change. Where a figure cannot be measured here it says so, and states the source of the figure the repository records.

## Three levels of "done", never mixed

| Level | Meaning | What counts as evidence |
|---|---|---|
| **Contract finalized** | The contract text, schemas and conformance cases are published here, validate, and the cases are checked by a mutation check where one exists. Every contract below is still a **draft**: none is finalized in the sense of a frozen `1.0.0`. | `npm test` in `contracts/` |
| **Reference replayed** | An implementation other than the contract's own fake or reference model replays the same cases and passes, with expected failures named. | A passing CI job of an implementation, or a replay of the reference Backend recorded here with its pinned commit, date, vendored version and counts |
| **Hardware or production verified** | The behaviour has been observed on a real device, a real broker or a running deployment. | A recorded measurement, with its date and bounds |

A row below claims the second or third level only where this repository records evidence for it. "Not recorded" means the repository states nothing, which is different from "no".

## How the cases are checked in `contracts/`

Two different things are called a replay, and they are not equal:

- **Static case validation** (the Reader API, observations, session lookup, reader-core and public map): `contracts/` checks that each case file is well formed against its OpenAPI document (real operation, real parameters, a request body that fits or is marked invalid, a declared status and body shape, every operation covered). It does not execute the case against anything. Executing the cases is done by an implementation, for example the facade in `reader-backend/` and the reference Backend's own CI.
- **Executed replay in `contracts/`** (broker, broker discovery, Proxy, coverage ingestion, job lifecycle, device dispatch): a reference model or fake world in this directory executes every case or fixture step and compares the output exactly. That proves the cases and the written rules agree with each other; it does not prove any real implementation conforms.

## Measured results

`npm test` in `contracts/` exits 0: the lint step reports 4 warnings and no errors (unused components: three in the Reader API document, among them `PushPayload`, which describes a push rather than an answer, and one in reader-core), the validators report `1054 fixtures checked, 0 failures`, and the 552 unit tests pass (measured 2026-12-06 for Reader API draft.15, with the static case validator's tests).

| Contract | Version | Cases or fixtures measured |
|---|---|---|
| `reader-api/v1` | `1.0.0-draft.15` | 257 cases: 57 statically validated (devices 4, events 6, leases 9, messaging 14, send 7, session 17), 94 chat send extension cases (identities 14, budget 7, scope 11, paths 22, history 9, compat 5, relay 26) and 66 contact and channel write cases (contacts 33, channels 33) and 40 Web Push cases (push 40) that are also executed against reference models; all 35 operations covered |
| `session-lookup/v1` | `1.0.0-draft.4` | 20 cases, both operations covered; statically validated |
| `reader-core/v1` | `1.0.0-draft.5` | 49 cases (events 7, leases 5, reads 10, send 8, session 12, transport 7), all 17 operations covered; the 29 schemas shared with the Reader API are identical |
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
| `device-management/v1` | `1.0.0-draft.6` | 142 cases (access 6, enrol 21, assign 28, update 18, reads 8, jobs 8, discovery 4, audit 3, fleets 17, config 29), all 16 operations and all 32 error codes covered, all executed by the reference model; the allowlist is also compared, for every account and every device, with an oracle written from the roles tables, and the list of fleets and a fleet's inventory for every account and every fleet; no inventory, list of fleets, configuration answer, preview, job or audit entry may carry a key, secret, location or message text planted in the world, and no configuration answer a Companion's position; the configuration is also read for every account and every device and walked at random with its invariants checked after every step; 23 fixtures and 18 documents the audit schema must refuse; the system unassignment of a disabled account's devices is replayed in 11 of the assign cases, and the identity job of an assignment made at the peer that holds the device, with an overtaken identity job refused at delivery and a new job made after the accepting peer's own expired undelivered, in 6 more; the enrolment's device binding and signed read-back, and the signed result that acknowledges a setting, are verified with real Ed25519 over synthetic keys |

The job lifecycle and device dispatch fixtures number 14 files, 12 of them replayed (job lifecycle A to I, device dispatch I, J and L) and 2 invalid-document sets (K in each). The coverage ingestion cases number 41. Migration status carries the same figures.

### Mutation checks

A mutation check breaks one rule of the checker at a time and requires the suite to fail; a survivor means a case or check proves nothing. Measured by running each of the 15 scripts on 2026-12-04 (the contact and channel writes script, and the chat send script it touches, again on 2026-12-05, and the static case validator's script first on 2026-12-05), each in its own copy of `contracts/`; every one exits 0 with no survivors and none inconclusive:

| Script | Covers | Result |
|---|---|---|
| `mutation-broker-proxy.mjs` | broker and Proxy cases and checks | 116 of 116 mutants killed, no survivors, none inconclusive |
| `mutation-broker-discovery.mjs` | broker discovery cases and checks | 97 of 97 killed |
| `mutation-coverage-ingestion.mjs` | coverage ingestion cases and checks | 124 of 124 killed |
| `mutation-public-map.mjs` | the public map absence checks | 23 of 23 killed |
| `mutation-endpoint-discovery.mjs` | endpoint discovery cases and checks | 311 of 311 killed, no survivors, none inconclusive |
| `mutation-cross-peer-sends.mjs` | cross-peer sends cases and checks | 133 of 133 killed, no survivors, none inconclusive |
| `mutation-federation.mjs` | federation cases and checks | 357 of 357 killed, no survivors, none inconclusive |
| `mutation-join-recovery.mjs` | join and recovery cases and checks | 314 of 314 killed, no survivors, none inconclusive |
| `mutation-reader-chat-send.mjs` | Reader API chat send extension cases, reference model, validator, published documents | 290 of 290 killed, no survivors, none inconclusive |
| `mutation-reader-writes.mjs` | Reader API contact and channel write cases, reference model, validator, published documents (the Reader API and reader-core copies) and world | 294 of 294 killed, no survivors, none inconclusive |
| `mutation-reader-push.mjs` | Reader API Web Push cases, reference model, validator, the replayer's and the static validator's `observe` step, published document and world | 99 of 99 killed, no survivors, none inconclusive |
| `mutation-reader-cases.mjs` | the static case validator (`validate-reader-cases.mjs`), the only check here of the base Reader API cases and of the observation, session lookup, reader-core and public map cases: every rule it enforces, each broken once against invalid-case unit tests | 80 of 80 killed, no survivors, none inconclusive |
| `mutation-settings-scopes.mjs` | settings and fleet scopes reference, catalogue and checks | 490 of 490 killed, no survivors, none inconclusive |
| `mutation-admin-api.mjs` | Admin API reference and checks | 535 of 535 killed, no survivors, none inconclusive |
| `mutation-device-management.mjs` | device management reference, allowlist and checks | 795 mutants; the full set runs in CI (contracts workflow), counts recorded when it passes |

The base Reader API cases, and the session lookup, reader-core and observation cases, have no reference model: their check is the static case validator, whose rules `mutation-reader-cases.mjs` covers. That proves each validator rule is tested; it does not execute those cases. No mutation check exists in `contracts/` for the capture, processing, connector, hold, job lifecycle or device dispatch cases. The facade in `reader-backend/` runs its own mutants on its rules (a different object: it checks the implementation, not the cases).

### Strict expected failures of the reference Backend

An expected failure is strict: the reference Backend's replay fails once the case starts passing unannounced. Case ids are those of the reference's replay. The reasons are worded here from the replay results, not re-derived.

**Observations** (1 of 22 items):

- `observations-11`: a member with nothing to see gets 200 and nothing from `/observers` and `/snapshot`, but `/events` answers 403 forbidden at connect.

**Reader API** (78 of 151 items, at draft.12; draft.13 and draft.14 have not been replayed against it): 26 relay cases, 49 chat send extension cases that are not built (send options, local send reports, budget, scopes, identity fields), and three older cases:

- `messaging-12`: private channel names are not yet unique per fleet as the contract states.
- `session-15`, `session-16`: during a session-lookup outage the reference Backend answers an error (500) instead of the contract's 503 `unavailable`.

The 26 relay and 49 extension cases are recorded by group; their case ids are not enumerated here. The 66 contact and channel write cases of draft.13 are not built in any implementation: the public facade lists 58 of them as strict expected failures and 8 as not applicable. The 40 Web Push cases of draft.14 are not built either: the facade lists 38 as strict expected failures and 1 as not applicable, and passes 1 (the 401s).

**Job lifecycle** (25 of 104 items), fixture, then job and action:

| Case | What the reference does differently |
|---|---|
| `D-no-answer-unknown job_1` | An unanswered request ends failed (no answer), never unknown; a late device event still moves the abandoned job to applied; the job is read again after the abandon |
| `D job_1#a0` | A late event for the abandoned request is applied instead of ignored and counted |
| `D job_2` | An unknown-job answer to the read ends the job failed, not unknown |
| `D job_3` | An unknown-job answer leaves the request open, so the device takes no other request until its abandon deadline |
| `E-nothing-ran job_3` | A replay answer to a re-signed request fails the job instead of reading it with `job.get` |
| `E job_3#a2` | No `job.get` is sent after the second replay |
| `E job_4` | An invalid answer ends failed instead of refused |
| `E job_6` | Busy naming an open job ends failed instead of refused |
| `E job_7` | Duplicate is taken as done, not read with `job.get` |
| `E job_7#a1` | No `job.get` after a duplicate |
| `E job_8` | No expiry bound; a replay after its time to live ends failed instead of refused |
| `E job_9` | A device-reported unknown is not recorded; the job stays running |
| `E job_10` | Unknown-op ends failed instead of refused |
| `E job_11` | Unsupported-version ends failed instead of refused |
| `F-cancel job_5` | A cancel while another request is open is refused outright, not kept and sent later |
| `F job_5#a1` | That cancel was never sent |
| `G-authority job_2` | No re-check before re-delivery after the device left the fleet; ends failed instead of unknown |
| `G job_4#a1` | An event from a device that left the fleet is dropped, not applied without its data |
| `H-forged-and-late job_1#a4` | A result state the op cannot have (acked for `contact.put`) is applied instead of ignored |
| `I-message-status-read job_1` | A `message.send` resend answered replay is recorded as failed instead of read with `message.get` |
| `I job_1#a1`, `I job_2#a0` | No `message.get` is sent |
| `I job_2`, `I job_4` | A quiet message is never read with `message.get` and never ends unknown at the abandon deadline |
| `I job_5#a1` | Acked on a channel message is applied instead of ignored |

The table has 23 rows because two of them name two cases each; counted per case id there are 25.

**Device dispatch** (5 of 38 items):

| Case | What the reference does differently |
|---|---|
| `I-dispositions rq_1` | A transmission is kept as the time of the first, not counted; a second transmitted adds no count |
| `I rq_2` | Acked on a channel message is applied instead of ignored |
| `I rq_4` | A returning broker session resends every pending request, so one cannot stay unaccepted while others are |
| `L-origins run_1` | An origin's outcome is read for 300 s after the ACK stop, not for the send's life, so a cancelled Repeater's later transmitted is not counted |
| `L run_2` | A Companion origin given up on after 120 s stays failed; its later transmitted is not counted |

### Interop with a real reader-core

Not done, and it cannot be done from this repository. No reader-core implementation exists in this repository: `reader-backend/` holds the facade and its `HttpReaderCore` adapter, which are proved against a Python stub that serves the contract and against fakes, and `contracts/` holds only a reference model of the contract's cases. The only implementation of the core is the reference Backend's, which is not in this repository and is not available to CI here. The facade is therefore checked against the contract's reference model only; no core has served these cases to the adapters, and nothing was faked to pretend otherwise. Running the facade's adapters against the reference Backend's reader-core is open.

### Mutation check for the base Reader API cases

Done. The 57 base Reader API cases (devices, events, leases, messaging, send, session) are validated statically by `validate-reader-cases.mjs` against the OpenAPI document, with no reference model. `reader-cases-check.test.mjs` now feeds that validator a broken case, world or document for each rule it enforces, and shows that each rule's exceptions pass. `mutation-reader-cases.mjs` breaks each rule once (80 mutants, all killed) and runs in the `contracts.yml` matrix. This proves the validator's rules are tested, not that the cases themselves hold against a Backend: that evidence is still the reference Backend's replay above and the facade's own mutants on its rules.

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
| Reader API | Reader and a full Backend | `reader-api/v1` draft.15 | Published draft | 257 cases; the 94 chat send extension cases are executed by a reference model, with a no-duplicate-transmission and one-message check after every step, and the 66 contact and channel write cases by another, with a check after every step that no key appears in an answer or the log, that slot 0 stays the public channel, that no Companion holds more than it has room for and that every write lands on the Companion of its identity | Yes for both extensions: 290 mutants (`mutation-reader-chat-send.mjs`) and 294 mutants (`mutation-reader-writes.mjs`), all killed; the other 57 cases are checked statically, and the static validator by 80 mutants (`mutation-reader-cases.mjs`), all killed | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `052cf1e7` (draft.12): 72 passed, 1 skipped (`leases-04`, not applicable), 78 expected failures, 0 failed (pytest items, which include harness self-tests). Public facade, with fake adapters, at draft.12: 602 passed, 38 skipped, 59 expected failures; at draft.13 (measured 2026-12-05 in a clean Python 3.12 environment): 609 passed, 46 skipped, 117 expected failures. The reference Backend has not replayed draft.13 | Reference Backend at draft.12, 78 strict: 26 relay cases and 49 chat send extension cases not built (send options, local send reports, budget, scopes, identity fields), and 3 older cases (`messaging-12`, `session-15`, `session-16`); 1 not applicable (`leases-04`, no offline leases). Public facade at draft.12: 59 of the 94 extension cases are strict expected failures (it serves no extension), 29 not applicable (they need an action or switch it does not map, 25 of them the relay cases), 6 pass; at draft.13 58 of the 66 write cases are strict expected failures and 8 not applicable (the facade answers 404 on the eight new routes) | No settings or fleet routes; chat extensions and contact and channel writes are interface only (no Backend serves them; location sharing is deferred behind the consent rules); the Reader writes contacts and channels on the Backend path (tested against mocked Backends only); direct Bluetooth or USB writes are not reported to the Backend; reader-core has no operation for them yet; no public core; no interop run against a real core (see Interop below) |
| Session lookup | Facade and core | `session-lookup/v1` draft.4 | Published draft, internal | 20 cases, statically validated | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `313f9489`: 23 passed, 0 skipped, 0 expected failures, 0 failed (pytest items, which include harness self-tests) | None | Cache timing, stream close on revocation and feed-down closing are not replayable and need implementation tests; no interop run against a real core (see Interop below) |
| Reader core | Facade and core | `reader-core/v1` draft.5 | Published draft, internal | 49 cases, statically validated | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, replayed at draft.3 (vendored at `0de929e1`); the published version is draft.5, not yet replayed: 50 passed, 1 skipped (a lease signing absence case cannot be expressed because the reference core always offers leases), 0 expected failures, 0 failed (pytest items, which include harness self-tests); merged and run in its CI | 6 of 49 not applicable on the fake core (a Python port): 3 service token, 3 body that breaks the schema | Interop run of the facade's adapter against a reference core not done; no public core |
| Authorized observations | Reader and Backend | `observations/v1` draft.4 | Published draft | 14 cases, statically validated | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04 (vendored version `1.0.0-draft.4`): 20 passed, 1 skipped, 1 expected failure, 0 failed (pytest items, which include harness self-tests) | One strict expected failure in the reference, `observations-11` (see the list below). Public facade passes 14 of 14 | None recorded beyond the missing public core |
| Anonymous public map | Website and Backend | `public-map/v1` draft.1 | Published draft | 22 cases, statically validated | Yes, 23 mutants, all killed | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `11ae10d0`: 29 passed, 0 skipped, 0 expected failures, 0 failed (pytest items, which include harness self-tests) | None | No public implementation started |
| Observation capture | Broker, ingester and store | `raw-capture/v1` draft.3, `observation-subscription/v1` draft.2 | Published draft | 10 fixtures (6 raw-capture + 4 subscription), schema-validated | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `20b3f3bb` (pytest items, which include harness self-tests): subscription draft.2: 9 passed, 0 skipped, 0 expected failures, 0 failed; raw capture draft.3: 7 passed, 1 skipped (not applicable: the reference archive keeps no received, committed, rejected or stubbed counters), 0 expected failures, 0 failed | None | A shadow trial of the public service has run bounded and subscribe-only; migration status records replay parity on a set of real captures and no live-network test. Neither is a cutover |
| Observation processing | Capture store and processor | `observation-processing/v1` draft.1 | Published draft | 5 fixtures, schema-validated | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `20b3f3bb`: 5 passed, 0 skipped, 1 expected failure, 0 failed (pytest items, which include harness self-tests) | 1 strict, `A-one-batch` full replay: a payload over 184 bytes is taken as a reception, where the firmware refuses it | Public implementation replays 5 of 5 in its own job; no production use |
| Connector wire | USB Connector and broker | `connector/v1` draft.2 | Published draft | 54 cases, mapping validated | No | Not applicable: there is no private Connector | None | Firmware status stated in the contract; the Connector has run against a test bench only |
| Connector hold | Connector and Backend or agent | `connector-hold/v1` draft.5 | Published draft | 9 fixtures, 112 steps, 32 invalid frames rejected | No | Not applicable | None | The needs-UF2-recovery path has run against fakes only, not on hardware |
| Job lifecycle | Backend callers, workers, devices | `job-lifecycle/v1` draft.1 | Published draft | 9 fixtures replayed, 275 steps; 21 invalid cases | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `fd339c88`: 72 passed, 7 skipped, 25 expected failures, 0 failed (pytest items, which include harness self-tests) | 25 strict, listed case by case below | Timing under load and real signing are not replayable; no public implementation |
| Device dispatch | Backend and device | `device-dispatch/v1` draft.1 | Published draft | 3 fixtures replayed (50 steps, cases and runs), 23 invalid cases | No | Replayed against the reference Backend at commit `dc4af536` on 2026-12-04, vendored at `fd339c88`: 28 passed, 5 skipped, 5 expected failures, 0 failed (pytest items, which include harness self-tests) | 5 strict, listed case by case below | The command catalogue is a synthetic subset of 8 operations (contact put and remove, message send, packet transmit, config apply, job cancel and get, message get); no public implementation |
| Broker profiles | Backend, device, Connector, broker | `broker/v1` draft.1 | Published draft | 37 cases executed by fakes | Yes, in the shared 116 | Not applicable: no private implementation | None | Eight open items, among them the Backend role ACL to confirm against a running Backend, limit values, the opt-in public profile, and behaviours to verify on a running broker; nothing verified on a real broker |
| Proxy | Backend, Proxy, public clients | `proxy/v1` draft.2 | Published draft | 41 cases executed by fakes | Yes, in the shared 116 | Not applicable | None | Nine open items, among them the tunnel wire protocol (not chosen), numeric limits, takeover policy, instance spreading, pairing credential delivery; provider feasibility not measured |
| Broker discovery and failover | Device, Connector, Backend, brokers | `broker-discovery/v1` draft.1 | Published draft | 43 cases executed by fakes | Yes, 97 mutants, all killed | Not applicable | None | Eleven open items, among them numeric parameters, the LAN broker name form, anchor-rotation visibility, a signed leave-profile; the firmware side is stated and none of the missing firmware items is built |
| Coverage ingestion and catch-up | Uploaders, Proxy, full peers | `coverage-ingestion/v1` draft.1 | Published draft | 41 cases executed, 25 random orders converge | Yes, 124 mutants, all killed | Not applicable | None | Interface only; no ingester or API in a Backend; credential and consent records travel as the `credential` and `consent` kinds of `federation/v1` |
| Reader endpoint discovery and failover | Reader and every endpoint | `endpoint-discovery/v1` draft.1 | Published draft | 87 cases in 8 files, read from the merged contract; replayed by fakes in `contracts/` CI | Yes, 311 mutants, all killed | Not applicable: no implementation | None | Depends on the Reader API; the stale-authorization marker it needed is defined by `federation/v1`; the catalogue and handoff are target design only |
| Cross-peer sends (attempt identity, which peer transmits, partition, compatibility) | Full peers of one Deployment; cited by the Reader API, endpoint discovery, job lifecycle and device dispatch | `cross-peer-sends/v1` draft.1 | Published draft | 31 cases executed by fake peers, a no-duplicate check after every step | Yes, 133 mutants, all killed | Not applicable: no implementation | None | Interface only; the record is carried by `federation/v1`; two peers that both transmit before they hear of each other send twice and the contract only shows it; a hand-off between peers is not defined |
| Federation (application state: events, conflict rules, catch-up, mutual instance authentication, revocation bound, compatibility, attempt record carriage, retiring a peer) | Full peers of one Deployment | `federation/v1` draft.1 | Published draft | 71 cases in 8 files executed by fake peers, plus 25 random orders of the same events converging on one state | Yes, 357 mutants, all killed | Not applicable: no implementation | None | Interface only; the signature is a stand-in; the fields of each entity beyond those the conflict rules read are the core's and are not defined; joining a peer and cold recovery are the join and recovery contract's; no open question: the owner decided on 3 December 2026 that an isolated peer keeps honouring ingestion credentials and consent, and that a peer retired while unreachable keeps its data |
| Join, continuity, retirement and cold recovery (pairing code and continuity package, what each side proves, approval, the catalogue version that admits a peer, root key hand-over and rotation, changing profile with the same Deployment id, removal from the catalogue, recovery from a recovery key and a backup) | Full peers of one Deployment, a new instance, a Proxy address and the owner | `join-recovery/v1` draft.1 | Published draft | 54 cases in 6 files (685 steps) executed by fake peers, joiners and a recovery host, with three invariants checked after every step | Yes, 314 mutants, all killed | Not applicable: no implementation | None | Interface only; the signature and the sealing are stand-ins; the recovery guard is reachability from the new host and cannot show an old peer is gone; no choice is open: the coder settled as technical security design, as drafted, that only named signers hold the root key (none by default), that credentials restored from a backup are all revoked, and that a pairing code lives 900 seconds; the owner decided on 3 December 2026 that he alone holds the recovery key wrapped by a passphrase with no second copy (loss means no recovery), that one holder is enough for a recovery, and that a returning retired peer's data stays and is exported by hand; the first administrator of a new Deployment, catalogue renewal and the Proxy's pairing credential are not specified; endpoint discovery must read the `recovery` marker the recovered catalogue carries, and rate-limit the join hello |
| Settings and fleet scopes (role-scoped reads and writes, preview and apply, secrets, invitations, owner operations, audit, discovery) | Fleet and Settings workspaces; a Reader for its own user, installation and connected device | `settings-scopes/v1` draft.1 | Published draft | 88 cases in 9 files executed by a reference model, two of its peers exchanging events of the authorization, preview and apply rules, with an exhaustive check of every account against every subject | Yes, 490 mutants, all killed | Not applicable: no implementation | None | Interface only; no Backend serves it; co-owner operations are defined and answer `not_enabled`; the owner answered five questions on 3 December 2026 (an Instance Admin who is not a Fleet Owner reads a fleet's name, owners and sharing state only; a Fleet Owner invites a person with no account directly into their own fleet; the other three as drafted), and the coder placed who grants the Instance Admin role in the Admin API; no owner choice is open; the apply of a fleet's defaults to devices, the sign-in flow, fleet creation and account lifecycle belong to contracts that are not written |
| Admin API (accounts and the Instance Admin role, disabling with retention, fleets seen in three fields and created for an owner, public sources, infrastructure inventory and node actions, audit, backup and retention state, federation, broker and Proxy status) | The Deployment workspace of an Instance Admin | `admin-api/v1` draft.1 | Published draft | 89 cases in 9 files executed by a reference model, with an exhaustive check of every account against every operation and the federation events it makes checked against the federation schemas | Yes, 535 mutants, all killed | Not applicable: no implementation | None | Interface only; no Backend serves it; no route or field can carry a message, a key or a credential, and the validator refuses one that could; the owner's answers of 2 and 3 December 2026 are applied as they stand (an Instance Admin who is not a Fleet Owner reads a fleet's name, owners and sharing state only; retention is at most 365 days and a marker is kept 30 days beyond it; a contact is dropped unless the source opted in; an isolated peer keeps accepting; a retired peer's data is wiped after convergence and kept when it returns holding events nobody else has; the recovery key is held by the owner alone, wrapped, and no route reads or exports it); the owner decided on 3 December 2026 that an Instance Admin names themselves the owner of a new fleet only when theirs is the only enabled account; no choice is open; public sources are not yet a federated kind; node actions end in a state the contract only says is requested |
| Device management (enrolment and first pairing, assignment and unassignment, firmware update by OTA or serial DFU, health, diagnostics and log reads, capability discovery, the caller's owned fleets and a fleet's device inventory, a device's configuration and its changes, a reboot, the per-role allowlist, job states, audit by ids) | Fleet Owner workspace and the Reader of a Device User; every peer | `device-management/v1` draft.6 | Published draft | 142 cases in 10 files executed by a reference model, an oracle over every account and every device, two random walks of operations with invariants checked after every step, and the update runs through to the device confirming the new version | Yes, 795 mutants; the full set runs in CI (contracts workflow), counts recorded when it passes | Not applicable: no implementation | The owner decided its five choices on 3 December 2026 (only the Fleet Owner starts an update; the owner opens every enrolment; the assigned user reads health only; no downgrade; only the named account completes an enrolment); on 6 December it answered four more (a Companion's position is a Repeater's key only; co-owners revoke, report lost and remove; the Console sends any line as the firmware's signed cli.run; a live log tail is the Fleet Owner's only), and none is open; interface only; the configuration's key types and ranges are read from the public firmware's source and have not run against a device; the enrolment's signed binding, signed read-back and `deployment` object follow the firmware's public authority contract but have not run against a device; needs ops in the device dispatch catalogue, a `device` kind in federation and a source for releases |

Counts: 23 directories under `contracts/`, all published drafts, in 22 rows (raw capture and subscription share one row); none proposed. Two sections below list what is still missing, device management only in part (its contract is published); the chat extensions are now part of the Reader API draft.12 and the contact and channel writes of draft.13; none of the cross-peer rule, federation, join and recovery, the settings and fleet scopes and the Admin API is a missing contract any more.

Not an interface of its own but part of what is built: the facade `reader-backend/` (serves the Reader API and observations over the session-lookup and reader-core ports), `capture/`, `processing/` and `connector/` are implementations; their results are recorded in [migration status](MIGRATION_STATUS.md).

## Missing contracts

Each entry says what exists in part and where. None of these has a file under `contracts/`.

### Device Management API

- **Published:** [`device-management/v1`](../contracts/device-management/v1/README.md) (draft.6) states the caller-facing half: the per-role allowlist, the fleets a caller owns and the paged inventory of one fleet with what each device last reported, enrolment and first pairing, assignment and unassignment (and the system's own unassignment of a disabled account's devices, which no caller can ask for), a firmware update by OTA or serial DFU with its preview, confirmation, phases, cancel and recovery state, health, diagnostics and log reads, a device's configuration (desired, acknowledged and observed values over a key catalogue read from the public firmware) with its changes by preview and apply and per-key outcomes, a reboot confirmed by the device's return, capability and unsupported answers, job states and ownership, and an audit of ids. [`job-lifecycle/v1`](../contracts/job-lifecycle/v1/README.md) and [`device-dispatch/v1`](../contracts/device-dispatch/v1/README.md) remain the Backend-to-device half and are not changed.
- **Still missing:** the ops the device dispatch catalogue does not yet hold (an update offer, `health.get`, `diagnostics.get`, `logs.get`, `identity.assign`, `identity.retire`), a `device` kind in federation so that a peer that did not enrol a device knows it, a source of releases (who publishes and withdraws one), removing a device from a fleet and the retirement of its identity (Admin API), the shape of a device's signed answer to a configuration request and the confirm step of the keys the firmware reverts unless confirmed (device dispatch), the region tree read, and applying a fleet's defaults to its devices (the field-level allowlist and the preview and apply of a setting are in [`settings-scopes/v1`](../contracts/settings-scopes/v1/README.md)).
- **Level reached:** interface only; a reference model replays the cases. Not built, not run on a device.

### Persistence and runner boundaries (in-process ports)

- **Exists in part:** the facade already reaches the core only through two ports with published contracts (session lookup and reader-core, each also an optional HTTP service). Capture and processing have a store boundary in [`raw-capture/v1`](../contracts/raw-capture/v1/README.md) and [`observation-processing/v1`](../contracts/observation-processing/v1/README.md). Job lifecycle names a worker claiming a job and a transport receiving a delivery.
- **Missing:** a statement, as ports rather than network services, of the persistence interface for the core's domain state (accounts, memberships, assignments, messages, jobs, audit), the runner or worker boundary (claim, lease, heartbeat, restart behaviour), and the transactional guarantees each port must give so that two implementations can be tested with the same port-level cases. Network exposure stays optional.
- **Level reached:** two ports are published; the remainder is implicit in the reference Backend and not written down.


## Public documentation hygiene

The public documents carry no tracker numbers. The architecture decision register had two (a cross-reference to a component and one to the GUI work) and now names them in words.
