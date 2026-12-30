// Generates README.md from profile.json and the case files. Run by gen-admin-api.mjs.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DIR, emit, readJson } from './common.mjs';

const P = readJson('profile.json');
const counts = Object.fromEntries(readdirSync(join(DIR, 'cases')).filter((f) => f.endsWith('.json') && !['cases.schema.json', 'world.json'].includes(f)).map((f) => [f, readJson(`cases/${f}`).cases.length]));
const total = Object.values(counts).reduce((a, b) => a + b, 0);
const nInvalid = Object.keys(readJson('fixtures/examples.json').invalid).length;
const fixtureNames = readdirSync(join(DIR, 'fixtures')).filter((f) => f.endsWith('.json') && f !== 'examples.json').sort();
const list = (a) => a.map((x) => `\`${x}\``).join(', ');
const rules = P.rules.map((r) => `- \`${r.id}\`: ${r.text}`).join('\n');
const decisions = P.decisions.map((d) => `- \`${d.id}\` (${d.by}). ${d.decision} Rules: ${d.rules.map((r) => `\`${r}\``).join(', ')}.`).join('\n');
const risks = P.residual_risks.map((r) => `- ${r}`).join('\n');
const needs = P.needs_from_other_contracts.map((n) => `- **${n.contract}:** ${n.need}`).join('\n');
const notEst = P.not_established.map((n) => `- ${n}`).join('\n');
const unchanged = Object.entries(P.unchanged).map(([k, v]) => `- **${k.replaceAll('_', ' ')}:** ${v}`).join('\n');
const decidedRows = P.decided.map((d) => `| ${d.question} | "${d.answer}" | ${d.date} | ${d.by === 'owner' ? 'the owner' : 'the coder, not the owner'} | ${d.effect} |`).join('\n');
const open = P.open_choices.map((o) => `| ${o.question} | ${o.options.map((x, i) => `${i + 1}. ${x}`).join('<br>')} | ${o.recommendation} |`).join('\n');
const actionRows = Object.entries(P.actions).map(([name, a]) => `| \`${name}\` | ${a.target} | ${a.destructive ? 'previewed, confirmed' : 'direct'} | \`${a.audit}\` | ${(P.node_action_kinds[name] ?? []).join(', ') || ''} |`).join('\n');
const routeRows = P.routes.map(([m, p]) => `| ${m} | \`${p}\` |`).join('\n');
const errs = Object.entries(P.errors).map(([k, v]) => `\`${k}\` ${v}`).join(', ');
const p = P.parameters;

