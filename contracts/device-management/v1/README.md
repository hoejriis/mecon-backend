# Device Management API contract v1 (draft)

What a Fleet Owner or a Device User may ask of a device, as the caller sees it: enrolling a device and pairing a first Companion, assigning a device to a user and unassigning it, pushing a firmware update (over the air or by serial DFU), reading its health, its diagnostics and its log, and finding out what a device can do. Every one of these is a job in the states of the [job lifecycle](../../job-lifecycle/v1/README.md), owned by the peer that accepted it, and each is audited by ids. How the Backend then signs a command and delivers it to a device is the [device dispatch](../../device-dispatch/v1/README.md) contract, and how a held device is reached is the [connector hold](../../connector-hold/v1/README.md); this contract builds on them and changes neither.

**Draft, interface only; target, not built.** No Backend implements any of it. The cases are synthetic and run against a reference model of the authorization, preview, apply and job rules, never a real Backend, device or database. Version `1.0.0-draft.1`. The ids in the cases are made up.

It grants no permission the [roles and permissions](../../../docs/ROLES_AND_PERMISSIONS.md), [access model](../../../docs/ACCESS_MODEL.md) and [fleet owner](../../../docs/FLEET_OWNER_EXPERIENCE.md) documents do not grant, and it takes its permission model (who is a principal toward what, `not_found` against `forbidden`, preview and confirm, job ownership by the accepting peer, the seven-day job lifetime, write-time audit) from the settings and fleet scopes contract. The cases assert each refusal the allowlist implies: an outsider, a Device User acting on a device that is not assigned to them, the owner of another fleet, an Instance Admin who does not own the fleet starting an update, a release that is not published, a stale preview, a missing confirmation, a second peer delivering a job and an expired job.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `openapi.yaml` | The 13 operations, their requests and answers, and the error codes. |
| `profile.json` | The contract as data: the allowlist, the job states and moves, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established and the open choices. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/audit-entry.schema.json` | An audit entry: ids only, never a version, a name or anything a device reported. |
| `fixtures/examples.json` | Two golden audit entries and 11 documents the audit schemas must refuse. |
| `fixtures/apply-result.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/audit-page.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/capabilities.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/device.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/enrolment-bound.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/enrolment-completed.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/enrolment-open.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-forbidden.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-not-found.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-stale-preview.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-unsupported.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/job-logs.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/job-needs-recovery.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/job-update-running.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/preview-assign.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/preview-update.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/read-accepted.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/releases.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/world.json` | The synthetic world every case starts from. |
| `cases/access.json` | 6 cases: sessions, hidden devices, the allowlist, the Device User on a device that is not theirs, co-owners, authority at the apply. |
| `cases/enrol.json` | 16 cases: the enrolment of a Fleet Owner's own Companion and of a Device User's first, the account the enrolment names, the refusals, the proof, expiry, the limit of five, cancelling, a Repeater and the abandon deadline. |
| `cases/assign.json` | 11 cases: assigning and unassigning, the confirmation token, idempotency, a stale and an expired preview, reassigning, an assignment at two peers. |
| `cases/update.json` | 18 cases: who may start an update, the releases offered, the preview, published and compatible releases, the OTA and serial DFU runs to the device confirming the version, a device that does not, recovery, cancelling, one update at a time, an unsupported device and a queue that expires. |
| `cases/reads.json` | 8 cases: health, diagnostics and log reads, the bounds, results and who reads them, idempotency, the open-read bound, expiry and late answers. |
| `cases/jobs.json` | 8 cases: a caller's own jobs, the peer that owns a job, authority checked again before delivery, the abandon deadline, connection and route, an audit that is down and the job lifetime. |
| `cases/discovery.json` | 4 cases: capability discovery and the unsupported state. |
| `cases/audit.json` | 3 cases: what an entry holds, who reads it, refusals that leave no entry. |

74 cases in all, in 8 files. `npm test` in `contracts/` replays every one against `device-management-reference.mjs`. `node scripts/gen-device-management.mjs --check` fails when the generated files differ from what the sources produce, and `node scripts/mutation-device-management.mjs` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## Terms

- **Principal:** what a caller is toward a device. `assigned_user`, `enrolee`, `fleet_owner`, `instance_admin`. A role is never a principal by itself: an Instance Admin holds `instance_admin` and no operation, a Fleet Owner holds `fleet_owner` for the devices of the fleets they own, an account the device is assigned to holds `assigned_user`, and `enrolee` is the account an enrolment names. An account that is several holds each (`dm-no-widen`).
- **Relation:** whether a caller may know that a device exists. A caller with a relation and no permission is told `forbidden`; a caller with none is told `not_found`, the answer for a device that does not exist (`dm-hide`).
- **Device revision:** a counter that changes whenever the state of the device changes. A preview records it (`dm-stale`).
- **Job:** the record of one request that does something, with the states of the job lifecycle contract; the peer that accepted it owns it (`dm-job-states`, `dm-job-owner`).
- **Direct connection:** the BLE or USB connection that a Reader holds to a device. It carries what the device says and what the Backend answers, and is never an authorization.

## Who may ask for what

The table is `operations` of `profile.json`, and it is the whole allowlist: an operation that is not in it does not exist, and a caller who holds none of its principals is refused. "Kind" is `direct` for a read of the Backend's own records, `read` for a read of the device (a job), `change` for a change that needs a preview and a confirmation, and `enrol` for the two steps of an enrolment.

| Operation | Kind | Asked by | The device must advertise |
| --- | --- | --- | --- |
| `enrolment.create` | enrol | fleet owner |  |
| `enrolment.complete` | enrol | enrolee |  |
| `device.read` | direct | assigned user, fleet owner |  |
| `releases.list` | direct | fleet owner |  |
| `audit.read` | direct | fleet owner |  |
| `health.read` | read | assigned user, fleet owner | `health.read` |
| `diagnostics.read` | read | fleet owner | `diagnostics.read` |
| `logs.read` | read | fleet owner | `logs.read` |
| `firmware.update` | change | fleet owner |  |
| `device.assign` | change | fleet owner |  |
| `device.unassign` | change | fleet owner |  |

An Instance Admin who does not own the fleet is in none of the rows (`dm-no-widen`). A Device User reads the device assigned to them and asks for its health, and nothing else (`dm-device-user`); on a device of their fleet that is not theirs they are told `forbidden`. The owner decided on 2026-12-03 that no row is widened: only the Fleet Owner starts an update, a Device User's health is the only read of their device, and nothing widens without a new version (see Decided).

## Enrolment and the first Companion

Enrolling a device puts it in a fleet and, for a Companion, gives it to one account. It takes three steps and a person holding the device:

1. `createEnrolment`: a Fleet Owner of the fleet opens an enrolment, for a Companion of the account that is to have it (their own by default) or for a Repeater (`dm-enrol-open`). The enrolment is a job, `accepted`, and lives 900 seconds unless asked for less, never more (`dm-enrol-state`). It is the opening owner's authority: if that owner no longer owns the fleet at the bind or the confirmation, the enrolment is void and its job `refused` (`dm-enrol-open`).
2. `bindEnrolment`: the account the enrolment names, on a Reader that holds a direct BLE or USB connection to the device, sends the fleet it was shown and what the device itself reported (its identity fingerprint, hardware, role, firmware version, advertised capabilities and whether it already has a Deployment record). The Backend answers with the id it now knows the device by and a reference to the provisioning that the Reader writes to the device over the same connection. The connection authorizes nothing: another account, the owner who opened the enrolment included, is told `not_found`, and so is anyone who only holds the cable (`dm-enrol-bind`). The job is `dispatched`. A device that already has a record, or is known in any fleet, is `already_enrolled`; a fleet other than the enrolment's is `wrong_fleet`; another role is `role_mismatch`; and the enrolment stays open (`dm-enrol-refusals`).
3. `confirmEnrolment`: the Reader asks the device again and reports its answer (`deployment.get`, `provisioned`) with the proof the device gave. Only the right proof for this enrolment and this device enrols it (`dm-enrol-proof`): the device joins the fleet, is assigned (to the owner by default, as the decision register says) and the job is `succeeded`; the assignment is one federated `assignment` put (`dm-enrol-bound-to`, `dm-federate`). A device that says it has no record ends the job `failed`.

A Device User's first Companion is the case in which the enrolment names the Device User, and they bind and confirm it from their own Reader (`dm-enrol-bound-to`). A Device User does not open an enrolment themselves: the owner decided that the Fleet Owner does (`dm-enrol-limit` holds the limit of five devices in every case).

## Assignment and unassignment

`previewOperation` with `device.assign` or `device.unassign`, then `applyPreview` (`dm-assign`). A device has one assignee and is reassigned by unassigning it first. The Backend's assignment is in force when it is applied; the job is the device-side step, whose state the device view shows as `identity_sync` (`dm-assign-immediate`). Every change is previewed, confirmed with the token of its preview and applied once under an `Idempotency-Key` (`dm-preview`, `dm-apply`, `dm-confirm`, `dm-idempotent`, `dm-order`); a preview is for the device as it was (`dm-stale`).

## Firmware update

`listReleases` offers the published releases built for the device; `previewOperation` with `firmware.update` shows the current version, the target version, the method and the route and a token; `applyPreview` makes the job (`dm-release-published`, `dm-release-compat`, `dm-downgrade`, `dm-update-method`).

- **Who:** the Fleet Owner of the device's fleet. Nobody else is a principal of the operation (`dm-allowlist`).
- **Which release:** only a published one, built for the device's hardware and role, newer than the one it runs. A release that is a draft, one withdrawn and one unknown are the same answer.
- **Which method:** `ota` goes through the broker; `serial_dfu` only through a held connection whose agent declared it can run one. A method the device does not advertise is `unsupported`; one with no route is `not_reachable`.
- **States and progress:** the job is `accepted`, `dispatched` when its peer sends it, `running` from the first phase the device reports (`offered`, `fetching`, `ready`, `transferring`, `rebooting`, `installed_pending_hello`), and `succeeded` only when the device's own hello names the target version (`dm-update-phases`, `dm-update-confirm`). The device's version in the Backend changes then and not before.
- **Cancel:** before dispatch at once, and after it until the device begins to write, when the device confirms; never while it writes (`dm-update-cancel`).
- **Needs recovery:** a serial update interrupted after the device was erased ends the job `failed`, reported by the agent, with the phase `needs_recovery`; the device is marked, no update is previewed for it until it says hello again, and nothing is retried (`dm-update-recovery`).
- **One at a time:** one update is open on a device (`dm-update-single`).

## Health, diagnostics and logs

`startRead` makes a job at once (`dm-read-ops`); its result is read with the job by whoever made it, while they hold the right to the device (`dm-read-result`). A device that does not advertise the capability is `unsupported` and no job is made. Three reads at a time per device (`dm-read-bound`).

## Jobs

`getJob`, `listJobs` and `cancelJob` are the caller's own: any other job is `not_found`; the one exception is an enrolment's job, which the account the enrolment names reads as well (`dm-job-scope`).

| From | To |
| --- | --- |
| `accepted` | `dispatched`, `cancelled`, `expired`, `refused` |
| `dispatched` | `running`, `succeeded`, `failed`, `refused`, `cancelled`, `unknown` |
| `running` | `succeeded`, `failed`, `cancelled`, `unknown` |

A terminal state never changes, and a late answer is ignored and counted (`dm-late-result`). The reasons that fit each:

| State | Reasons |
| --- | --- |
| `succeeded` | `device_final` |
| `failed` | `device_final`, `agent_reported` |
| `refused` | `authority`, `nothing_ran` |
| `cancelled` | `caller_before_dispatch`, `device_confirmed` |
| `expired` | `expiry` |
| `unknown` | `abandon_deadline`, `device_reported_unknown` |

The peer that accepted a request owns the job, and only it delivers it, while it holds the connection to the device and the device is online (`dm-job-owner`). A job that stays `accepted` for its lifetime (at most 604800 seconds; 900 at most for an enrolment and 600 for a read by default) becomes `expired` (`dm-job-expiry`); one that was sent and that nothing settled for 3600 seconds, counted from the last thing the device reported, ends `unknown`, and an update that ends so keeps the device busy until it says hello or its agent reports (`dm-job-abandon`, `dm-update-single`). The caller's authority is checked again before delivery (`dm-authority-recheck`).

## Capability discovery and the unsupported state

`getCapabilities` lists the devices the caller holds a principal toward, the operations of the allowlist their principals allow, whether each is `available` or `unsupported` for that device, and the features of this version (`dm-capabilities`). A device that does not advertise what an operation needs, or that the operation does not apply to, is `unsupported`, answered 501 and never given a job (`dm-unsupported`).

## Audit

Every enrolment step, assignment, update, read request, cancellation, expiry, refusal on authority and recovery flag writes one entry with the change, and a change that cannot be audited is not made (`dm-audit-write`, `dm-audit-fail-closed`). An entry has ids and nothing else (`dm-audit-ids-only`, `schemas/audit-entry.schema.json`). A Fleet Owner of the fleet reads it (`dm-audit-read`).

## Federation

The assignment of a device, and nothing else of it, is federated: one `assignment` put, keyed by the device (`dm-federate`). A peer that receives one changes the device's state as a local change does (`dm-peer-receive`). A job is not federated: it is known to the peer that accepted it and to no other.

## Errors

`bad_request` 400, `unauthenticated` 401, `forbidden` 403, `not_found` 404, `preview_not_found` 404, `already_enrolled` 409, `wrong_fleet` 409, `enrolment_state` 409, `device_assigned` 409, `not_assigned` 409, `assignment_limit` 409, `device_busy` 409, `needs_recovery` 409, `not_reachable` 409, `not_cancellable` 409, `stale_preview` 409, `preview_expired` 409, `preview_consumed` 409, `confirmation_invalid` 409, `idempotency_conflict` 409, `invalid_value` 422, `user_not_in_fleet` 422, `role_mismatch` 422, `proof_invalid` 422, `release_not_published` 422, `release_incompatible` 422, `confirmation_required` 428, `unsupported` 501, `not_enabled` 501, `unavailable` 503. The body is the Reader API's: `{code, message, request_id, retryable}`; only `unavailable` is retryable.

## What stays unchanged

- **reader api:** The Reader API is the Device User's contract and is not changed. The session, the CSRF token and the error body are its own and are reused here.
- **job lifecycle:** A job here has the states, the moves, the outcome reasons, the idempotency, the creator-scoped reads, the cancel rules and the abandon deadline of that contract; this contract adds one outcome reason (`agent_reported`) and states which operations are jobs.
- **device dispatch:** Typed commands, their dispositions and the correlation of a device answer are as that contract states them. This contract adds no op to its catalogue; it names the ops it needs.
- **cross peer sends:** The rule that one peer delivers an attempt and no other does is applied to a job, not changed.
- **connector hold:** A held device is reached and a serial update is run as that contract states them; this contract only reads what the agent reports (`dfu_state`, `needs-uf2-recovery`).
- **permissions:** No role gains a permission. The roles and permissions, access model and fleet owner documents are the source, and a case asserts each refusal the allowlist implies.

## Needs from other contracts

- **device-dispatch/v1:** The catalogue holds the ops `config.apply`, `contact.put`, `message.send` and the internal job ops. A caller-facing update, health, diagnostics and log read, and the assignment of a device's identity need ops of their own: an update offer (whose `awaiting-confirm` and `progress` states and whose cancellable states are those of section "What can be cancelled", where `progress` is not cancellable), `health.get`, `diagnostics.get`, `logs.get` with a line bound, and `identity.assign` and `identity.retire`. This contract names them and does not add them; until they are in the catalogue a job of these kinds cannot be created by a real Backend. The firmware's own update contract defines the offer and its answer.
- **job-lifecycle/v1:** An outcome reason for an end that an agent reports (this contract uses `agent_reported`), and a statement of how a job whose caller left the device's fleet is read (this contract withholds its result and says so).
- **federation/v1:** The `assignment` entity carries an assignment and nothing else. A device record (its fleet, role, fingerprint and hardware) is not an entity, so a peer that did not enrol a device does not know it; this contract asks for a `device` kind and, until it exists, a received assignment for an unknown device changes nothing.
- **endpoint discovery and the Reader API:** A job is owned by the peer that accepted it, and no other peer knows it. How a caller who asked one peer reaches the owning peer for a later read of the job is not specified; a caller that is sent to another peer is told `not_found`.
- **connector-hold/v1:** The enrolment-gate probe and a held device's `serial_dfu` declaration are the facts this contract reads (`deployment_state`, `route`). Which Backend component keeps the declaration, and how a device's hello after an update reaches the job, is the hold's and the Backend's.
- **Release source (not yet written):** Who publishes a release, withdraws one and says which hardware and roles it is built for, and where its artifact is kept. This contract reads a release as a record with a state (`published`, `draft`, `withdrawn`), its version, its hardware and roles and its methods.
- **Admin API (not yet written):** Fleet creation, account lifecycle and the removal of a device from the Deployment (retiring its identity) are not specified here.

## Rules

- `dm-session`: A request without a session, or with the session of a disabled account, is answered 401 `unauthenticated` before anything is looked at, and nothing is read, made or changed.
- `dm-hide`: A caller with no relation to a device, a fleet, an enrolment or a job is told `not_found`, the answer for one that does not exist. A caller with a relation and no permission is told `forbidden`. The relation to a device is: its assigned user, the owners and the members of its fleet, and an Instance Admin; to a fleet: its owners, its members and an Instance Admin; to an enrolment: the account it names; to a job: the caller who made it. The answer to a direct URL is the same as the answer to a button.
- `dm-allowlist`: Each operation names the principals that may ask for it, and a caller who holds none of them is refused. The principals are `assigned_user`, `enrolee`, `fleet_owner` and `instance_admin`. Reading the device and asking for its health are the assigned user's and the owner's; diagnostics, logs, the releases, a firmware update, an assignment, an unassignment, the opening of an enrolment and the audit are the Fleet Owner's; completing an enrolment is its enrolee's; no operation is the Instance Admin's. A caller who is a Fleet Owner of the fleet and the assigned user of the device holds both principals. No operation grants more than the roles and permissions document does, and a check on the table fails when a row names a principal beyond what that document allows.
- `dm-no-widen`: An Instance Admin who does not own a fleet operates none of its devices: not a read, not an update, not an assignment, not an enrolment, not its audit; owning another fleet changes nothing about this one. A Fleet Owner of another fleet is a stranger to it. Owning a fleet, being an Instance Admin and being a Device User compose and none implies another.
- `dm-co-equal`: Every owner of a fleet holds the same principals toward its devices and its enrolments as the first owner does. A job is still its creator's alone (`dm-job-scope`).
- `dm-revoke-now`: Authorization is evaluated at every request and again at the apply of a preview, from the state the Backend holds then. An owner who was demoted is refused, one who was removed is told `not_found`, an account that was disabled has no session; an assignee who was unassigned has no access to the device from that moment.
- `dm-device-user`: A Device User acts only on the device assigned to them: they read it and ask for its health, and nothing more. On an unassigned device of their fleet, or on another person's, they are refused with `forbidden`, because they are members of the fleet; and a device in another fleet is `not_found`. Holding a device, or the direct connection to it, is not an assignment.
- `dm-enrol-open`: A Fleet Owner of the fleet opens an enrolment of one device into it, by name of the role (`companion` or `repeater`) and, for a Companion, of the account of the fleet it is for (the owner's own by default). The account must be an enabled owner or member of the fleet and must hold fewer than five devices; a Repeater is assigned to nobody and an assignee named for it is refused. The enrolment is a job, `accepted` while it waits. It is the opening owner's authority: when that owner no longer owns the fleet (or is disabled) at the bind or at the confirmation, the enrolment is void, its job is `refused` with the reason `authority`, nothing is bound and the answer is `forbidden`.
- `dm-enrol-bind`: Only the account an enrolment names binds or confirms it; every other account, its creator included, is told `not_found`, and so is a person who merely holds the device and a connection to it. The direct BLE or USB connection of the Reader carries what the device says and what the Backend gives back, and authorizes nothing: it is the enrolment that does. The bind body names the fleet the person was shown and what the device itself reported. The job is then `dispatched`.
- `dm-enrol-refusals`: A bind is refused, and the enrolment stays open, when the device already has a Deployment record or is known to the Backend (`already_enrolled`, whichever fleet it is in and without saying which), when the fleet the person was shown is not the enrolment's (`wrong_fleet`), when the device is not of the role the enrolment is for (`role_mismatch`), and when its record is unusable (`invalid_value`).
- `dm-enrol-proof`: A device is enrolled only when its own answer proves the provisioning: after the Reader wrote it, the device's `deployment.get` must say `provisioned` with the identity and the proof the Backend expects. A wrong proof, another identity or none is `proof_invalid` and changes nothing. A device that answers that it has no record ends the job `failed` with no device and no assignment.
- `dm-enrol-bound-to`: A confirmed enrolment makes one device of the fleet and, for a Companion, assigns it to the enrolment's account (the owner by default, as the decision register says); a Repeater is assigned to nobody. The assignment is one federated `assignment` put (`dm-federate`) and the job ends `succeeded`.
- `dm-enrol-limit`: No account is assigned more than five devices. It is checked when an enrolment is opened for the account, when it is bound and again when it is confirmed (after the proof), and an assignment is refused for the same reason (`assignment_limit`) at its preview and again at its apply, together with whether the account is still in the fleet: another device assigned meanwhile does not change this device's revision, so the revision cannot show it.
- `dm-enrol-state`: An enrolment is `open`, `bound`, `completed`, `failed`, `cancelled` or `expired`; it is used once. It lives 900 seconds unless the request asks for less, and never more: it is the authority for a physical act. The provisioning a bind hands out lives 900 seconds too, and that is the confirmation window. Its creator cancels it before it is bound and not after. A bound enrolment that is not confirmed within 900 seconds of the bind ends `unknown` and cannot be confirmed afterwards. A bind or a confirmation in any other state is `enrolment_state`.
- `dm-assign`: Assigning a device is the Fleet Owner's, by a preview and an apply. The device must be a Companion with no assignee; an assignee who is not an enabled owner or member of the fleet is `user_not_in_fleet`; a device that has an assignee is `device_assigned` and is reassigned by unassigning it first, because a reassignment needs a fresh identity and the retirement of the old one; unassigning a device that has none is `not_assigned`. The preview of an unassignment names the account whose authorization it revokes.
- `dm-assign-immediate`: An assignment or an unassignment is in force in the Backend as soon as it is applied: the assignee reads the device, or no longer does, from then. Its job is the device-side step (the identity the device holds), is delivered like any other job and is never what the Backend's authorization waits for. The device view says whether that step is `pending`, `done` or `failed`. It is not checked against the creator's right again before delivery, because it must not be stopped by the loss of the right that made it.
- `dm-preview`: A preview of an assignment, an unassignment or an update writes nothing: no job, no audit entry, no event, no change of the device. It shows what changes, names the device revision and an expiry (300 seconds, a draft value) and carries a confirmation token bound to the preview and its maker.
- `dm-apply`: An apply names its preview, applies exactly what the preview showed and does so once, answering 202 with the job. It is refused when the preview is not the caller's or does not exist (404 `preview_not_found`, the same answer), has been used (`preview_consumed`), has expired (`preview_expired`) or the device changed since (`stale_preview`).
- `dm-stale`: The state of a device (its revision) changes with every assignment and unassignment, every update that opens or ends, every version the device confirms, every recovery flagged or cleared, and every assignment received from another peer. A preview records the revision it was made against.
- `dm-confirm`: Every assignment, unassignment and update needs the token of its preview: none is 428 `confirmation_required`, another is 409 `confirmation_invalid`. A token is used once, with its preview. Reads and an enrolment need none.
- `dm-idempotent`: An apply and a read need an `Idempotency-Key` (400 `bad_request` without). The same key with the same preview or the same read returns the first answer and does nothing again; the same key with another preview or another read is 409 `idempotency_conflict`; a new key on a used preview is `preview_consumed`. A key is one caller's own.
- `dm-order`: An apply checks, in this order: the session, the key, that the preview is the caller's, the caller's right and the device's capability as they are now, a replay of the same key, that the preview is unused, unexpired and not stale, the release, the method and the route as they are now (a withdrawn release, a method the device or the release no longer has, a hold that no longer declares serial DFU), for an assignment that the account is still in the fleet and holds fewer than five devices, the confirmation, and the audit. A caller who has lost the right, or a device that no longer advertises what is needed, is told that, never that the preview is stale.
- `dm-release-published`: Only a published release can be the target of an update. A release that is a draft, one that was withdrawn and one that does not exist are all answered `release_not_published`, so that nothing is told of an unpublished one. The releases offered are the published ones built for the device's hardware and role, and a release withdrawn after its preview is refused at the apply.
- `dm-release-compat`: A release built for other hardware or another role, or that has none of the methods the device and the release both support, is `release_incompatible`. The release the device already runs is `invalid_value`: there is nothing to install.
- `dm-downgrade`: An older release than the one the device runs is `not_enabled` with a reason, and the capabilities list the feature `downgrade` as `not_enabled`. A version that enables it changes nothing else of this contract.
- `dm-update-method`: An update is by `ota` or by `serial_dfu`. Which one is the device's to advertise (`update.ota`, `update.serial_dfu`), the release's to carry, and the route's to allow: `ota` goes through the broker; `serial_dfu` only through a held connection whose agent declared it can run one, and without that the preview is `not_reachable`. The caller may name the method; a method the device does not advertise is `unsupported`. The preview shows the current version, the target version, the method and the route.
- `dm-update-phases`: An update job reports its phase as the device or its agent does, in order and never back: `queued`, `offered`, `fetching`, `ready`, `transferring` with a percentage, `rebooting`, `installed_pending_hello`. An OTA has no `fetching` or `ready`. The job is `running` from the first phase. A phase out of order, or a percentage that does not rise, is ignored and counted.
- `dm-update-confirm`: An update is `succeeded` only when the device itself says, in its hello after the reboot, that it runs the target version, and then and only then does the device's version change. A hello with the old version ends the job `failed` with the phase `reverted`; any other version ends it `failed` and the device keeps the version it reported.
- `dm-update-recovery`: A serial update that was interrupted after the device was erased ends the job `failed`, reported by the agent (`agent_reported`), with the phase `needs_recovery` and a recovery that is required (a UF2 copy). The device is marked as needing recovery, no update is previewed for it (`needs_recovery`) until the device says hello again, and the capabilities say so. Nothing is retried.
- `dm-update-cancel`: A caller cancels a job they made. Before it is dispatched it is `cancelled` at once. After it, only an update whose device has not begun to write (`queued`, `offered`, `fetching`, `ready`) can be cancelled: the request is recorded (202) and the job moves only when the device confirms, and a cancel the device never asked for is ignored. A read, an update that is writing, a job that has ended and a second cancel are `not_cancellable`. An enrolment is cancelled before it is bound and not after.
- `dm-update-single`: Only one update is open on a device, and while it is open the device is `device_busy` for another update and for an assignment or an unassignment. An update that ended `unknown` keeps the device busy: the Backend does not know what the device did, so it is freed only when the device says hello or its agent reports that the transfer was cut (which then marks it as needing recovery).
- `dm-read-ops`: A health, diagnostics or log read is a job, made at once, with an `Idempotency-Key`; its result is read with the job. A log read names 1 to 200 lines (50 by default) and no other read names any. A read job lives 600 seconds if it is never delivered.
- `dm-read-bound`: No more than three reads are open on one device at once, whoever asks, so that the device is not flooded: the next is `device_busy` until one ends.
- `dm-read-result`: A job's result is its creator's while they still hold the right to the device. After that the job is still theirs to read, with its result withheld and the job saying so, as the job lifecycle limits what a creator reads of a device they have left.
- `dm-capabilities`: The capabilities list the devices the caller holds a principal toward, the operations of the allowlist those principals allow with whether each is `available` or `unsupported`, whether the device needs a recovery, and the features of this version with their state. For one device they say the same of it. A client shows no control for an operation that is not listed or is unsupported.
- `dm-unsupported`: An operation the device does not advertise, or that does not apply to its role, is `unsupported` with a reason in the capabilities and 501 `unsupported` when previewed, applied or asked for. No job is made and no command is sent blindly. A stock-firmware device advertises nothing and is still enrolled, assigned and audited.
- `dm-job-states`: Every operation that does something is a job, in the nine states and the moves of the job lifecycle contract (`accepted`, `dispatched`, `running`, `succeeded`, `failed`, `refused`, `cancelled`, `expired`, `unknown`); a terminal state never changes. Each terminal state has the reasons that fit it, and this contract adds one, `agent_reported`, for an end that an agent and not the device reports.
- `dm-job-owner`: The peer that accepted a request owns its job, and the answer says so (`peer_id`). Only that peer delivers it, only while it holds the connection to the device and the device is online; it is never forwarded to another peer, and no other peer makes or delivers a copy or knows it. A job whose owner holds no connection stays queued.
- `dm-job-expiry`: A job that has stayed `accepted` for its lifetime becomes `expired` on its owner, with a `job_expired` audit entry, and is never delivered afterwards. The lifetime is at most seven days (604800 seconds, the job lifetime of the settings and fleet scopes contract): 7 days for an update and an assignment, 600 seconds for a read unless the request asks for less, and 900 seconds at most for an enrolment. A request for more is refused. A job that was sent is not expired. Nothing revives the old job: a new request makes a new one.
- `dm-job-abandon`: A job that was sent and that nothing settled for 3600 seconds ends `unknown`, never `failed`: `failed` is only ever the device's own word or an agent's report. The 3600 seconds run from the last thing the device reported about the job (an open, a phase), and from the dispatch when it reported nothing, so an update that is still progressing is not abandoned. A bound enrolment has the 900 seconds of its provisioning from the bind instead.
- `dm-job-scope`: A caller reads, lists and cancels only the jobs they made. Any other job, a malformed id and a missing one are all `not_found`. The one exception is an enrolment's job, which the account the enrolment names reads and lists as well, because it is the one that binds and confirms it; only the owner who opened it cancels it.
- `dm-authority-recheck`: The caller's right on the device, the device's fleet and the caller's session are checked again immediately before the delivery of a job other than an assignment step. If the check fails the job is `refused` with the reason `authority`, nothing is sent, an update is closed and the audit says `job_refused`.
- `dm-late-result`: A device's answer for a job that has ended is ignored and counted, and so is one of the wrong kind, one for a job nobody delivered, one that is out of order and one of a kind the contract does not know. A late answer never moves a job backwards.
- `dm-audit-write`: Every enrolment step, assignment, unassignment, update start and end, read request, cancellation, expiry, refusal on authority and recovery flag is one audit entry written with the change; if it cannot be written the change is not made. A refused attempt is not an entry; it belongs to the security log, which this contract does not define.
- `dm-audit-fail-closed`: An audit that is down refuses every request that would write, with 503 `unavailable`, retryable and with nothing changed, and refuses no read; when it is back the same request is accepted.
- `dm-audit-ids-only`: An audit entry carries its own id, the time, the actor, the action and the ids involved (fleet, device, job, preview, enrolment, release, target account) and the request id; never a version, a name, a log line, a result or any content a device reported. The schema refuses every other property, and the validator plants what a device reported and fails when it shows up in an entry, an event or a preview.
- `dm-audit-read`: A Fleet Owner of the fleet reads the audit of a device or of the fleet; nobody else does. A device or fleet the caller has no relation to is `not_found`, one with a relation and no right is `forbidden`. Exactly one of the two is named (`bad_request` otherwise). Entries are read after a cursor, in order.
- `dm-federate`: An enrolment that completes, an assignment and an unassignment are each one `assignment` put of the federation contract, keyed by the device and carrying the device, its fleet and the account (null when unassigned); the later stamp wins. Every event the reference makes is checked against the federation schema of that entity.
- `dm-peer-receive`: An assignment received from another peer changes the state of its device on the receiving peer exactly as a local change does: the revision rises, so a preview made there before it is stale, and the assignee reads the device there from then. A put received again changes nothing, and one for a device the peer does not know changes nothing.

## Decisions

- `dc-placement` (contract author, following the inventory split). This is the caller-facing half of device work. How a command is signed, delivered and answered is the job lifecycle and device dispatch contracts, which are not changed; this contract builds on them and names, as a need, the commands those catalogues do not yet hold. Rules: `dm-job-states`, `dm-job-owner`.
- `dc-roles-from-docs` (decided by the coder, from the roles and permissions, access model and fleet owner documents). Each row of the allowlist is taken from those documents and none widens them: ownership and assignment are the Fleet Owner's, the assigned user uses the device, an Instance Admin who does not own the fleet is no principal. Where they are silent the contract chose the narrower reading and asked the owner, whose answers are in the decided list. Rules: `dm-allowlist`, `dm-no-widen`, `dm-device-user`.
- `dc-hide` (decided by the coder, following the settings and fleet scopes contract). A caller with no relation to a device cannot tell it from a missing one, and a refusal never says more than the caller may already know. A job is the creator's alone, as the job lifecycle says. Rules: `dm-hide`, `dm-job-scope`.
- `dc-enrolment-is-the-authority` (decision register (direct BLE pairing is not proof of authorization) and decided by the coder). The device is bound to a user and a fleet by an enrolment the Fleet Owner opened, not by a connection: a direct connection only carries what the device says and what the Backend answers. The device must then prove it took the provisioning, so that a Reader cannot enrol a device that did not. Rules: `dm-enrol-bind`, `dm-enrol-proof`, `dm-enrol-bound-to`.
- `dc-enrolment-by-owner` (decided by the coder, the most conservative reading of the fleet owner document ("enrollment" is the owner's)). A Device User gets their first Companion through an enrolment the Fleet Owner opens for them and not on their own. The owner confirmed on 2026-12-03 that a Device User does not start it themselves. Rules: `dm-enrol-open`, `dm-enrol-bind`.
- `dc-already-enrolled-says-nothing` (decided by the coder). A device that is known, in any fleet, is `already_enrolled` and the answer never says in which, so that a bind cannot be used to learn another fleet's inventory. Rules: `dm-enrol-refusals`.
- `dc-default-owner` (decision register (ADR on device assignment)). On enrolment a device is assigned to the Fleet Owner who opened the enrolment unless the enrolment names another account; at most five devices per account and one assignee per device are enforced where they could be broken. Rules: `dm-enrol-bound-to`, `dm-enrol-limit`, `dm-assign`.
- `dc-unassign-first` (decided by the coder, following the decision register on reassignment). A device that has an assignee is not assigned again: it is unassigned, then assigned, so that the retirement of the old identity and the revocation of the former assignee are each an operation with its own preview, confirmation and audit entry. Rules: `dm-assign`, `dm-assign-immediate`.
- `dc-backend-first` (decided by the coder, following "revokes immediately where reachable"). An assignment is in force in the Backend at once and the device-side identity step is a job that may be late, expire or fail; the device view says which. The alternative, waiting for the device, would let an unreachable device keep an unassigned user's access. Rules: `dm-assign-immediate`.
- `dc-confirm-every-change` (decided by the coder, the most conservative reading of "destructive actions: explicit confirmation"). Every assignment, unassignment and update takes a preview and a confirmation token, including the ones that could be undone, because an update of a device in the field cannot always be. Rules: `dm-confirm`, `dm-preview`.
- `dc-published-says-nothing` (decided by the coder). A draft, a withdrawn release and a release that does not exist are one answer, `release_not_published`, so that the unpublished are not disclosed. Rules: `dm-release-published`.
- `dc-one-update` (decided by the coder). One update is open on a device at a time, and an assignment waits for it: a device that is being rewritten is not given another user, and the preview of a second change would be stale the moment the first applied. Rules: `dm-update-single`, `dm-stale`.
- `dc-confirmed-by-hello` (decided by the coder, following the job lifecycle ("failed is only ever the device's word") and the serial DFU rules of the hold contract). An update is succeeded only by the device's own hello naming the target version, and the Backend's record of the version changes then and not before. A transfer that finished is not an update that worked. Rules: `dm-update-confirm`.
- `dc-recovery-blocks` (decided by the coder, following the decision register on serial DFU recovery). A device that needs a UF2 copy is given no new update until it says hello again: the contract names the state, blocks the operation and never retries a transfer, because retrying is what stranded it. Rules: `dm-update-recovery`.
- `dc-agent-reported` (decided by the coder). An end that the holding agent reports and the device cannot (an interrupted serial transfer) is `failed` with the reason `agent_reported`. The job lifecycle has no reason for it, and a later version of that contract is asked to adopt this one. Rules: `dm-job-states`, `dm-update-recovery`.
- `dc-cancel-before-write` (decided by the coder, following the device dispatch note that a cancel of an update is useful only before progress). An update is cancellable until the device begins to write, since cancelling after the erase is what strands a device; after that a cancel is refused and the job runs to its end. Rules: `dm-update-cancel`.
- `dc-job-expiry-cap` (decided by the coder, following the settings and fleet scopes contract). No job lives past seven days in the queue; an enrolment, which is an authority for a physical act, lives 900 seconds by default, and a read 600 seconds. A request can shorten and never lengthen past the cap. Rules: `dm-job-expiry`.
- `dc-job-bound-to-peer` (decided by the coder, following the cross-peer sends contract). A job is bound to the peer that accepted it, as an attempt is, so that a device is never sent the same command by two peers. How a caller finds the owning peer is the endpoint discovery contract's. Rules: `dm-job-owner`.
- `dc-reads-bounded` (decided by the coder). Three reads at a time per device, and a log read of at most 200 lines, so that one caller cannot fill a device's queue or ask it for an unbounded log. Rules: `dm-read-bound`, `dm-read-ops`.
- `dc-ids-only-audit` (decided by the coder, following "audit with ids only"). The audit says who did what to which device and job and never what the device said or which version it holds; the version of a release is the release's own record. Rules: `dm-audit-ids-only`.
- `dc-fail-closed-audit` (decided by the coder, following the settings and fleet scopes contract). A change that cannot be audited is not made; reads are not stopped. Rules: `dm-audit-write`, `dm-audit-fail-closed`.
- `dc-assignment-federated` (decided by the coder, following the federation contract). The assignment, and nothing else of the device, is federated: it is the one device fact the federation contract already carries. The device record itself, its firmware version and its jobs stay with the peer that holds its connection. Rules: `dm-federate`, `dm-peer-receive`.

## Residual risks

- An assignment is in force in the Backend at once, but the device keeps the old identity and its delegated receive keys until the device-side job is delivered. A device that is offline keeps them for as long as it is, and a job that expires after 7 days leaves `identity_sync` at `pending`. The Backend's authorization is revoked at once; the device is not, and offline revocation has the physical limits the access model states.
- The proof of an enrolment is a stand-in: the reference compares a hash, and a real Backend must verify what the device signed. A Reader that can make the device say `provisioned` with a forged proof defeats the check, which is only as good as that signature.
- A direct connection that is not the device it claims to be: the Backend learns the device only from what the Reader reports of it, until the confirmation, and the confirmation is the Reader's report of what the device said. The device's own signature on the proof is what ties the two together.
- A preview is checked against the state of the device in the Backend, not against the device itself: a device that is offline, or that refuses the update, leaves the job queued, failed or unknown, and the contract shows that and does not hide it.
- An update that the device reports as installed is confirmed only by its next hello. A device that installs and never says hello leaves the job `running` until the abandon deadline of 3600 seconds, then `unknown`, and the device's version in the Backend stays the old one while the device may run the new.
- The confirmed version is what the device says. A device that lies about its version is believed.
- The revision of a device changes with every assignment and update, so two owners working on one device make each other's previews stale. That is a cost, accepted for the sake of an apply that never acts on a state the owner did not see.
- Two peers that are not in contact can both assign one device to different accounts; federation keeps the later stamp and loses the other, and the owner who was told 202 is not told. The job of the loser was made on its peer and delivers an identity the device must then replace.
- A job is known only to the peer that accepted it. If that peer is lost, its queued jobs are lost with it, and the Backend's state (the assignment) survives and the device-side step does not happen; the device view still says `pending`.
- The confirmation token proves that the preview was shown to its maker and that the apply is the preview's, not that a person read it.
- An audit that is down stops every change, including a cancellation. It is the price of "no change without an entry".
- The Fleet Owner can ask a device for its log. What a device puts in a log is the device's own; the contract bounds its size and withholds it from the audit, and does not know whether it holds personal data.

## Not established

- Anything about a real Backend, a real database, a real device, a real radio or a real clock: the reference has none of them. A device answer is a step of a case.
- The firmware side: the update offer and its answer, the device's hello fields, `deployment.get` and the provisioning a device accepts are the firmware's contracts. The fields this contract reads from them (`deployment_state`, the fingerprint, the hardware, the role, the advertised capabilities) are the Reader's names for what it read, and have not been checked against a device. Nothing here has run on hardware.
- The provisioning material itself, how it is made, and how the proof is verified: the contract says only that it is a reference the Reader exchanges, and a proof the Backend checks.
- The numeric values: the preview, enrolment and read lifetimes, the open-read bound, the log bounds, and the abandon deadline are draft values, not decisions.
- The private enrolment design of the first Backend is not in this repository. This contract is written from the public decision register, access model, connector and hold contracts only; a difference between it and that design would show when an implementation replays the cases.
- How a release is published and withdrawn, who may do so, and where its artifact is (Release source); and how a device record is carried to a peer that did not enrol it.
- Removing a device from a fleet, moving it to another fleet, a factory reset and the retirement of its identity other than by an unassignment (Admin API and a later version).
- Applying a fleet's defaults to its devices and a device's settings: the settings and fleet scopes contract.
- Rate limits other than the bounds stated, and the retention of the audit itself.
- Two peers in the cases are two instances of one reference exchanging events by a step; no real transport, ordering or loss is modelled, and the stamp is a Lamport counter and an instance id, not the federation contract's signed stamp.
- The cases replay one reference; no second implementation has run them.

## Open choices for the owner

None.

## Decided

The owner's answers, quoted, and what each does here.

| Question | Answer | By | Effect |
| --- | --- | --- | --- |
| May a Device User start a firmware update on their own assigned device, or only the Fleet Owner? | "Only the Fleet Owner" | the owner | Decided by the owner, 2026-12-03. Starting an update is the Fleet Owner's alone; the assigned Device User is not a principal of the operation, and the validator's ceiling refuses a table that adds them (`dm-allowlist`). |
| May a Device User enrol their own first Companion without a Fleet Owner opening the enrolment? | "No, the owner opens the enrolment" | the owner | Decided by the owner, 2026-12-03. A Fleet Owner opens every enrolment, for the account it is for; a Device User only binds and confirms the one that names them (`dm-enrol-open`, `dm-enrol-bind`). |
| May an assigned Device User read the diagnostics and the log of their own device? | "Health only" | the owner | Decided by the owner, 2026-12-03. The assigned user reads the device and asks for its health; diagnostics and the log are the Fleet Owner's (`dm-allowlist`, `dm-device-user`). |
| May a Fleet Owner install an older published release than the one a device runs? | "No downgrade" | the owner | Decided by the owner, 2026-12-03. An older release is `not_enabled` and the feature `downgrade` is listed as such (`dm-downgrade`). |
| May the Fleet Owner who opened an enrolment for another account bind and confirm it themselves, when it is the owner who holds the device? | "No, only the named account completes an enrolment" | the owner | Decided by the owner, 2026-12-03. Only the account the enrolment names binds or confirms it, its creator included; the owner who holds the device opens the enrolment for themselves and assigns the device afterwards (`dm-enrol-bind`). |

## How an implementation replays the cases

`device-management-reference.mjs` is the reference model: the allowlist, the authorization rules, the preview and apply rules, the enrolment, the jobs with their owner, expiry and abandon deadline, the update phases and their confirmation, the audit and the capability discovery, over a synthetic world of users, fleets, devices and releases with a counter of seconds. `validate-device-management.mjs` replays every case against it. A case step names an actor and an operation and expects a status, an error code and a subset of the body; the steps `deliver`, `event`, `hello`, `sweep` and `sync` stand for the Backend's delivery, a device's answer, a device saying hello, the passing of the job lifetime and the exchange of events between two peers, and an implementation supplies them from its own test harness. An implementation replays the same case files through an adapter that sends each request as that account and compares the answer. After every step the validator checks what must always hold: a job only moves along the moves above and is delivered once, by its owner; one update is open on a device; a succeeded update left the device on its version; nobody has more than five devices; and nothing a device reported is in the audit, an event or a preview.
