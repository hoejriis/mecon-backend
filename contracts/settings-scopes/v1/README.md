# Settings and fleet scopes contract v1 (draft)

The one shared rule for who may read and who may write the settings of each scope: a user, an installation, a device connected directly to the Reader, a fleet, the Deployment and an infrastructure node. It also states how a change is previewed and applied, how a destructive change is confirmed, how a secret is written and never read, how invitations and owner operations are scoped, what is audited and how a client discovers what it may do. It is the fleet-and-admin contract beside the [Reader API](../../reader-api/v1/openapi.yaml), which remains the Device User's contract.

**Draft, implemented in part, not deployed.** The public core serves `previewChanges` and `applyChanges` on the scope `deployment`, for the retention keys only (see its [route table](../../../core/README.md#routes)); the rest is a target, not built. The cases are synthetic and run against a reference model of the authorization, preview and apply rules, never a real Backend, device or database. Version `1.0.0-draft.2`. The ids in the cases are made up.

It grants no permission the [roles and permissions](../../../docs/ROLES_AND_PERMISSIONS.md) and [access model](../../../docs/ACCESS_MODEL.md) documents do not grant. The catalogue below is their reading, key by key, and the cases assert each refusal it implies: an outsider, a Device User writing a fleet's settings, the owner of another fleet, an Instance Admin who does not own the fleet, a field outside the allowlist, a secret read back, an apply of a stale preview, a destructive change without its confirmation and a field the device does not support.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `openapi.yaml` | The 14 operations, their requests and answers, and the error codes. |
| `profile.json` | The contract as data: the catalogue, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established and the open choices. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/audit-entry.schema.json` | An audit entry: key names and ids, never a value. |
| `schemas/setting-entity.schema.json` | A setting as the federation of application state carries it. |
| `fixtures/examples.json` | A golden audit entry, three setting entities and 17 documents the two schemas must refuse. |
| `fixtures/apply-result.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/audit-page.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/capabilities.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-forbidden.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-not-found.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-stale-preview.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/invitation.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/owner-preview.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/owner-result.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/preview-confirm.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/preview.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/secret-provisioned.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/secret-set.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/secret-unset.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/write-result.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/world.json` | The synthetic world every case starts from. |
| `cases/access.json` | 12 cases: who reads which scope, who is refused and how. |
| `cases/write.json` | 7 cases: direct writes, versions, resets, validation, the allowlist. |
| `cases/device.json` | 20 cases: the personal and managed fields of a device, preview and apply, a stale preview, expiry, idempotency, the unsupported state. |
| `cases/confirm.json` | 8 cases: destructive changes, retention, sharing, backup, the confirmation token. |
| `cases/secrets.json` | 8 cases: provisioning, status, the refused read-back, devices, infrastructure. |
| `cases/people.json` | 19 cases: scoped invitations, co-owners, the last owner, transfers, self grants. |
| `cases/audit.json` | 5 cases: what is audited, who reads it, an audit that is down. |
| `cases/discovery.json` | 4 cases: capability discovery. |
| `cases/peers.json` | 6 cases: two peers, a put received from the other, concurrent writes and the conflict entry, the peer that owns a device job. |

89 cases in all, in 9 files. `npm test` in `contracts/` replays every one against `settings-scopes-reference.mjs`. `node scripts/gen-settings-scopes.mjs --check` fails when the generated files differ from what the sources produce, and `node scripts/mutation-settings-scopes.mjs` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## Terms

- **Scope and subject:** a scope is one of `user`, `application`, `device`, `fleet`, `deployment`, `infrastructure`. A subject is the thing the scope's settings belong to: a user, an installation, a device, a fleet, the Deployment or an infrastructure node, named by an ASCII id.
- **Principal:** what a caller is toward a subject. `self`, `assigned_user`, `assigned_user_connected`, `fleet_owner`, `instance_admin`. A role is never a principal by itself: an Instance Admin holds `instance_admin` and no fleet principal, a Fleet Owner holds `fleet_owner` for the fleets they own, and an account that is both holds both (`ss-composable`). `assigned_user_connected` is the assigned user who also holds the device's direct connection.
- **Relation:** whether a caller may know that a subject exists. A caller with a relation and no permission is told `forbidden`; a caller with none is told `not_found`, the answer for a subject that does not exist (`ss-hide`).
- **Catalogue:** the allowlist of keys of each scope, with their type, who reads, who writes and when a change is confirmed. A key that is not in it is `field_not_allowed` (`ss-allowlist`).
- **Subject revision:** a counter that changes whenever the state of the subject changes. A preview records it (`ss-stale`).

## Who may read and write what

The tables are the catalogue of `profile.json`. "Confirmed when" names the change that needs the token of its preview: `always`, `decrease` (the value falls) and `to_false`.

| Scope | Read | Written | Not allowed |
| --- | --- | --- | --- |
| user | the user | the user | an Instance Admin, a Fleet Owner, anyone else |
| application | the user whose installation it is | the same user | everyone else, an Instance Admin included |
| device | its assigned user, the owners of its fleet | personal keys: the assigned user who holds the direct connection, the owners; managed keys: the owners | a member who is not assigned, whoever merely holds the connection, an Instance Admin who does not own the fleet |
| fleet | its owners (every co-owner equally) | its owners | members, an Instance Admin who does not own it, the owner of another fleet |
| deployment | an Instance Admin | an Instance Admin | everyone else |
| infrastructure | an Instance Admin: all keys; an owner of a fleet the node serves: its summary | an Instance Admin | owners (writes), everyone else |

### user

| Key | Type | Class | Read by | Written by | Confirmed when | Held on |
| --- | --- | --- | --- | --- | --- | --- |
| `profile.display_name` | string | personal | self | self |  | Backend |
| `notifications.enabled` | bool | personal | self | self |  | Backend |
| `identity.primary` | string | personal | self | self |  | Backend |

### application

| Key | Type | Class | Read by | Written by | Confirmed when | Held on |
| --- | --- | --- | --- | --- | --- | --- |
| `ui.theme` | enum | personal | self | self |  | Backend |
| `ui.language` | string | personal | self | self |  | Backend |
| `cache.offline_enabled` | bool | personal | self | self |  | Backend |
| `lease.expires_at` | int | status | self | nobody |  | Backend |

### device

| Key | Type | Class | Read by | Written by | Confirmed when | Held on |
| --- | --- | --- | --- | --- | --- | --- |
| `display.brightness` | int | personal | assigned user, fleet owner | assigned user connected, fleet owner |  | device job |
| `sound.enabled` | bool | personal | assigned user, fleet owner | assigned user connected, fleet owner |  | device job |
| `bluetooth.discoverable` | bool | personal | assigned user, fleet owner | assigned user connected, fleet owner |  | device job |
| `device.name` | string | managed | assigned user, fleet owner | fleet owner |  | device job |
| `radio.preset` | enum | managed | assigned user, fleet owner | fleet owner |  | device job |
| `radio.region` | enum | managed | assigned user, fleet owner | fleet owner |  | device job |
| `telemetry.mode` | enum | managed | assigned user, fleet owner | fleet owner |  | device job |
| `broker.primary` | string | managed | assigned user, fleet owner | fleet owner |  | device job |
| `wifi.psk` | secret | managed | fleet owner | fleet owner |  | device job |
| `firmware.version` | string | status | assigned user, fleet owner | nobody |  | Backend |
| `identity.fingerprint` | string | status | assigned user, fleet owner | nobody |  | Backend |

### fleet

| Key | Type | Class | Read by | Written by | Confirmed when | Held on |
| --- | --- | --- | --- | --- | --- | --- |
| `fleet.name` | string | config | fleet owner, instance admin | fleet owner |  | Backend |
| `fleet.owners` | string | status | fleet owner, instance admin | nobody |  | Backend |
| `defaults.radio.preset` | enum | config | fleet owner | fleet owner |  | Backend |
| `defaults.radio.region` | enum | config | fleet owner | fleet owner |  | Backend |
| `defaults.telemetry.mode` | enum | config | fleet owner | fleet owner |  | Backend |
| `alerts.default_level` | enum | config | fleet owner | fleet owner |  | Backend |
| `sharing.observations` | bool | config | fleet owner, instance admin | fleet owner | always | Backend |
| `sharing.anonymous` | bool | config | fleet owner | fleet owner |  | Backend |
| `defaults.wifi.psk` | secret | config | fleet owner | fleet owner |  | Backend |
| `channel.fleet_secret` | secret | config | fleet owner | fleet owner |  | Backend |

### deployment

| Key | Type | Class | Read by | Written by | Confirmed when | Held on |
| --- | --- | --- | --- | --- | --- | --- |
| `deployment.name` | string | config | instance admin | instance admin |  | Backend |
| `ota.night_window_tz` | string | config | instance admin | instance admin |  | Backend |
| `retention.observations_days` | int | config | instance admin | instance admin | decrease | Backend |
| `retention.coverage_days` | int | config | instance admin | instance admin | decrease | Backend |
| `retention.disabled_user_days` | int | status | instance admin | nobody |  | Backend |
| `invitations.pending_max` | int | config | instance admin | instance admin |  | Backend |
| `invitations.daily_max` | int | config | instance admin | instance admin |  | Backend |
| `repeater.guest_password` | secret | config | instance admin | instance admin |  | Backend |

### infrastructure

| Key | Type | Class | Read by | Written by | Confirmed when | Held on |
| --- | --- | --- | --- | --- | --- | --- |
| `status.connectivity` | enum | summary | instance admin, fleet owner | nobody |  | Backend |
| `status.version` | string | summary | instance admin, fleet owner | nobody |  | Backend |
| `status.last_report_at` | int | summary | instance admin, fleet owner | nobody |  | Backend |
| `node.label` | string | summary | instance admin, fleet owner | instance admin |  | Backend |
| `node.location` | string | config | instance admin | instance admin |  | Backend |
| `broker.local_name` | string | config | instance admin | instance admin |  | Backend |
| `alerts.host_local_enabled` | bool | config | instance admin | instance admin |  | Backend |
| `backup.enabled` | bool | config | instance admin | instance admin | to_false | Backend |
| `backup.interval_hours` | int | config | instance admin | instance admin |  | Backend |
| `backup.last_run_at` | int | status | instance admin | nobody |  | Backend |
| `backup.offhost_credential` | secret | config | instance admin | instance admin |  | Backend |
| `broker.local_password` | secret | config | instance admin | instance admin |  | Backend |

## Preview and apply

A device field is written by a **preview** and an **apply**; so is every key that needs confirmation, and a Fleet Owner may preview any Backend-held key too.

1. `previewChanges` takes the changes of one subject and writes nothing (`ss-preview`). For each change it answers the value before, the value after, the effect (`set`, `reset`, `unchanged`), whether it needs confirmation and how it is delivered (`backend` or `device_job`). It names the subject revision, an expiry (300 seconds, a draft value) and, when any change needs confirmation, a `confirm_token`. One change refused refuses the set and makes no preview.
2. `applyChanges` names the preview and carries an `Idempotency-Key` and, when the preview has one, its token (`ss-apply`, `ss-idempotent`, `ss-confirm`). It re-checks the caller's authorization and the device's capability as they are now, and refuses when the preview is used, expired or stale, in the order of `ss-order`. A device field is answered `queued` with a job id; what the device confirmed is shown later as `acknowledged`, and the acknowledgement changes the subject revision (`ss-job`).

`writeSetting` is the short path for one Backend-held value that never needs confirmation: a put against `expected_version` (`ss-direct`, `ss-version`). A reset is a put with the default and `removed`, never a deletion.

## Secrets

A secret is set, replaced or cleared by `provisionSecret` and by nothing else (`ss-secret-op`). It is read back as `set` or `unset` and when it was set, never as a value, even by the one who set it: `reveal=true` is `secret_not_readable` (`ss-secret-write-only`). The value is in no read, preview, audit entry, event, job or error; the validator plants three secret literals and fails a case when one appears in anything a case can see.

## Invitations and owners

- `createInvitation`, `listInvitations`, `acceptInvitation`, `revokeInvitation` (`ss-invite-scope`, `ss-invite-roles`, `ss-invite-state`). A `deployment_account` invitation is an Instance Admin's, for an account that does not exist yet, and is accepted by the sign-in flow, which this contract does not specify. A `fleet_membership` invitation is an owner's, for an account that exists. Neither grants more than the Device User role. A person invited by address who accepts gets a Device User account holding that one fleet membership, which the Instance Admin lists and may disable like any account (`ss-invite-account`). A Fleet Owner holds at most 20 pending invitations to people with no account and creates at most 50 in a rolling day, and over either the answer is 429 `invitation_limit`, with `Retry-After` for the day (`ss-invite-limits`); an operator may lower the limits and never raise them.
- **Co-owners are not enabled in this version** (`ss-coowner-flag`). The `co_owner` invitation and `removeFleetOwner` are defined, tested with the feature on and answer `not_enabled` with a reason otherwise; the capabilities say which. `transferFleetOwnership` is available.
- **The last owner cannot be removed** (`ss-last-owner`); an owner removal and a transfer are previewed with `dry_run` and then executed with the preview and its token (`ss-owner-confirm`); nobody gives themselves a fleet (`ss-no-self-grant`).

## Audit

Every applied write, provisioning, invitation step and owner operation is one audit entry written with the write; if it cannot be written the write is not made (`ss-audit-write`, `ss-audit-fail-closed`). Entries carry key names and ids, never a value. Who reads which audit is `ss-audit-read`; a refused attempt is not an entry (`ss-audit-refused`).

## Capability discovery and the unsupported state

`getCapabilities` lists the subjects the caller has a standing in, whether they may read and write them, and the features with their state (`available` or `not_enabled` with a reason). With a subject it lists its keys with `read`, `write` and `availability`. A key a device does not advertise is `unsupported` in the read and in the capabilities and is `unsupported` (501) when written: no control is shown for it and no write is made blindly (`ss-unsupported`).

## Federation

A peer that receives a put changes the state of its subject like a local write (`ss-peer-receive`). Every put carries its stamp and `based_on`, and two writes against one version at two peers can both pass, which is a residual risk that the contract makes visible and does not prevent (`ss-version-peers`, `ss-conflict-visible`). A device job belongs to the peer that accepted the apply (`ss-job-owner`) and expires after 7 days if it was never delivered (`ss-job-expiry`). A setting's stamp is the federation stamp of its event, with no clock of its own, so the settings fold and the federation fold always choose the same winner.

Every applied write of a non-secret key is one `setting` entity put, last writer wins, with the entity id `<scope>/<subject_id>/<key>`; a reset is a put with `removed` true and the default; a secret is carried as its state and the time it was set only (`ss-federate`, `schemas/setting-entity.schema.json`). Nothing is a tombstone, so a key can be set again.

## Errors

`bad_request` 400, `unauthenticated` 401, `forbidden` 403, `secret_not_readable` 403, `self_grant` 403, `not_found` 404, `preview_not_found` 404, `version_conflict` 409, `preview_required` 409, `stale_preview` 409, `preview_expired` 409, `preview_consumed` 409, `confirmation_invalid` 409, `idempotency_conflict` 409, `not_connected` 409, `last_owner` 409, `invitation_state` 409, `already_member` 409, `invalid_value` 422, `field_not_allowed` 422, `read_only` 422, `use_secret_operation` 422, `role_not_grantable` 422, `confirmation_required` 428, `invitation_limit` 429, `unsupported` 501, `not_enabled` 501, `unavailable` 503. The body is the Reader API's: `{code, message, request_id, retryable}`; only `unavailable` and `invitation_limit` are retryable, and the second carries `Retry-After` when it is the rolling day that is full.

## What stays unchanged

- **reader api:** The Reader API is the Device User's contract and is not changed. The session, the CSRF token and the error body are its own and are reused here.
- **job lifecycle:** A device field is delivered as a job as that contract states it; this contract adds only that the apply is answered queued and the state is acknowledged later.
- **device dispatch:** Transport, rounds and acknowledgements of a device write are as that contract states them.
- **permissions:** No role gains a permission. The roles and permissions, access model and the three workspace documents are the source, and a case asserts each refusal the table implies.

## Needs from other contracts

- **federation/v1:** Carry a `setting` entity per scope, subject and key. The federation contract names a setting by its scope and key and lets the data carry other fields; this contract adds `subject_id` to the data and uses `<scope>/<subject_id>/<key>` as the entity id, and asks the federation contract to say that in a later version. Each put also carries the federation stamp of its event (the Lamport clock, the origin by code point, the sequence, as federation orders them; this contract has no clock of its own) and `based_on`, the stamp of the event of the version its writer saw. Every event the reference makes is checked against the federation schema of the `setting` data. A secret is federated as its state and when it was set only; how the secret reaches another peer is a continuity matter, not specified.
- **device dispatch and job lifecycle, across peers:** A device job is owned by the peer that accepted the apply and delivered by it when it holds the connection to the device (`ss-job-owner`). Those contracts say how a peer that does not hold the connection hands the device a command; this contract says only that it is never another peer that delivers this job. How an owner that never regains the connection ends the job is theirs to state.
- **Device Management API (not yet written):** Apply a fleet's defaults to its devices, enrol and unenrol, factory reset, remove: these are device operations. They take this contract's preview, confirmation and audit as stated here, and are not specified here.
- **Admin API (admin-api/v1):** Create a fleet, disable and re-enable an account, and grant or revoke the Instance Admin role: these are specified there, with this contract's preview, confirmation and audit. Pairing and revoking a peer is the join and recovery contract's.

## Rules

- `ss-session`: A request without a session, or with the session of a disabled account, is answered 401 `unauthenticated` before anything is looked at, and nothing is read or written.
- `ss-hide`: A caller with no relation to a subject is told `not_found`, the answer for a subject that does not exist, whether the subject exists or not. A caller with a relation and no permission is told `forbidden`. The relation is: for a user, the user themselves and an Instance Admin; for an installation, its user only; for a device, its assigned user, whoever holds its direct connection (the one relation that comes from physical possession and not from a role: someone holding the cable of a device that is not theirs can see it exists and gets `forbidden`), the owners and members of its fleet and an Instance Admin; for a fleet, its owners, its members and an Instance Admin (who then holds `instance_admin` toward it and reads three keys, `ss-no-widen`); for the Deployment, every authenticated account; for a node, an Instance Admin and the owners of the fleets it serves. The answer to a direct URL is the same as the answer to a button.
- `ss-matrix`: Each key of the catalogue names the principals that may read it and the principals that may write it. A caller reads the keys whose readers include a principal they hold, and is refused when they may read none. The principals are `self`, `assigned_user`, `assigned_user_connected`, `fleet_owner` and `instance_admin`, and a caller holds a principal toward a subject only as the table in this document says. No operation grants more than the roles and permissions document.
- `ss-composable`: Roles are composable and none implies another. An Instance Admin holds `instance_admin` and nothing a Fleet Owner holds; a Fleet Owner holds `fleet_owner` for the fleets they own and nothing of the Deployment; an account that is both holds both and is checked against each separately.
- `ss-no-widen`: An Instance Admin who does not own a fleet reads its name, its owners and its sharing state and nothing else of its settings (the owner's answer of 2026-12-03), and cannot write them, preview a change to its devices or provision its secrets. A Fleet Owner cannot read or write Deployment settings or the configuration of infrastructure, and sees only the summary of a node that serves one of their fleets. A Device User cannot read or write the settings of a fleet.
- `ss-co-equal`: Every owner of a fleet holds the same principals toward it and its devices: a co-owner is checked exactly as the first owner is.
- `ss-revoke-now`: Authorization is evaluated at every request and again at the apply of a preview, from the state the Backend holds then. An owner who has been removed, or an account that has been disabled, is refused at the next request.
- `ss-allowlist`: A key that the catalogue does not list for the scope is answered 422 `field_not_allowed` by every operation, whoever asks, whatever a device advertises. The allowlist is checked after the authorization, so it cannot be used to learn what the catalogue holds. Nothing outside it is writable, and a field that is not named is never inferred.
- `ss-readonly`: A status key (a lease expiry, a firmware version, an identity fingerprint, a node's connectivity, the last backup, the fixed retention of a disabled account) is readable by its readers and writable by nobody: 422 `read_only`.
- `ss-validate`: A value is a string, an integer or a boolean as the key says, within the key's enumeration, range, length or pattern; anything else is 422 `invalid_value`. A set of changes with a duplicate key or with no change is `invalid_value`.
- `ss-device-connected`: A Device User writes a personal device key only when the device is assigned to them and they hold its direct connection: assigned without the connection is 409 `not_connected`, and holding the connection of a device that is not assigned to them gives them nothing (403 `forbidden`). A physical connection is not an authorization.
- `ss-device-managed`: A managed device key (name, radio preset and region, telemetry, broker, the Wi-Fi secret) is the Fleet Owner's of the device's fleet only. A Device User who asks for it is refused at the preview.
- `ss-unsupported`: A key that a device does not advertise reads as `unsupported` with a reason and no value, shows `availability: unsupported` in the capabilities, and is answered 501 `unsupported` when written, previewed or applied. No control is shown for it and no write is made blindly.
- `ss-direct`: A direct write is a compare-and-set of one Backend-held value by `expected_version`. A key held on a device, or that needs confirmation, is never written directly: 409 `preview_required`.
- `ss-version`: Every put of a key, a reset included, raises its version by one; a put with another expected version is 409 `version_conflict`. A reset is a put that carries the default and `removed`, never a deletion, so a later put sets the key again. The version is the count of the puts one peer has applied: `expected_version` guards that peer's writes only, and the cross-peer answer is `ss-version-peers`.
- `ss-preview`: A preview shows each change with the value before, the value after, the effect (`set`, `reset` or `unchanged`), whether it needs confirmation and how it is delivered. It is all or nothing: one change refused refuses the set and makes no preview. A preview writes no version, audit entry, event or job, and changes no state.
- `ss-apply`: An apply names its preview, applies exactly what the preview showed, and does so once. It is refused when the preview is not the caller's or does not exist (404 `preview_not_found`, the same answer for both), has been used (409 `preview_consumed`), has expired (409 `preview_expired`) or the subject changed since (409 `stale_preview`). A change that was `unchanged` is answered `unchanged` and writes nothing.
- `ss-order`: An apply checks, in this order: the session, that the preview is the caller's, the caller's authorization and the device's capability for each change as they are now, a replay of the same key, that the preview is unused, unexpired and not stale, the confirmation, and the audit. A caller who has lost authorization, or a device that no longer advertises a field, is told that, never that the preview is stale.
- `ss-stale`: The state of a subject (its subject revision) changes with every write to it, every secret provisioned, every device acknowledgement, every change of what the device advertises and every `setting` put received from another peer (`ss-peer-receive`). A preview records the revision it was made against.
- `ss-expiry`: A preview, and an invitation, can be used before their expiry time and cannot at it.
- `ss-idempotent`: An apply needs an `Idempotency-Key` (400 `bad_request` without). The same key with the same preview returns the first answer and does nothing again; the same key with another preview is 409 `idempotency_conflict`; a new key on a used preview is `preview_consumed`.
- `ss-confirm`: A key says when its change needs confirmation: `always`, when the value falls (`decrease`), or when it becomes false (`to_false`). The preview then says so for that change and for the set, and carries a token bound to the preview and its maker. The apply must return it: none is 428 `confirmation_required`, another is 409 `confirmation_invalid`. A token is used once, with its preview.
- `ss-job`: A device field is delivered as a job and its apply is answered `queued`, never `applied`. What the device confirmed is a later state (`acknowledged`), and an acknowledgement changes the state of the subject.
- `ss-secret-write-only`: A secret is never returned. Its status is `set` or `unset` and, when set, when. A request to read it back, by anyone, including the one who set it, is 403 `secret_not_readable` after the authorization. The value is in no read, preview, audit entry, event, job, invitation or error.
- `ss-secret-op`: A secret is set, replaced or cleared only by `provisionSecret`; a change set that names a secret key is 422 `use_secret_operation`. Replacing is said (`replaced`), clearing a secret that is not set changes nothing and writes no audit entry, and a value is 1 to 256 characters.
- `ss-secret-scope`: Who may provision a secret and who may read its status are the principals of its key. A secret of infrastructure is the Instance Admin's alone: the owner of a serving fleet does not see even its status.
- `ss-audit-write`: Every applied write, secret provisioning, invitation, acceptance, revocation and owner operation writes one audit entry, with the write, naming the actor, the action, the scope and subject, the key names and the ids involved, and never a value. If the entry cannot be written the change is not made: 503 `unavailable`, retryable, state unchanged.
- `ss-audit-fail-closed`: An audit that is down refuses every write of every kind and refuses none of the reads, and when it is back the same request is accepted.
- `ss-audit-read`: The Instance Admin reads the audit of the Deployment and of infrastructure, and the ownership transfers of a fleet; a Fleet Owner reads the audit of the fleet and of its devices; nobody reads the audit of a user or of an installation. A subject the caller has no relation to is `not_found`, one with a relation and no right is `forbidden`. Entries are read after a cursor, in order.
- `ss-audit-refused`: A refused attempt is not an audit entry of this contract; it belongs to the security log, which this contract does not define.
- `ss-federate`: Every applied write of a non-secret key is one `setting` entity put, last writer wins by the federation stamp, with the scope, the subject, the key and the value; a reset is a put with `removed` true and the default. A secret is federated as its state and when it was set only. No event carries a secret.
- `ss-invite-scope`: An invitation is scoped to one subject, the Deployment or one fleet, and grants exactly the role of its kind: `deployment_account` and `fleet_membership` the Device User role, `co_owner` the owner role of that fleet. A Deployment invitation is the Instance Admin's; a fleet invitation is an owner's of that fleet; a Device User, an Instance Admin who is not an owner and the owner of another fleet cannot.
- `ss-invite-account`: When a person invited by address accepts, an account is created for them as a Device User holding that one fleet membership and nothing else (the sign-in flow that does it is not specified here). The Instance Admin lists it among the accounts and may disable it like any other.
- `ss-invite-limits`: A Fleet Owner holds at most 20 pending invitations to people with no account (one that has expired or been revoked is not pending) and creates at most 50 in a rolling 24 hours, counted from the time each was created. Over either, the answer is 429 `invitation_limit` and nothing is created; for the rolling day it carries `Retry-After`, the seconds until the oldest of them ages out. The limits are per owner, and invitations to existing accounts are not counted. These are reference values and the maxima: an operator may lower them with the Deployment keys `invitations.pending_max` and `invitations.daily_max`, and a value above the maximum is refused.
- `ss-invite-roles`: An invitation never grants `instance_admin` or `fleet_owner`, and a role that is not the kind's is 422 `role_not_grantable`.
- `ss-invite-state`: An invitation is `pending` until it is accepted by the invited account, revoked, or expired. A `co_owner` invitation names an existing, enabled account; a `fleet_membership` invitation names an existing, enabled account or the address of a person who has no account yet (a Fleet Owner invites them directly, into their own fleet only, and the invitation grants that fleet role and never an instance role); one pending invitation per kind, subject and invitee; an account that is already a member or an owner is 409 `already_member`.
- `ss-coowner-flag`: Co-owner invitation and owner removal are defined and answer 501 `not_enabled`, with a reason, until the capabilities advertise `co_owners` as `available`. A version that enables them changes nothing else of this contract.
- `ss-last-owner`: A fleet has at least one owner at every moment. Removing the last owner is 409 `last_owner`, by anyone, after the authorization. The way to give a fleet away is the transfer.
- `ss-owner-confirm`: An owner removal and a transfer are previewed first (`dry_run`), which names the owners before and after and a token, and executed with the preview and the token. An execution without a preview is 409 `preview_required`; a preview of another operation, fleet or arguments is not the preview (404 `preview_not_found`); a fleet that changed since is 409 `stale_preview`.
- `ss-transfer`: A transfer is by an owner of the fleet or an Instance Admin. The new owner is an existing, enabled account that is not an owner, the one replaced is an owner, and the fleet is never left without one.
- `ss-no-self-grant`: No one gives themselves ownership of a fleet by this contract: an Instance Admin who does not own the fleet and names themselves as the new owner is 403 `self_grant`.
- `ss-retention-fixed`: The retention of a disabled account's data is fixed by the architecture decisions and is shown, read-only. Retention by data class is an Instance Admin's setting, and lowering one is confirmed. Until one is set, observations are kept 90 days and coverage 365.
- `ss-peer-receive`: A `setting` put received from another peer through federation changes the state of its subject on the receiving peer exactly as a local write does: the subject revision rises, so a preview made there before it is refused at apply as `stale_preview`. A put that is received again changes nothing. A received put that carries a secret state carries no secret.
- `ss-version-peers`: Every federated `setting` put carries `based_on`, the federation stamp of the version of the setting its writer saw (null when there was none), and its own stamp, `<lamport>@<instance id>`. The later stamp wins, and an equal lamport goes to the higher instance id; the losing value stays in the federation log. `expected_version` can be checked only against what a peer holds, so two writes made at two peers that are not in contact can both pass and both be answered 200: this is a residual risk of federation, which keeps one of them and loses the other, and it is not hidden (`ss-conflict-visible`).
- `ss-conflict-visible`: A peer that receives a put whose `based_on` is older than the stamp it already holds for that setting (or null while it holds one) writes a `setting_conflict` audit entry: the key name, the stamp received and the stamp held, and the id of the peer the put came from, never a value. It is read by whoever may read the audit of that subject, and the later stamp still decides the value.
- `ss-job-owner`: The peer that accepted an apply of a device field owns its job, and the answer says so (`peer_id`, with `queued`). Only that peer delivers it, and only while it holds a connection to the device; it is never forwarded to another peer and no other peer makes or delivers a copy, whatever the federation shows it. A job whose owner holds no connection stays queued. This is the rule the cross-peer sends contract applies to attempts.
- `ss-job-expiry`: An owned device job that has stayed queued for the job lifetime (7 days, the invitation lifetime, a reference value) becomes `expired` on its owner, with a `job_expired` audit entry of the key names and the job id, and is never delivered afterwards. The owner sees the state in the read of the key, and may preview and apply again, which makes a new job; nothing revives the old one. A job that was sent is not expired.
- `ss-capabilities`: The capabilities list the subjects the caller has a standing in with whether they may read and write them, and the features with their state; for one subject they list its keys with read, write and availability. A subject the caller has no relation to is `not_found`.

## Decisions

- `dc-placement` (contract author, following the inventory split). This is a fleet-and-admin contract beside the Reader API, which remains the Device User's. The Fleet and Settings workspaces, the settings of a Reader's own user and installation and the device it is connected to all use it. Rules: `ss-matrix`, `ss-no-widen`.
- `dc-roles-from-docs` (the roles and permissions, access model and workspace documents). Every read and write in the catalogue is taken from those documents, and a permission they do not grant is not in the catalogue. Where they are silent the contract chooses the narrower reading and lists the question as an open choice. Rules: `ss-matrix`, `ss-no-widen`, `ss-composable`.
- `dc-hide` (contract author). A caller with no relation to a subject cannot tell it from a missing one. A relation is the knowledge the role already gives (an Instance Admin knows accounts exist), so a refusal never says more than the caller may already know. Rules: `ss-hide`.
- `dc-fixed-allowlist` (the settings workspace design, "exact writable field allowlist is contract work, fail closed"). The allowlist is the catalogue. A key a device advertises that the catalogue does not list is refused. The personal device keys are the three the design proposes as examples (display, sound, Bluetooth); every other device key is managed. Rules: `ss-allowlist`, `ss-device-managed`.
- `dc-secret-own-operation` (contract author). A secret is never part of a change set, because a preview is stored and shown. Provisioning is its own operation, whose only reply is the state and the time. Rules: `ss-secret-op`, `ss-secret-write-only`.
- `dc-fail-closed-audit` (contract author, following "audit for every write"). A write that cannot be audited is not made. The cost is that an unavailable audit stops writes; the alternative is a change nobody can account for. Rules: `ss-audit-write`, `ss-audit-fail-closed`.
- `dc-owner-ops-confirmed` (contract author, the most conservative reading of "destructive actions: explicit confirmation"). An owner removal and a transfer take the same preview and confirmation as a lowering of retention, because the owner who is removed or replaced cannot undo it. Rules: `ss-owner-confirm`, `ss-confirm`.
- `dc-coowner-not-enabled` (architecture decisions: co-owner transaction details "require implementation specification"). The shape of co-owner invitation and removal is defined so that it can be built and tested, and it answers `not_enabled` until a version says otherwise. The last-owner rule is enforced from the first version, because it holds with one owner too. Rules: `ss-coowner-flag`, `ss-last-owner`.
- `dc-removal-is-a-put` (federation draft, "removal is a versioned put"). A reset is a put with the default and `removed`, so the key can be set again and a peer that missed the removal converges on the later put. Rules: `ss-version`, `ss-federate`.
- `dc-conflicts-are-visible` (peer review of the first draft). A compare-and-set cannot be made against a state a peer does not hold, so the contract does not claim it. It makes the loss visible: a stamp on every put, a `based_on`, and a conflict entry in the audit of the subject. Rules: `ss-version-peers`, `ss-conflict-visible`.
- `dc-job-bound-to-peer` (peer review of the first draft, following the cross-peer sends contract). A device job is bound to the peer that accepted the apply, as an attempt is bound to the peer that accepted it, so a job is never delivered twice by two peers. Rules: `ss-job-owner`.
- `dc-preview-single-use` (contract author). A preview is used once and for the state it was made against. A second apply is the idempotent answer or a refusal, never a second effect; a changed device is a new preview. Rules: `ss-apply`, `ss-idempotent`, `ss-stale`.

## Residual risks

- A preview is checked against the state of the subject, not against the state of the device: an apply that is answered queued says only that a job was made. A device that is offline or that refuses the value leaves `acknowledged` behind `value`, and the contract makes that visible and does not hide it.
- The subject revision changes with every write to the subject, so two owners editing different keys of one fleet make each other's previews stale. That is a cost, accepted for the sake of an apply that can never act on a state the owner did not see.
- Two owners editing different keys of one fleet at two peers make each other's previews stale as soon as the puts are exchanged, and until then neither knows.
- A device job whose owner never regains the connection stays queued until it expires after 7 days; until then the value the owner set is desired and not acknowledged, and the read says so. It is not retried by another peer, because that could deliver it twice.
- Two writes against one version at two peers that are not in contact both pass. Federation keeps the later stamp and loses the other write; the writer of the loser was told 200. The conflict is recorded at both peers and the losing value stays in the federation log, but nothing undoes the answer already given.
- A Fleet Owner can make the Deployment send mail to an address of their choosing, from the Deployment's own sender. The per-owner limits bound the volume, not the content or the target: the Deployment can be used to send a short invitation to a person who did not ask for it, up to 50 times a day per owner, and the reputation of its sender is the Deployment's to lose. An operator may lower the limits.
- An audit that is down stops every write. It is the price of "no change without an entry".
- The confirmation token proves that the preview was shown to its maker and that the apply is the preview's, not that a person read it.

## Not established

- Anything about a real Backend, a real database, a real device or a real clock: the reference has none of them. A device acknowledgement is a step of a case.
- The numeric values: the preview and invitation lifetimes, the default of the coverage retention (365 days, a placeholder), the lowest value of a retention (1 day, a placeholder with no highest) and the backup interval limits are draft values, not decisions.
- The catalogue is the settings the design documents name. A setting they do not name is not in it, and the keys of a fleet's template, Wi-Fi library, broker profiles, alert thresholds and outage synchronization are not yet fields.
- The sign-in flow that accepts a Deployment invitation, the creation of a fleet, the disabling of an account and the granting of any role other than the two invitations (all in the Admin API contract, `admin-api/v1`).
- Application of a fleet's defaults to its devices and every device action (Device Management API).
- How a secret reaches another peer, and how it is held at rest.
- Rate limits, and the retention of the audit itself.
- Two peers in the cases are two instances of one reference exchanging events by a step; no real transport, ordering or loss is modelled, and the stamp is a Lamport counter and an instance id, not the federation contract's signed stamp.
- The cases replay one reference; no second implementation has run them.

## Open choices for the owner

None.

## Decided (2026-12-03)

The owner's answers, quoted, and one placement decision of the coder, marked as such, and what each does here.

| Question | Answer | By | Effect |
| --- | --- | --- | --- |
| May an Instance Admin who is not a Fleet Owner read the non-secret settings of a fleet, for oversight? | "Name, owners, sharing only" | the owner | An Instance Admin who is not a Fleet Owner reads the name, the owners and the sharing state of a fleet (`fleet.name`, `fleet.owners`, `sharing.observations`), and nothing else of its settings; it writes none. The catalogue check allows exactly those three keys. |
| May a Fleet Owner start the invitation of a person who has no account yet? | "Yes, directly" | the owner | A Fleet Owner invites a person who has no account straight into their own fleet, by a fleet-scoped invitation that grants that fleet role and never an instance role. Not into another fleet; a co-owner is still an existing account. |
| May a user read the audit of their own user and installation settings? | "Not in version 1" | the owner | As drafted: the entries are written and nobody reads them. |
| Which device fields may an ordinary Device User change on the device they hold the connection to? | "Display, sound, Bluetooth" | the owner | As drafted: display brightness, sound and Bluetooth discoverability; every other device field is a Fleet Owner's. |
| What are the default, the lowest and the highest retention of each data class? | "Keep placeholders" | the owner | As drafted: 365 days, a lowest of 1 day and no highest, as reference values. The default of the observation retention was replaced on 2026-12-29 (`dd-retention-observations-default`). |
| Until an administrator sets a value, which window applies to observations? | "Keep 90 days" | the owner | The default of `retention.observations_days` is 90 days, the window the capture and processing services already keep. The default of `retention.coverage_days` stays 365. |
| Who may grant the Instance Admin role, and through which route? | "No route in this contract grants the Instance Admin role" | the coder, not the owner | A placement decision of the coder, not an answer of the owner: an invitation never grants `instance_admin` (`ss-invite-roles`), and granting it belongs to the Admin API contract, where its confirmation and audit are stated with the rest of account lifecycle. |

## How an implementation replays the cases

`settings-scopes-reference.mjs` is the reference model: the catalogue, the authorization rules, the preview and apply rules, the invitations and owner operations, the audit and the capability discovery, over a synthetic world of users, fleets, devices, installations and nodes with a counter of seconds. `validate-settings-scopes.mjs` replays every case against it. A case step names an actor and an operation and expects a status, an error code and a subset of the body; an implementation replays the same case files through an adapter that sends the request as that account and compares the answer. After every step the validator checks what must always hold: a fleet has an owner, and no secret literal is in the audit, an event, a preview, a job or an answer.