const md = `# Admin API contract v1 (draft)

What an Instance Admin does to the Deployment itself: the accounts, the oversight of fleets without touching them, public observation sources, the infrastructure inventory and its node actions, the audit of those changes, the backup and retention state, and the status of federation, brokers and the Proxy. It is operational authority and not access to anyone's private messages or keys.

**Draft; target, not built, with three exceptions:** the Reader facade serves \`readEvents\`, \`readAccountDiagnostics\` and \`readAccountRequests\`, with the core behind it. No Backend implements the rest. The cases are synthetic and run against a reference model of the authorization, action, audit and status rules, never a real Backend, node or database. Version \`${P.version}\`. The ids, addresses and texts in the cases are made up.

It builds on the [settings and fleet scopes contract](../../settings-scopes/v1/README.md) and does not restate it: the one principal every route needs is its \`${P.principal}\`, and the three keys of a fleet an Instance Admin reads without owning it are its three keys. It grants no permission the [roles and permissions](../../../docs/ROLES_AND_PERMISSIONS.md), [access model](../../../docs/ACCESS_MODEL.md), [security](../../../docs/SECURITY_AND_PRIVACY.md) and [administrator experience](../../../docs/ADMIN_EXPERIENCE.md) documents do not grant, and the cases assert each refusal they imply: a Fleet Owner who is not an Instance Admin reaches no route, an Instance Admin without a fleet grant touches no fleet, and no route, field or answer carries a private message.

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`openapi.yaml\` | The ${P.routes.length} operations, their requests and answers, and the error codes. |
| \`profile.json\` | The contract as data: the actions, the routes, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established and the open choices. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/audit-entry.schema.json\` | An audit entry: ids, never a value, a message or a credential. |
| \`fixtures/examples.json\` | A golden audit entry, one made by the system, and ${nInvalid} documents the schema must refuse. |
${fixtureNames.map((f) => `| \`fixtures/${f}\` | An answer the cases produce, validated against the schema of the operation that returns it. |`).join('\n')}
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
| \`cases/world.json\` | The synthetic world every case starts from. |
| \`cases/access.json\` | ${counts['access.json']} cases: who reaches an admin route, what an Instance Admin sees of a fleet, no message content, unknown routes, authorization at every request. |
| \`cases/accounts.json\` | ${counts['accounts.json']} cases: the account list, disabling with retention, enabling, the deletion by time, granting and revoking the Instance Admin role, the last administrator. |
| \`cases/fleets.json\` | ${counts['fleets.json']} cases: creating a fleet for an owner, idempotency, the owner rules, the audit that is down. |
| \`cases/sources.json\` | ${counts['sources.json']} cases: registering a source, its contact, health, pausing, resuming and retiring it. |
| \`cases/infra.json\` | ${counts['infra.json']} cases: the inventory and health, draining, restarting, rotating a credential, removing a node, the last Backend instance, the peer that is retired elsewhere. |
| \`cases/status.json\` | ${counts['status.json']} cases: federation status with isolation and retired peers, broker status, Proxy status. |
| \`cases/actions.json\` | ${counts['actions.json']} cases: direct and previewed actions, the order of the checks, expiry, stale previews, the token, idempotency, fail-closed audit, capabilities. |
| \`cases/audit.json\` | ${counts['audit.json']} cases: what is audited, paging, invalid cursors, reads that are not entries. |
| \`cases/events.json\` | ${counts['events.json']} cases: the last log events of the core and the facade, filters, reading on, a core that cannot answer, agent tokens. |
| \`cases/diagnostics.json\` | ${counts['diagnostics.json']} cases: one account's diagnostics records and requests, filters, paging, who may read, the audit of each read. |
| \`cases/backup.json\` | ${counts['backup.json']} cases: the backup state and a run, the retention in force, no route to the recovery key. |

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one against \`admin-api-reference.mjs\`. \`node scripts/gen-admin-api.mjs --check\` fails when the generated files differ from what the sources produce, and \`node scripts/mutation-admin-api.mjs\` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## Terms

- **Instance Admin:** an account that holds the \`${P.principal}\` principal of the settings contract. It holds no fleet principal (\`ad-no-fleet-role\`): an account that is also a Fleet Owner is checked against each separately, and here only as an Instance Admin.
- **Action:** one of the ${Object.keys(P.actions).length} named changes in the table below, on an account, a source, a node or the backup. A **destructive** action is previewed and then applied with a confirmation token; the others are direct.
- **Admin revision:** one counter of everything this API changes; what a node, a source, a peer or the backup reports about itself does not move it. A preview records it; an apply with another is \`stale_preview\` (\`ad-stale\`).
- **Preview and apply:** the preview checks the action and writes nothing; the apply names it, returns its token and does it once.

## Who may call, and what an Instance Admin sees of a fleet

Every route needs the \`${P.principal}\` principal and nothing else (\`ad-admin-only\`). An account that is not an Instance Admin, whatever else it is, is answered \`forbidden\` on every route before any id is looked at, so an id that exists and one that does not are answered alike; no session is \`unauthenticated\` (\`ad-session\`). Authorization is evaluated at every request and again at the apply (\`ad-revoke-now\`).

A fleet is shown as its id, ${list(P.admin_fleet_read.map((k) => P.fleet_fields[k]))}: the three keys the settings contract lets an Instance Admin who is not its owner read, and no more (\`ad-fleet-oversight\`). The Admin API creates a fleet for an owner (\`ad-fleet-create\`) and never changes one; no route reaches a device, a member, a setting, an observation or a message. There is no route to a message, an identity key, a conversation or a contact, and no schema has a field that could hold one or hold a credential: the validator refuses a schema or a route that grows one (\`ad-no-content\`, \`ad-recovery-key\`).

## Routes

Under \`/api/admin/v1\`. A path that is not one of these is \`not_found\` whoever asks; one of these with another method is \`method_not_allowed\` (\`ad-route\`). Nothing replaces or deletes.

| Method | Path |
| --- | --- |
${routeRows}

## Accounts and invitations

\`listAccounts\` and \`getAccount\` show the login address, whether the account is active or disabled, whether it holds the Instance Admin role, the ids of the fleets it owns and how many devices are assigned to it (\`ad-accounts\`). A Deployment account is invited, listed and revoked by the settings contract's invitation operations; this contract has none (\`ad-invitations\`).

**Disabling** is destructive (\`ad-disable\`): the preview shows that the sessions end at once, which devices are unassigned and how many days the data is kept (${p.disabled_account_days}); the apply revokes the account, unassigns its devices and keeps its data recoverably. Never one's own account, never one already disabled, never the only enabled owner of a fleet. **Enabling** inside the retention restores sign-in and not the devices (\`ad-enable\`); when the retention ends the data is deleted by time, by the system, and not while the audit is down (\`ad-purge\`). **The Instance Admin role** is granted and revoked by preview and confirmation and by nothing else, and the Deployment keeps one enabled administrator (\`ad-admin-role\`, \`ad-last-admin\`).

## Public sources

A source has a unique name, starts active and is \`unknown\` until it is seen (\`ad-sources\`). A contact is kept only when the source opted in and is dropped otherwise (\`ad-source-contact\`). Pausing and resuming are direct; retiring is previewed and confirmed and keeps a marker for the effective coverage retention (never above ${p.retention_max_days} days) and ${p.marker_days} days more (\`ad-source-states\`, \`ad-source-retire\`). No source action changes a fleet's sharing.

## Infrastructure

The inventory lists every node with its health stated as \`ok\`, \`stale\`, \`down\` or \`unknown\` (\`ad-health\`, \`ad-nodes\`): a connected node is stale after ${p.node_stale_after_s} seconds without a report, an active source after ${p.source_stale_after_s}. A credential is shown as set or unset and when it was rotated, never its value (\`ad-credential-write-only\`). Node actions are the table below (\`ad-node-actions\`): the kinds an action applies to are checked, a restart and a rotation need a connected node, the last Backend instance in service is not drained (\`ad-last-backend\`), and a Backend instance is not removed here but retired by the federation contract (\`ad-peer-retirement\`).

## Actions

| Action | Acts on | Preview and token | Audit entry | Node kinds |
| --- | --- | --- | --- | --- |
${actionRows}

A destructive action run directly is \`preview_required\`; a direct one previewed is \`not_destructive\` (\`ad-direct\`). \`previewAction\` writes nothing (\`ad-preview\`) and answers what it would do, the admin revision, an expiry of ${p.preview_ttl_s} seconds and a token bound to the preview, its maker, the action and the target (\`ad-confirm\`). \`applyAction\` checks in this order: session, the Instance Admin principal, the key, that the preview is the caller's, a replay, used, expired, stale, the token, the guards of the action again against the state found now, the audit (\`ad-order\`, \`ad-apply\`, \`ad-expiry\`, \`ad-stale\`, \`ad-idempotent\`). A creation or a direct action needs an \`Idempotency-Key\` too.

## Audit

Every change writes one entry with it, naming the actor (\`system\` for the deletion by time), the action, the kind of subject, its id and the ids involved, and never a value, a message or a credential; a refused attempt and a read are not entries (\`ad-audit-write\`). If the entry cannot be written the change is not made: \`unavailable\`, retryable, state unchanged, for every kind of change, the deletion by time included, and no read is refused (\`ad-audit-fail-closed\`). \`readAudit\` reads in order after a cursor, ${p.page_default} entries by default and at most ${p.page_max} (\`ad-audit-read\`).

## Backup, retention and status

\`getBackup\` is the schedule, the last run, whether one is running, the next due time and whether the off-host credential is set (\`ad-backup\`); the schedule is written by the settings contract and a run is the direct action \`backup.run\`. \`getRetention\` shows the configured and the effective retention (never above ${p.retention_max_days} days), ${p.disabled_account_days} days for a disabled account's data and ${p.marker_days} days for a marker beyond the retention (\`ad-retention\`). There is no restore and no route to the recovery key: the owner alone holds it, wrapped, and exports by hand (\`ad-recovery-key\`).

\`getFederationStatus\` lists each peer: its state, its authorization age and whether it is isolated (more than ${p.isolated_after_s} seconds; \`ad-fed-status\`), that an isolated peer still accepts ingestion credentials and consent and issues no grants (\`ad-isolated-accepts\`), and a retired peer's local data as \`awaiting_wipe\`, \`wiped\`, or \`kept\` and exported by hand when it returned holding events nobody else has (\`ad-retired-data\`). \`getBrokerStatus\` and \`getProxyStatus\` show the brokers' devices online, unknown and offline and the Proxy's tunnel and routes, with no credential, client address or payload (\`ad-broker-status\`, \`ad-proxy-status\`).

## Log events

\`readEvents\` shows an Instance Admin the last log events of the core and the Reader facade in one list, for one device, one request or since a time (\`ad-events\`). It is held in memory and bounded; each service says since when it runs and from when it holds every event. \`next_since\` is where to read on from (\`ad-events-read-on\`), at most ${p.events_max} events a page and ${p.events_default} by default. While the core cannot answer, a browser session sees the facade's events alone (\`ad-events-core-down\`). An agent token may call it with the area \`${P.agent_token_areas.readEvents}\` and no fleet (\`ad-agent-tokens\`).

## One account's diagnostics and requests

To find out why the app is slow or failing for one person, an Instance Admin reads what that person's app reported (\`readAccountDiagnostics\`, \`ad-account-diagnostics\`: the records of the last ${p.diagnostics_days} days) and the access lines of their requests (\`readAccountRequests\`, \`ad-account-requests\`: what the two services still hold in memory). The same request id is in both, so a slow request can be followed from the app to the core. Neither holds message content, a filled path, a query or a credential.

Each page read is written to the audit before it is shown (\`ad-account-reads\`). An agent token may call both, as it may \`readEvents\`.

## Federation

The changes of accounts and fleets are events of the federation contract's kinds, checked against its schemas: a role change a \`user\` put, a disable a \`revocation\`, an enable a \`lift\`, an unassignment an \`assignment\` put, a fleet a \`membership\` and a \`setting\` put, the deletion by time a \`user\` tombstone and membership removals (\`ad-federate\`). Public sources are not yet a federated kind (see the needs below).

## Errors

${errs}. The body is the Reader API's: \`{code, message, request_id, retryable}\`; only \`unavailable\` is retryable.

## What stays unchanged

${unchanged}

## Needs from other contracts

${needs}

## Rules

${rules}

## Decisions

${decisions}

## Residual risks

${risks}

## Not established

${notEst}

## Open choices for the owner

${P.open_choices.length ? `One question has not been answered. It is drafted to the narrower option, so that nothing here widens a power, and is queued for the owner.\n\n| Question | Options | Recommendation |\n| --- | --- | --- |\n${open}` : 'None.'}

## Decided

The owner's answers, quoted, and what each does here.

| Question | Answer | Date | By | Effect |
| --- | --- | --- | --- | --- |
${decidedRows}

## How an implementation replays the cases

\`admin-api-reference.mjs\` is the reference model: the gate every route passes, the views of accounts, fleets, sources, nodes and peers, the actions with their guards, the preview and apply, the audit, the federation events and the deletion by time, over a synthetic world of users, fleets, devices, messages, sources, nodes, peers and a counter of seconds. \`validate-admin-api.mjs\` replays every case against it. A case step is a \`call\` of one operation by its operation id as an actor (\`null\` is no session), a \`route\` that is not in the contract, a \`tick\` of the clock, a \`sweep\` of the deletion by time, a \`world\` change (a node reports, a source is seen, the audit goes down) or a \`peek\` at the events, the audit, the messages or the devices. A \`call\` or a \`route\` ends in an \`expect\`: a status, an error code and a body that must be contained in the answer. An implementation writes an adapter that makes each step against itself and compares in the same way.
`;
emit('README.md', md);
