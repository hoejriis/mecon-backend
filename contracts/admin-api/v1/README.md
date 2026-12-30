# Admin API contract v1 (draft)

What an Instance Admin does to the Deployment itself: the accounts, the oversight of fleets without touching them, public observation sources, the infrastructure inventory and its node actions, the audit of those changes, the backup and retention state, and the status of federation, brokers and the Proxy. It is operational authority and not access to anyone's private messages or keys.

**Draft; target, not built, with three exceptions:** the Reader facade serves `readEvents`, `readAccountDiagnostics` and `readAccountRequests`, with the core behind it. No Backend implements the rest. The cases are synthetic and run against a reference model of the authorization, action, audit and status rules, never a real Backend, node or database. Version `1.0.0-draft.4`. The ids, addresses and texts in the cases are made up.

It builds on the [settings and fleet scopes contract](../../settings-scopes/v1/README.md) and does not restate it: the one principal every route needs is its `instance_admin`, and the three keys of a fleet an Instance Admin reads without owning it are its three keys. It grants no permission the [roles and permissions](../../../docs/ROLES_AND_PERMISSIONS.md), [access model](../../../docs/ACCESS_MODEL.md), [security](../../../docs/SECURITY_AND_PRIVACY.md) and [administrator experience](../../../docs/ADMIN_EXPERIENCE.md) documents do not grant, and the cases assert each refusal they imply: a Fleet Owner who is not an Instance Admin reaches no route, an Instance Admin without a fleet grant touches no fleet, and no route, field or answer carries a private message.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `openapi.yaml` | The 22 operations, their requests and answers, and the error codes. |
| `profile.json` | The contract as data: the actions, the routes, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established and the open choices. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/audit-entry.schema.json` | An audit entry: ids, never a value, a message or a credential. |
| `fixtures/examples.json` | A golden audit entry, one made by the system, and 11 documents the schema must refuse. |
| `fixtures/accounts.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/action-result.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/audit-page.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/backup.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/capabilities.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/diagnostics.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-forbidden.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-stale-preview.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/events.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/fleet-created.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/nodes.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/preview-disable.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/source-created.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/status-federation.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/world.json` | The synthetic world every case starts from. |
| `cases/access.json` | 11 cases: who reaches an admin route, what an Instance Admin sees of a fleet, no message content, unknown routes, authorization at every request. |
| `cases/accounts.json` | 18 cases: the account list, disabling with retention, enabling, the deletion by time, granting and revoking the Instance Admin role, the last administrator. |
| `cases/fleets.json` | 6 cases: creating a fleet for an owner, idempotency, the owner rules, the audit that is down. |
| `cases/sources.json` | 8 cases: registering a source, its contact, health, pausing, resuming and retiring it. |
| `cases/infra.json` | 14 cases: the inventory and health, draining, restarting, rotating a credential, removing a node, the last Backend instance, the peer that is retired elsewhere. |
| `cases/status.json` | 6 cases: federation status with isolation and retired peers, broker status, Proxy status. |
| `cases/actions.json` | 17 cases: direct and previewed actions, the order of the checks, expiry, stale previews, the token, idempotency, fail-closed audit, capabilities. |
| `cases/audit.json` | 6 cases: what is audited, paging, invalid cursors, reads that are not entries. |
| `cases/events.json` | 8 cases: the last log events of the core and the facade, filters, reading on, a core that cannot answer, agent tokens. |
| `cases/diagnostics.json` | 11 cases: one account's diagnostics records and requests, filters, paging, who may read, the audit of each read. |
| `cases/backup.json` | 5 cases: the backup state and a run, the retention in force, no route to the recovery key. |

110 cases in all, in 11 files. `npm test` in `contracts/` replays every one against `admin-api-reference.mjs`. `node scripts/gen-admin-api.mjs --check` fails when the generated files differ from what the sources produce, and `node scripts/mutation-admin-api.mjs` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## Terms

- **Instance Admin:** an account that holds the `instance_admin` principal of the settings contract. It holds no fleet principal (`ad-no-fleet-role`): an account that is also a Fleet Owner is checked against each separately, and here only as an Instance Admin.
- **Action:** one of the 13 named changes in the table below, on an account, a source, a node or the backup. A **destructive** action is previewed and then applied with a confirmation token; the others are direct.
- **Admin revision:** one counter of everything this API changes; what a node, a source, a peer or the backup reports about itself does not move it. A preview records it; an apply with another is `stale_preview` (`ad-stale`).
- **Preview and apply:** the preview checks the action and writes nothing; the apply names it, returns its token and does it once.

## Who may call, and what an Instance Admin sees of a fleet

Every route needs the `instance_admin` principal and nothing else (`ad-admin-only`). An account that is not an Instance Admin, whatever else it is, is answered `forbidden` on every route before any id is looked at, so an id that exists and one that does not are answered alike; no session is `unauthenticated` (`ad-session`). Authorization is evaluated at every request and again at the apply (`ad-revoke-now`).

A fleet is shown as its id, `name`, `owners`, `sharing_observations`: the three keys the settings contract lets an Instance Admin who is not its owner read, and no more (`ad-fleet-oversight`). The Admin API creates a fleet for an owner (`ad-fleet-create`) and never changes one; no route reaches a device, a member, a setting, an observation or a message. There is no route to a message, an identity key, a conversation or a contact, and no schema has a field that could hold one or hold a credential: the validator refuses a schema or a route that grows one (`ad-no-content`, `ad-recovery-key`).

## Routes

Under `/api/admin/v1`. A path that is not one of these is `not_found` whoever asks; one of these with another method is `method_not_allowed` (`ad-route`). Nothing replaces or deletes.

| Method | Path |
| --- | --- |
| GET | `/capabilities` |
| GET | `/accounts` |
| GET | `/accounts/{account_id}` |
| GET | `/fleets` |
| POST | `/fleets` |
| GET | `/fleets/{fleet_id}` |
| GET | `/sources` |
| POST | `/sources` |
| GET | `/nodes` |
| GET | `/nodes/{node_id}` |
| POST | `/actions` |
| POST | `/actions/previews` |
| POST | `/actions/previews/{preview_id}/apply` |
| GET | `/audit` |
| GET | `/backup` |
| GET | `/retention` |
| GET | `/status/federation` |
| GET | `/status/brokers` |
| GET | `/status/proxy` |
| GET | `/events` |
| GET | `/diagnostics` |
| GET | `/requests` |

## Accounts and invitations

`listAccounts` and `getAccount` show the login address, whether the account is active or disabled, whether it holds the Instance Admin role, the ids of the fleets it owns and how many devices are assigned to it (`ad-accounts`). A Deployment account is invited, listed and revoked by the settings contract's invitation operations; this contract has none (`ad-invitations`).

**Disabling** is destructive (`ad-disable`): the preview shows that the sessions end at once, which devices are unassigned and how many days the data is kept (30); the apply revokes the account, unassigns its devices and keeps its data recoverably. Never one's own account, never one already disabled, never the only enabled owner of a fleet. **Enabling** inside the retention restores sign-in and not the devices (`ad-enable`); when the retention ends the data is deleted by time, by the system, and not while the audit is down (`ad-purge`). **The Instance Admin role** is granted and revoked by preview and confirmation and by nothing else, and the Deployment keeps one enabled administrator (`ad-admin-role`, `ad-last-admin`).

## Public sources

A source has a unique name, starts active and is `unknown` until it is seen (`ad-sources`). A contact is kept only when the source opted in and is dropped otherwise (`ad-source-contact`). Pausing and resuming are direct; retiring is previewed and confirmed and keeps a marker for the effective coverage retention (never above 365 days) and 30 days more (`ad-source-states`, `ad-source-retire`). No source action changes a fleet's sharing.

## Infrastructure

The inventory lists every node with its health stated as `ok`, `stale`, `down` or `unknown` (`ad-health`, `ad-nodes`): a connected node is stale after 900 seconds without a report, an active source after 3600. A credential is shown as set or unset and when it was rotated, never its value (`ad-credential-write-only`). Node actions are the table below (`ad-node-actions`): the kinds an action applies to are checked, a restart and a rotation need a connected node, the last Backend instance in service is not drained (`ad-last-backend`), and a Backend instance is not removed here but retired by the federation contract (`ad-peer-retirement`).

## Actions

| Action | Acts on | Preview and token | Audit entry | Node kinds |
| --- | --- | --- | --- | --- |
| `account.enable` | account | direct | `account_enabled` |  |
| `account.disable` | account | previewed, confirmed | `account_disabled` |  |
| `account.grant_admin` | account | previewed, confirmed | `admin_granted` |  |
| `account.revoke_admin` | account | previewed, confirmed | `admin_revoked` |  |
| `source.pause` | source | direct | `source_paused` |  |
| `source.resume` | source | direct | `source_resumed` |  |
| `source.retire` | source | previewed, confirmed | `source_retired` |  |
| `node.drain` | node | direct | `node_drained` | backend, broker |
| `node.resume` | node | direct | `node_resumed` | backend, broker |
| `node.restart` | node | previewed, confirmed | `node_restart_requested` | backend, broker, connector, proxy |
| `node.rotate_credential` | node | previewed, confirmed | `node_credential_rotated` | broker, connector, proxy |
| `node.remove` | node | previewed, confirmed | `node_removed` | broker, connector, proxy |
| `backup.run` | deployment | direct | `backup_requested` |  |

A destructive action run directly is `preview_required`; a direct one previewed is `not_destructive` (`ad-direct`). `previewAction` writes nothing (`ad-preview`) and answers what it would do, the admin revision, an expiry of 300 seconds and a token bound to the preview, its maker, the action and the target (`ad-confirm`). `applyAction` checks in this order: session, the Instance Admin principal, the key, that the preview is the caller's, a replay, used, expired, stale, the token, the guards of the action again against the state found now, the audit (`ad-order`, `ad-apply`, `ad-expiry`, `ad-stale`, `ad-idempotent`). A creation or a direct action needs an `Idempotency-Key` too.

## Audit

Every change writes one entry with it, naming the actor (`system` for the deletion by time), the action, the kind of subject, its id and the ids involved, and never a value, a message or a credential; a refused attempt and a read are not entries (`ad-audit-write`). If the entry cannot be written the change is not made: `unavailable`, retryable, state unchanged, for every kind of change, the deletion by time included, and no read is refused (`ad-audit-fail-closed`). `readAudit` reads in order after a cursor, 50 entries by default and at most 100 (`ad-audit-read`).

## Backup, retention and status

`getBackup` is the schedule, the last run, whether one is running, the next due time and whether the off-host credential is set (`ad-backup`); the schedule is written by the settings contract and a run is the direct action `backup.run`. `getRetention` shows the configured and the effective retention (never above 365 days), 30 days for a disabled account's data and 30 days for a marker beyond the retention (`ad-retention`). There is no restore and no route to the recovery key: the owner alone holds it, wrapped, and exports by hand (`ad-recovery-key`).

`getFederationStatus` lists each peer: its state, its authorization age and whether it is isolated (more than 3600 seconds; `ad-fed-status`), that an isolated peer still accepts ingestion credentials and consent and issues no grants (`ad-isolated-accepts`), and a retired peer's local data as `awaiting_wipe`, `wiped`, or `kept` and exported by hand when it returned holding events nobody else has (`ad-retired-data`). `getBrokerStatus` and `getProxyStatus` show the brokers' devices online, unknown and offline and the Proxy's tunnel and routes, with no credential, client address or payload (`ad-broker-status`, `ad-proxy-status`).

## Log events

`readEvents` shows an Instance Admin the last log events of the core and the Reader facade in one list, for one device, one request or since a time (`ad-events`). It is held in memory and bounded; each service says since when it runs and from when it holds every event. `next_since` is where to read on from (`ad-events-read-on`), at most 1000 events a page and 200 by default. While the core cannot answer, a browser session sees the facade's events alone (`ad-events-core-down`). An agent token may call it with the area `admin` and no fleet (`ad-agent-tokens`).

## One account's diagnostics and requests

To find out why the app is slow or failing for one person, an Instance Admin reads what that person's app reported (`readAccountDiagnostics`, `ad-account-diagnostics`: the records of the last 14 days) and the access lines of their requests (`readAccountRequests`, `ad-account-requests`: what the two services still hold in memory). The same request id is in both, so a slow request can be followed from the app to the core. Neither holds message content, a filled path, a query or a credential.

Each page read is written to the audit before it is shown (`ad-account-reads`). An agent token may call both, as it may `readEvents`.

## Federation

The changes of accounts and fleets are events of the federation contract's kinds, checked against its schemas: a role change a `user` put, a disable a `revocation`, an enable a `lift`, an unassignment an `assignment` put, a fleet a `membership` and a `setting` put, the deletion by time a `user` tombstone and membership removals (`ad-federate`). Public sources are not yet a federated kind (see the needs below).

## Errors

`bad_request` 400, `unauthenticated` 401, `forbidden` 403, `self_grant` 403, `self_target` 403, `not_found` 404, `preview_not_found` 404, `method_not_allowed` 405, `preview_required` 409, `stale_preview` 409, `preview_expired` 409, `preview_consumed` 409, `confirmation_invalid` 409, `idempotency_conflict` 409, `invalid_state` 409, `last_admin` 409, `sole_owner` 409, `last_backend` 409, `node_unreachable` 409, `retention_ended` 409, `backup_running` 409, `already_exists` 409, `invalid_value` 422, `action_not_applicable` 422, `use_peer_retirement` 422, `not_destructive` 422, `confirmation_required` 428, `unavailable` 503. The body is the Reader API's: `{code, message, request_id, retryable}`; only `unavailable` is retryable.

## What stays unchanged

- **settings scopes:** The principals, scopes, catalogue, preview and apply of settings, invitations, owner operations and the audit of settings are the settings contract's and are not restated or widened here. The Instance Admin principal and the three keys of a fleet that it reads are used as that contract states them.
- **federation:** The event, the conflict rules, the isolation bound and the retirement of a peer are the federation contract's; this contract emits events of its kinds and reads the state it defines.
- **join recovery:** Joining a peer, the removal of a peer from the catalogue and the cold recovery are the join and recovery contract's. Nothing here starts, approves or replaces any of them.
- **permissions:** No role gains a permission. The roles and permissions, access model, security and administrator documents are the source: an administrator operates the Deployment and reads no private message or key.

## Needs from other contracts

- **federation/v1:** A `source` kind: a public source is state every peer of the Deployment must agree on, and no federated kind carries it. Until it exists a source registered at one peer is that peer's. The account, role, revocation, assignment, membership and setting events this contract makes are of the kinds that contract already has and are checked against its schemas.
- **settings-scopes/v1:** Nothing new. It already says the Admin API holds account disable and re-enable, the grant of the Instance Admin role, fleet creation, and peer pairing and revocation; the last of these is the join and recovery contract's.
- **Reader API session store:** Ending every session of a disabled account at once at each endpoint that is reachable, and at an unreachable peer when it converges. How a session is revoked is that contract's; this one only says it must be at once.

## Rules

- `ad-session`: A request without a session, or with the session of a disabled account, is answered 401 `unauthenticated` before anything is looked at, and nothing is read or written.
- `ad-admin-only`: Every route needs the `instance_admin` principal of the settings contract and no other. An account that is not an Instance Admin, whatever else it is (a Fleet Owner, a Device User, both), is answered 403 `forbidden` on every route and every method, before any id in the path or the body is looked at, so the answer is the same for an id that exists and one that does not.
- `ad-no-fleet-role`: An Instance Admin holds no fleet principal. An account that is an Instance Admin and also owns a fleet sees that fleet here exactly as it sees any other: a fleet is managed as an owner through the settings contract, never through this one.
- `ad-revoke-now`: Authorization is evaluated at every request, and again at the apply of a preview, from the state the Backend holds then. An account that has lost the Instance Admin role is told `forbidden` at its next request, and one that has been disabled `unauthenticated`; neither is ever told that a preview is stale.
- `ad-route`: A path that is not a route of this contract is 404 `not_found` whoever asks and whether or not they have a session; a route requested with a method it does not have is 405 `method_not_allowed`. There is no route that replaces or deletes anything.
- `ad-no-content`: No route, request or answer of this contract carries the content of a message, key material, or the value of a credential. There is no route to a message, an identity key, a conversation or a contact, and no schema has a field that could hold one; the validator refuses a schema that grows such a field and a route whose path names one.
- `ad-fleet-oversight`: A fleet is shown to an Instance Admin as its id, its name, its owners and its sharing state (`fleet.name`, `fleet.owners`, `sharing.observations`), which are exactly the keys of a fleet that an Instance Admin who is not its owner reads in the settings contract, and nothing else: no device, member, setting, observation or message, and no route that writes any of it. The Admin API creates a fleet and never changes one.
- `ad-fleet-create`: A fleet is created with a name of 1 to 64 characters and one owner, an existing, enabled account; anything else is 422 `invalid_value`. An Instance Admin who names themselves the owner is 403 `self_grant`, unless theirs is the only enabled account of the Deployment. The creation is audited and federated, and answers 201 with the fleet as an Instance Admin sees it.
- `ad-accounts`: The accounts are listed with their login address, whether they are active or disabled, whether they hold the Instance Admin role, the ids of the fleets they own and how many devices are assigned to them; a disabled account also shows when its data is deleted. An unknown account is 404 `not_found`. Nothing else of an account is shown.
- `ad-invitations`: This contract has no invitation route. A Deployment account is invited, listed and revoked with the invitation operations of the settings contract, and the account made when the invitee accepts is listed here as an active account with no role and no fleet.
- `ad-disable`: Disabling an account is destructive: it is previewed and applied with a confirmation token. The preview says the sessions of the account end at once, which devices become unassigned and how many days its data is kept (30). The apply revokes the account (a `revocation` event), ends its sessions, unassigns its devices as a consequence of the disable (an `assignment` event each). The unassignment is device management's (its rule `dm-system-unassign`): that contract unassigns each device by itself, as the actor `system`, and runs its device-side identity-retirement step as the same job as an owner's unassignment (identity sync pending, owned by the peer that accepted the disable), so that the identity and the delegated fleet channel keys of a disabled account's Companion are retired where the device is reachable; the Admin starts no device operation itself and has none, and a Fleet Owner then reassigns the device by that contract. The apply also keeps the account's data recoverably until it is deleted, and writes one audit entry. An Instance Admin never disables themselves (403 `self_target`); an account that is already disabled is 409 `invalid_state`; the only enabled owner of a fleet is 409 `sole_owner`: ownership is transferred first.
- `ad-enable`: Enabling a disabled account ends its revocation (a `lift` event), restores its sign-in and its roles and not its device assignments, and is direct. It is 409 `invalid_state` for an account that is not disabled, and 409 `retention_ended` once the time its data is deleted has come, and 404 `not_found` once it has been deleted.
- `ad-purge`: When the retention of a disabled account ends its data is deleted by time: the account, its memberships and its messages, with a `user` tombstone and membership removals, and one audit entry whose actor is `system`. The deletion is not made while the audit is down. It deletes only the account's own copies of its messages: another member's copy of a message the account sent or received, and every observation, stay under their own retention of at most 365 days, and the deletion is permanent.
- `ad-admin-role`: The Instance Admin role is granted and revoked by a preview and an apply with a confirmation token, and by nothing else: an invitation never grants it. Granting is 409 `invalid_state` for an account that is disabled or already an Instance Admin; revoking is 409 `invalid_state` for one that is not. The grant gives the principal of this contract and no fleet principal and no access to any message.
- `ad-last-admin`: The Deployment keeps at least one enabled Instance Admin. Revoking the role of the only one is 409 `last_admin`, by anyone, after the authorization.
- `ad-sources`: A public observation source is registered with a name of 1 to 64 characters, unique among the sources (409 `already_exists`). It starts active, with no sighting and so with health `unknown`. Registering, pausing, resuming or retiring a source changes no fleet's sharing: public sources are available whatever the fleets share.
- `ad-source-contact`: A contact is kept with a source only when the registration says `contact_opt_in: true`; without it a contact is dropped, not refused, and neither the answer nor any list shows it. An opted-in contact is 1 to 128 characters.
- `ad-source-states`: A source is `active`, `paused` or `retired`. Pausing needs active and resuming needs paused (409 `invalid_state` otherwise); both are direct. Retired is final.
- `ad-source-retire`: Retiring a source is destructive: previewed and applied with a confirmation token. The preview says how many days the retirement marker is kept, which is the effective coverage retention (never above 365) and 30 days more, and that no fleet's sharing changes. The retired source shows when its marker is forgotten.
- `ad-health`: Health is stated, never guessed. A node that is unreachable is `down`; one whose connectivity is unknown or that has never reported is `unknown`, and a node, broker or Proxy that has never reported shows `last_report_at` as null, never 0 or another time; one connected that reported more than 900 seconds ago is `stale`; otherwise `ok`. A source that is paused or retired is `inactive`; one never seen is `unknown`; one active and last seen more than 3600 seconds ago is `stale`; otherwise `ok`.
- `ad-nodes`: The inventory lists every node (Backend instance, broker, Connector, Proxy) with what it reports, its health, whether it is in service or draining, how many fleets it serves (not which), and for a node that holds a transport credential whether it is set and when it was last rotated. A Backend instance never has the `credential` field, because it holds no transport credential this contract manages (its key is the instance key of the endpoint catalogue); its absence means exactly that, never "withheld" or "not known". An unknown node is 404 `not_found`.
- `ad-node-actions`: Draining and resuming apply to Backend instances and brokers, restarting to every node, rotating the credential and removing to brokers, Connectors and Proxies; another kind is 422 `action_not_applicable`. The capabilities name these kinds as `node_kinds` on each node action, and on no other action. Draining needs a node in service and resuming one draining (409 `invalid_state`). A restart and a rotation need a node that is connected (409 `node_unreachable`). Removing needs a node that is draining or not connected (409 `invalid_state`) and takes it out of the inventory. A restart is answered `requested`; its end is a later state of the node.
- `ad-peer-retirement`: A Backend instance is never removed here: removing one is 422 `use_peer_retirement`, because a peer leaves the Deployment by the retirement of the federation contract, with the owner's confirmation, and its removal from the catalogue by the join and recovery contract.
- `ad-last-backend`: Draining the last Backend instance that is in service is 409 `last_backend`: the Deployment keeps one. The count is of instances in service, not of instances that are healthy.
- `ad-credential-write-only`: A node's transport credential is never returned: the inventory says only that it is set and when it was last rotated. A rotation invalidates the old credential at once and shows the new rotation time.
- `ad-direct`: A destructive action is never run directly: `runAction` answers 409 `preview_required`. An action that is not destructive is never previewed: 422 `not_destructive`. An action name that is not in the catalogue, or a target that is not an id, is 422 `invalid_value`.
- `ad-preview`: A preview writes no audit entry, event or state. It checks the action as it would be applied and answers what it would do, the revision of the Admin API state it was made against, an expiry (300 seconds) and a confirmation token. A preview that would be refused is refused with the error the apply would give, and makes no preview.
- `ad-apply`: An apply names its preview and carries an `Idempotency-Key` and the token. It does what the preview showed, once, and runs the guards of the action again against the state it finds: a guard that now fails (the only enabled owner of a fleet, the last administrator, an account that is no longer in the state it was, a node that is no longer connected) is refused with its own error, and an action whose effects are no longer what the preview showed is `stale_preview`. `self_target` cannot change between the two, and `last_backend` guards only a direct action. A preview that is not the caller's, or does not exist, is 404 `preview_not_found`, the same answer for both; one that is used is 409 `preview_consumed`.
- `ad-order`: An apply checks, in this order: the session, the Instance Admin principal, the key (400 `bad_request` without), that the preview is the caller's, a replay of the same key, that the preview is unused, unexpired and not stale, the confirmation, the guards of the action again against the state found now, and the audit.
- `ad-stale`: The state of the Admin API has one revision. It rises with every change this API makes (an account, a role, a fleet, a source, a node, a deletion by time) and with nothing else: what a node, a source, a peer or the backup reports about itself does not move it, so a routine report never stops an apply. A preview records it and an apply with another is 409 `stale_preview`. What changed without this API is met by the guards that run again at the apply.
- `ad-expiry`: A preview can be applied before its expiry time and cannot at it: 409 `preview_expired`.
- `ad-action-id`: Every action that is run or applied has its own `action_id`, answered with it, the same in a replay of it, and never given to another action. A node's `last_action` names the action it is the state of, so a later `succeeded` or `failed` is told to be that action's and not an earlier one's of the same name.
- `ad-idempotent`: A write needs an `Idempotency-Key` (400 `bad_request` without). The same key and the same request return the first answer and do nothing again, and an action's answer then says `replayed: true` (its first answer said `false`); the same key with another request is 409 `idempotency_conflict`; a new key on a used preview is `preview_consumed`.
- `ad-confirm`: The confirmation token of a preview is bound to the preview, its maker, the action and the target. The apply must return it: none is 428 `confirmation_required`, another is 409 `confirmation_invalid`. A token is used once, with its preview.
- `ad-audit-write`: Every change, and every read of one account's diagnostics or requests, writes one audit entry with it, naming the actor, the action, the kind of subject and its id, and the ids involved (the preview, the new owner), and never a value, a message or a credential. A refused attempt is not an entry; it belongs to the security log, which this contract does not define.
- `ad-audit-fail-closed`: An audit that is down refuses every change of every kind with 503 `unavailable`, retryable, state unchanged. It refuses `readAccountDiagnostics` and `readAccountRequests` the same way, showing nothing, and no other read; the deletion by time waits. When the audit is back the same request is accepted.
- `ad-audit-read`: The Instance Admin reads the audit of this contract in order, after a cursor, with a page of at most 100 entries (50 when `limit` is absent); a `limit` or a cursor that is not valid is 422 `invalid_value`; `next_after` is null on the last page. Reading the audit is not itself an entry. Nobody who is not an Instance Admin reads it.
- `ad-backup`: The backup state is whether backups are on, how often, when the last ran and how it ended, whether one is running, when the next is due, and whether the off-host credential is `set` or `unset`, never the credential. Starting a backup is direct and answers `requested`; one that is running is 409 `backup_running`. The schedule is the settings contract's.
- `ad-retention`: The retention in force is shown as configured and effective: the effective value of observations and of coverage is never above 365 days, whatever is configured. A disabled account's data is kept 30 days and a marker 30 days beyond the retention. Setting a retention is the settings contract's.
- `ad-recovery-key`: No route of this contract reads, stores, rotates, escrows or exports the join and recovery key, its passphrase or a copy, lists who holds it, or restores a backup. The owner alone holds it, wrapped, and exports by hand; a restore is the cold recovery of the join and recovery contract. The validator refuses a route or a field that names one.
- `ad-peer-node`: Each peer of the federation status names its `node_id`: the Backend instance of the inventory that is that peer, or null when the inventory holds no node for it. No two peers name the same node.
- `ad-fed-status`: The federation status lists every peer with its registry state, when it last converged, its authorization age, whether it is isolated (more than 3600 seconds without converging; 3600 itself is not), whether it issues grants and what it holds locally. A peer with no peers has an authorization age of 0 and is not isolated.
- `ad-isolated-accepts`: An isolated peer still accepts ingestion credentials and consent records until it holds the revocation or the withdrawal, and does not issue grants; the status says both. A retired peer accepts nothing.
- `ad-retired-data`: A retired peer's local data is `wiped` once it has been wiped after convergence and `awaiting_wipe` before. A retired peer that returned holding events nobody else has keeps its data (`kept`), and the status says the owner exports it by hand.
- `ad-broker-status`: The broker status lists each broker with its role, connectivity, health and how many devices it sees online, unknown and offline. It carries no credential and no device identity.
- `ad-proxy-status`: The Proxy status lists each Proxy with its connectivity, health, whether its tunnel is registered and how many routes it forwards. It carries no client address, payload, header or credential: the Proxy keeps none.
- `ad-agent-tokens`: An agent token of the access-tokens contract may call `readEvents`, `readAccountDiagnostics` and `readAccountRequests`, with the area `admin`, and no other operation of this contract, which take a browser session only. The token acts as its account, so every rule here holds for it, and a token without the area is 403 `forbidden`. A token that names a fleet is 403 `forbidden` too: the events and the accounts are the whole instance's and cannot be narrowed to a fleet.
- `ad-events`: `readEvents` answers the last log events of the core and of the Reader facade, oldest first, each with its time, service, level, logger, message and fields; optionally only those after a time, of one device, or of one request. Each service keeps a bounded number of its own events from info up, in memory only: `started_at` says since when it runs and `held_from` from when it still holds every event, so a gap is stated and never hidden. An event is a line the service wrote about its own work. It carries no message content, key or credential (a field with such a name is refused where the line is written), no traceback and no line of a library. A value that is not valid is 422 `invalid_value`.
- `ad-events-read-on`: `next_since` is the time both services have answered for in full. Sent as `since`, it gives every later event once: an event of one service that is later than the time the other has answered for waits for the next read. A page is at most 1000 events (200 when `limit` is absent), and one more when the two services wrote at the same time, which are never split.
- `ad-events-core-down`: While the core cannot answer, an Instance Admin with a browser session gets the events of the facade alone, with the core shown `unavailable` and `next_since` null. An agent token gets 503 `unavailable`, because only the core knows whether it names a fleet.
- `ad-account-diagnostics`: `readAccountDiagnostics` answers the records one account's app sent about itself (`submitDiagnostics` of the Reader API), in the order they were stored, after a cursor, at most 1000 a page (200 when `limit` is absent); optionally only those of one request, or whose own time is after a time. A record is content-free by its schema: a route template and never a path, a duration, a status, an error class, a request id and the app version. The core keeps them for 14 days, and none longer than their account. `next_after` is null on the last page. A value that is not valid is 422 `invalid_value`.
- `ad-account-requests`: `readAccountRequests` answers the access lines of one account's requests that the core and the Reader facade still hold, as `readEvents` answers events: in the same page, read on from in the same way, optionally of one request or after a time. An access line has the method, the route template, the status, the duration, the account and the request id, and no path, query, header or body. No line of another account, of no account, or of another logger is in it.
- `ad-account-reads`: Both reads name the account in `account_id`; an account that does not exist is 404 `not_found`, told only to a caller who may read. Each answered page is one audit entry, `diagnostics_read` or `requests_read`, with the account as its subject and no filter or record in it, written before the page is shown; a refused read writes none. While the core or its audit cannot answer, both are 503 `unavailable` for every caller, and the facade's own lines are not shown alone.
- `ad-federate`: The changes of accounts and fleets are events of the federation contract and are checked against its schemas: a role change is a `user` put, a disable a `revocation`, an enable a `lift`, an unassignment an `assignment` put with no user, a fleet a `membership` put and a `setting` put, a deletion by time a `user` tombstone and membership removals. No event carries a message, an address or a credential.

## Decisions

- `dc-placement` (contract author, following the settings contract). The settings contract placed here what it left out: creating a fleet, disabling and re-enabling an account, granting the Instance Admin role, public sources, and the nodes. Scoped invitations, audit of settings, and retention and backup settings are written there; this contract reads what is in force and adds the actions that are not settings. Rules: `ad-invitations`, `ad-fleet-create`, `ad-admin-role`, `ad-retention`.
- `dc-forbidden-before-the-id` (contract author). A caller who is not an Instance Admin is told 403 on every route, before the id is looked at. The settings contract makes the Deployment known to every account, so that an admin surface exists is no secret; what stays hidden is every id, and the same answer for an existing and a missing one keeps it so. Rules: `ad-admin-only`.
- `dc-no-route-to-content` (contract author, following the access model and the administrator experience). The boundary is structural and not a refusal: no route and no field can carry a message, a key or a credential, and a path or a field that could is refused by the validator, so adding one is a change the checks catch. Rules: `ad-no-content`, `ad-recovery-key`.
- `dc-oversight-is-three-keys` (the owner's answer of 2026-12-03, kept by the contract author). The fleet an Instance Admin sees here is the three keys of the settings contract and nothing more, whether or not the admin also owns a fleet. A fleet the admin owns is managed through the settings contract as an owner. Rules: `ad-fleet-oversight`, `ad-no-fleet-role`.
- `dc-one-confirmation` (contract author, the most conservative reading of "destructive actions: explicit confirmation"). Every action that cannot be undone, or that interrupts or locks out someone, takes one preview and one confirmation token: disabling an account, granting or revoking the Instance Admin role, retiring a source, restarting a node, rotating a credential, removing a node. A reversible action (enable, pause, resume, drain, resume a node, start a backup) is direct. Rules: `ad-direct`, `ad-confirm`.
- `dc-sole-owner` (contract author). Disabling the only enabled owner of a fleet is refused and not worked around: the fleet would have an owner who cannot act. Ownership is transferred first, with the settings contract's transfer. A disabled co-owner stays an owner on record until the deletion by time. Rules: `ad-disable`.
- `dc-disable-keeps-data` (the administrator experience and security documents, "recoverable retention 30 days then delete"). A disabled account keeps its data for the fixed period, which is the read-only key of the settings contract, and enabling it again restores its sign-in and not its device assignments, which were handed back to the fleet. Rules: `ad-disable`, `ad-enable`, `ad-purge`.
- `dc-self-target` (contract author). An Instance Admin never disables themselves: another administrator does it, so that the Deployment is never left to someone locking themselves out. Revoking one's own role is allowed unless it is the last. Rules: `ad-disable`, `ad-last-admin`.
- `dc-admin-role-confirmed` (the settings contract, which left the grant of the role to this one). Granting and revoking the Instance Admin role are confirmed and audited like any destructive action, and never an invitation. The role carries no fleet principal and no access to any message. Rules: `ad-admin-role`, `ad-no-fleet-role`.
- `dc-self-owned-fleet` (the owner, 2026-12-03). An Instance Admin may create a fleet owned by themselves only when theirs is the only enabled account of the Deployment, which is the first fleet of a single-site setup. With any other account present the owner is another account. Rules: `ad-fleet-create`.
- `dc-contact-dropped` (the owner's answer of 2026-12-02, applied to a source registered here). A contact is kept only when the source opted in, and is dropped, not refused, otherwise, so that a client that always sends one cannot make a source fail. Rules: `ad-source-contact`.
- `dc-node-kinds` (contract author). A Backend instance is retired by the federation contract and is neither removed nor given a new credential here, because its key is the instance key of the endpoint catalogue and its removal is a decision of the owner with a confirmation; the other kinds hold a transport credential, which this contract rotates and never shows. Rules: `ad-node-actions`, `ad-peer-retirement`, `ad-credential-write-only`.
- `dc-last-backend` (contract author). The last Backend instance in service cannot be drained. The check counts what an administrator set (in service), not what the instance reports, so that a node that is down does not make the check pass for the one that is up. Rules: `ad-last-backend`.
- `dc-one-revision` (contract author). The Admin API state has one revision, so that an apply can never act on a state the administrator did not see. The cost, that one administrator's change makes the preview of another stale, is accepted: administrators are few. What nodes, sources, peers and the backup report about themselves does not move it, and what changes outside this API is found by the guards that run again at the apply. Rules: `ad-stale`.
- `dc-audit-reads-not-audited` (contract author). A read of operational metadata is not an audit entry; the audit of this contract is of changes and of the two reads that follow one person (`dc-account-reads-audited`). A deployment that wants reads logged does it in its security log, which this contract does not define. Rules: `ad-audit-write`, `ad-audit-read`.
- `dc-account-reads-audited` (contract author, following the Issue that asked for the reads). What an Instance Admin reads of one account is written down, because it shows what one person did and when, though it holds no content. The account is a parameter and not a part of the path, so the rule that nothing is nested under an account stands. Rules: `ad-account-reads`, `ad-audit-write`.
- `dc-fail-closed-audit` (contract author, following the settings contract). A change that cannot be audited is not made, a deletion by time included. The cost is that an unavailable audit stops administration; the alternative is a change nobody can account for. Rules: `ad-audit-fail-closed`, `ad-purge`.
- `dc-fields-for-clients` (contract author, from the gaps a Reader client met building on draft.1). Draft.2 adds what a client needs to show the Admin API without guessing: null for a time never reported, a stated reason for a Backend instance without a credential, the node of a peer, the kinds of node an action applies to, a replay told apart from a first answer, and the id of an action. Each is a field the Backend already knows; none widens what an Instance Admin may read or do. Rules: `ad-health`, `ad-nodes`, `ad-node-actions`, `ad-idempotent`, `ad-action-id`, `ad-peer-node`.
- `dc-status-is-derived` (contract author). The three status reads and the inventory are what the Backend knows, stated with its own unknown and stale states and no more: they show no credential, address of a client, device identity or message. Rules: `ad-health`, `ad-fed-status`, `ad-broker-status`, `ad-proxy-status`.
- `dc-no-restore` (the join and recovery contract). There is no restore route. A restore from a backup is the cold recovery, which needs the key and passphrase of the one holder; an Admin API that could start one would be a way round the key being held by the owner alone. Rules: `ad-recovery-key`, `ad-backup`.

## Residual risks

- The log events are free text written by the services. That none of them carries message content, a key or a credential is a rule of the code that writes them, with fields refused by name; no schema can prove it of a message.
- The lines of one account's requests can also be read, among all others, through `readEvents`, by the same Instance Admin and without an audit entry.
- The log events are lost when a service restarts, and only one process of each service answers.
- The Admin API state has one revision, so one administrator's change makes every other outstanding preview stale. That is a cost accepted for an apply that can never act on a state the administrator did not see.
- A disabled account is revoked at the peer that applies the disable at once and at the others when they converge; a peer isolated for more than an hour still honours ingestion credentials and consent (the owner's answer) and an offline Reader holds a lease of up to 7 days. The status shows which peers are isolated, and nothing here shortens that.
- A disabled co-owner of a fleet stays an owner on record until its data is deleted, so the fleet's owner list shows an account that cannot act. The fleet always keeps one enabled owner.
- A read of operational metadata is not audited, except of one account's diagnostics and requests: an Instance Admin who lists every account address leaves no entry here. The list is of addresses and counts, not content.
- The Admin API cannot read a private message, but an operator who controls the running Backend and its storage is not cryptographically blind. This contract states the boundary of the API and claims no more.
- A restart or a credential rotation is answered `requested` or applied without this contract knowing that the node came back: a rotation invalidates the old credential at once, so a node that has not been given the new one is offline until it is. How the node is given it is not specified.
- The check that the last Backend instance in service is not drained counts what an administrator set, so draining the only healthy instance while a down one is marked in service is allowed.
- A confirmation token proves that the preview was shown to its maker and that the apply is the preview's, not that a person read it.
- A source registered with a contact the source did not mean to opt in to is silently dropped, so a client cannot tell from the answer except by the contact being absent.

## Not established

- Anything about a real Backend, node, broker, Proxy or database: the reference has none of them. A node's report, a backup's end and a peer's convergence are steps of a case.
- The sign-in flow that accepts a Deployment invitation and creates the account, the session store, and how sessions end at an unreachable peer.
- How a rotated credential reaches its node, and how a node confirms a restart: the contract states `requested` and a later state of the node, and the cases show the later state as a step.
- The shape of a source's ingestion credential and its minting, which the coverage ingestion contract leaves open; a source here is its name, state and health.
- Two peers: the cases replay one reference. A change made at one peer reaching another is the federation contract's and is checked here only as the events it makes.
- The numeric values: the preview lifetime, the stale thresholds of a node (900 seconds) and a source (3600 seconds) and the page sizes are draft values, not decisions.
- Rate limits, and the retention of the audit itself. An agent token over its own limit is answered as the Reader API answers it on any route: 429 `rate_limited`.
- The cases replay one reference; no second implementation has run them, except the cases of `readEvents`, which the Reader facade's tests replay.

## Open choices for the owner

None.

## Decided

The owner's answers, quoted, and what each does here.

| Question | Answer | Date | By | Effect |
| --- | --- | --- | --- | --- |
| May an Instance Admin who is not a Fleet Owner read the non-secret settings of a fleet, for oversight? | "Name, owners, sharing only" | 2026-12-03 | the owner | An Instance Admin who is not a Fleet Owner reads the name, the owners and the sharing state of a fleet, and nothing else; the fleet answers here carry exactly those three fields and the Admin API writes none of them. |
| How long is data retained, and how long are markers kept? | "365 days, markers 30 days beyond" | 2026-12-02 | the owner | The effective retention of observations and of coverage is never above 365 days; a marker (a tombstone or the retirement of a source) is kept for the retention and 30 days more. The retention read and the retirement of a source use both. |
| May a contact field be kept with a record without the source opting in? | "Dropped unless opted in" | 2026-12-02 | the owner | A source registered here keeps a contact only when it opted in; otherwise the contact is dropped. |
| What becomes of a retired peer's local data? | "Wipe after convergence" | 2026-12-02 | the owner | The federation status shows a retired peer's data as `awaiting_wipe` until it has been wiped once its state converged on the remaining peers, and then `wiped`. |
| Should a peer that has been isolated from every other peer for more than 3600 seconds also refuse ingestion credentials and consent records? | "No, keep accepting" | 2026-12-03 | the owner | The federation status says an isolated peer still accepts ingestion and does not issue grants. |
| When a peer was retired while it could not be reached and later returns holding events no remaining peer has seen, may anyone wipe it anyway? | "No, keep its data" | 2026-12-03 | the owner | The federation status shows such a peer's data as `kept` and says the owner exports it by hand. |
| May an Instance Admin create a fleet and name themselves its owner? | "Only if sole account" | 2026-12-03 | the owner | Decided by the owner, 2026-12-03: an Instance Admin may name themselves the owner of a new fleet only when theirs is the only enabled account of the Deployment; otherwise `self_grant`. |
| When a disabled account is deleted after its retention, what of its messages is deleted? | "Delete own copies only" | 2026-12-03 | the owner | Decided by the owner, 2026-12-03: only that account's own copies of its messages are removed; other people's copies and the observations stay, under their own retention of at most 365 days. |
| Who must hold the recovery key, and how many copies exist? | "You alone, wrapped" | 2026-12-03 | the owner | No route or field of this contract reads, stores, rotates or exports the recovery key or its passphrase, or restores a backup. |

## How an implementation replays the cases

`admin-api-reference.mjs` is the reference model: the gate every route passes, the views of accounts, fleets, sources, nodes and peers, the actions with their guards, the preview and apply, the audit, the federation events and the deletion by time, over a synthetic world of users, fleets, devices, messages, sources, nodes, peers and a counter of seconds. `validate-admin-api.mjs` replays every case against it. A case step is a `call` of one operation by its operation id as an actor (`null` is no session), a `route` that is not in the contract, a `tick` of the clock, a `sweep` of the deletion by time, a `world` change (a node reports, a source is seen, the audit goes down) or a `peek` at the events, the audit, the messages or the devices. A `call` or a `route` ends in an `expect`: a status, an error code and a body that must be contained in the answer. An implementation writes an adapter that makes each step against itself and compares in the same way.
