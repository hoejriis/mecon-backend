// Generates README.md from profile.json and the case files. Run by gen-settings-scopes.mjs.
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
const decidedRows = P.decided.map((d) => `| ${d.question} | "${d.answer}" | ${d.by === 'owner' ? 'the owner' : 'the coder, not the owner'} | ${d.effect} |`).join('\n');
const open = P.open_choices.map((o) => `| ${o.question} | ${o.options.map((x, i) => `${i + 1}. ${x}`).join('<br>')} | ${o.recommendation} |`).join('\n');
const who = (l) => (l.length ? l.map((x) => x.replaceAll('_', ' ')).join(', ') : 'nobody');
const matrix = P.scopes.map((s) => {
  const rows = P.catalogue.filter((c) => c.scope === s).map((c) => `| \`${c.key}\` | ${c.secret ? 'secret' : c.type} | ${c.class} | ${who(c.read)} | ${who(c.write)} | ${c.confirm === 'never' ? '' : c.confirm} | ${c.held_on_device ? 'device job' : 'Backend'} |`);
  return `### ${s}\n\n| Key | Type | Class | Read by | Written by | Confirmed when | Held on |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}`;
}).join('\n\n');
const errs = Object.entries(P.errors).map(([k, v]) => `\`${k}\` ${v}`).join(', ');

const md = `# Settings and fleet scopes contract v1 (draft)

The one shared rule for who may read and who may write the settings of each scope: a user, an installation, a device connected directly to the Reader, a fleet, the Deployment and an infrastructure node. It also states how a change is previewed and applied, how a destructive change is confirmed, how a secret is written and never read, how invitations and owner operations are scoped, what is audited and how a client discovers what it may do. It is the fleet-and-admin contract beside the [Reader API](../../reader-api/v1/openapi.yaml), which remains the Device User's contract.

**Draft, implemented in part, not deployed.** The public core serves \`previewChanges\` and \`applyChanges\` on the scope \`deployment\`, for the retention keys only (see its [route table](../../../core/README.md#routes)); the rest is a target, not built. The cases are synthetic and run against a reference model of the authorization, preview and apply rules, never a real Backend, device or database. Version \`${P.version}\`. The ids in the cases are made up.

It grants no permission the [roles and permissions](../../../docs/ROLES_AND_PERMISSIONS.md) and [access model](../../../docs/ACCESS_MODEL.md) documents do not grant. The catalogue below is their reading, key by key, and the cases assert each refusal it implies: an outsider, a Device User writing a fleet's settings, the owner of another fleet, an Instance Admin who does not own the fleet, a field outside the allowlist, a secret read back, an apply of a stale preview, a destructive change without its confirmation and a field the device does not support.

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`openapi.yaml\` | The ${14} operations, their requests and answers, and the error codes. |
| \`profile.json\` | The contract as data: the catalogue, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established and the open choices. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/audit-entry.schema.json\` | An audit entry: key names and ids, never a value. |
| \`schemas/setting-entity.schema.json\` | A setting as the federation of application state carries it. |
| \`fixtures/examples.json\` | A golden audit entry, three setting entities and ${nInvalid} documents the two schemas must refuse. |
${fixtureNames.map((f) => `| \`fixtures/${f}\` | An answer the cases produce, validated against the schema of the operation that returns it. |`).join('\n')}
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
| \`cases/world.json\` | The synthetic world every case starts from. |
| \`cases/access.json\` | ${counts['access.json']} cases: who reads which scope, who is refused and how. |
| \`cases/write.json\` | ${counts['write.json']} cases: direct writes, versions, resets, validation, the allowlist. |
| \`cases/device.json\` | ${counts['device.json']} cases: the personal and managed fields of a device, preview and apply, a stale preview, expiry, idempotency, the unsupported state. |
| \`cases/confirm.json\` | ${counts['confirm.json']} cases: destructive changes, retention, sharing, backup, the confirmation token. |
| \`cases/secrets.json\` | ${counts['secrets.json']} cases: provisioning, status, the refused read-back, devices, infrastructure. |
| \`cases/people.json\` | ${counts['people.json']} cases: scoped invitations, co-owners, the last owner, transfers, self grants. |
| \`cases/audit.json\` | ${counts['audit.json']} cases: what is audited, who reads it, an audit that is down. |
| \`cases/discovery.json\` | ${counts['discovery.json']} cases: capability discovery. |
| \`cases/peers.json\` | ${counts['peers.json']} cases: two peers, a put received from the other, concurrent writes and the conflict entry, the peer that owns a device job. |

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one against \`settings-scopes-reference.mjs\`. \`node scripts/gen-settings-scopes.mjs --check\` fails when the generated files differ from what the sources produce, and \`node scripts/mutation-settings-scopes.mjs\` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## Terms

- **Scope and subject:** a scope is one of ${list(P.scopes)}. A subject is the thing the scope's settings belong to: a user, an installation, a device, a fleet, the Deployment or an infrastructure node, named by an ASCII id.
- **Principal:** what a caller is toward a subject. ${list(P.principals)}. A role is never a principal by itself: an Instance Admin holds \`instance_admin\` and no fleet principal, a Fleet Owner holds \`fleet_owner\` for the fleets they own, and an account that is both holds both (\`ss-composable\`). \`assigned_user_connected\` is the assigned user who also holds the device's direct connection.
- **Relation:** whether a caller may know that a subject exists. A caller with a relation and no permission is told \`forbidden\`; a caller with none is told \`not_found\`, the answer for a subject that does not exist (\`ss-hide\`).
- **Catalogue:** the allowlist of keys of each scope, with their type, who reads, who writes and when a change is confirmed. A key that is not in it is \`field_not_allowed\` (\`ss-allowlist\`).
- **Subject revision:** a counter that changes whenever the state of the subject changes. A preview records it (\`ss-stale\`).

## Who may read and write what

The tables are the catalogue of \`profile.json\`. "Confirmed when" names the change that needs the token of its preview: \`always\`, \`decrease\` (the value falls) and \`to_false\`.

| Scope | Read | Written | Not allowed |
| --- | --- | --- | --- |
| user | the user | the user | an Instance Admin, a Fleet Owner, anyone else |
| application | the user whose installation it is | the same user | everyone else, an Instance Admin included |
| device | its assigned user, the owners of its fleet | personal keys: the assigned user who holds the direct connection, the owners; managed keys: the owners | a member who is not assigned, whoever merely holds the connection, an Instance Admin who does not own the fleet |
| fleet | its owners (every co-owner equally) | its owners | members, an Instance Admin who does not own it, the owner of another fleet |
| deployment | an Instance Admin | an Instance Admin | everyone else |
| infrastructure | an Instance Admin: all keys; an owner of a fleet the node serves: its summary | an Instance Admin | owners (writes), everyone else |

${matrix}

## Preview and apply

A device field is written by a **preview** and an **apply**; so is every key that needs confirmation, and a Fleet Owner may preview any Backend-held key too.

1. \`previewChanges\` takes the changes of one subject and writes nothing (\`ss-preview\`). For each change it answers the value before, the value after, the effect (\`set\`, \`reset\`, \`unchanged\`), whether it needs confirmation and how it is delivered (\`backend\` or \`device_job\`). It names the subject revision, an expiry (${P.parameters.preview_ttl_s} seconds, a draft value) and, when any change needs confirmation, a \`confirm_token\`. One change refused refuses the set and makes no preview.
2. \`applyChanges\` names the preview and carries an \`Idempotency-Key\` and, when the preview has one, its token (\`ss-apply\`, \`ss-idempotent\`, \`ss-confirm\`). It re-checks the caller's authorization and the device's capability as they are now, and refuses when the preview is used, expired or stale, in the order of \`ss-order\`. A device field is answered \`queued\` with a job id; what the device confirmed is shown later as \`acknowledged\`, and the acknowledgement changes the subject revision (\`ss-job\`).

\`writeSetting\` is the short path for one Backend-held value that never needs confirmation: a put against \`expected_version\` (\`ss-direct\`, \`ss-version\`). A reset is a put with the default and \`removed\`, never a deletion.

## Secrets

A secret is set, replaced or cleared by \`provisionSecret\` and by nothing else (\`ss-secret-op\`). It is read back as \`set\` or \`unset\` and when it was set, never as a value, even by the one who set it: \`reveal=true\` is \`secret_not_readable\` (\`ss-secret-write-only\`). The value is in no read, preview, audit entry, event, job or error; the validator plants three secret literals and fails a case when one appears in anything a case can see.

## Invitations and owners

- \`createInvitation\`, \`listInvitations\`, \`acceptInvitation\`, \`revokeInvitation\` (\`ss-invite-scope\`, \`ss-invite-roles\`, \`ss-invite-state\`). A \`deployment_account\` invitation is an Instance Admin's, for an account that does not exist yet, and is accepted by the sign-in flow, which this contract does not specify. A \`fleet_membership\` invitation is an owner's, for an account that exists. Neither grants more than the Device User role. A person invited by address who accepts gets a Device User account holding that one fleet membership, which the Instance Admin lists and may disable like any account (\`ss-invite-account\`). A Fleet Owner holds at most 20 pending invitations to people with no account and creates at most 50 in a rolling day, and over either the answer is 429 \`invitation_limit\`, with \`Retry-After\` for the day (\`ss-invite-limits\`); an operator may lower the limits and never raise them.
- **Co-owners are not enabled in this version** (\`ss-coowner-flag\`). The \`co_owner\` invitation and \`removeFleetOwner\` are defined, tested with the feature on and answer \`not_enabled\` with a reason otherwise; the capabilities say which. \`transferFleetOwnership\` is available.
- **The last owner cannot be removed** (\`ss-last-owner\`); an owner removal and a transfer are previewed with \`dry_run\` and then executed with the preview and its token (\`ss-owner-confirm\`); nobody gives themselves a fleet (\`ss-no-self-grant\`).

## Audit

Every applied write, provisioning, invitation step and owner operation is one audit entry written with the write; if it cannot be written the write is not made (\`ss-audit-write\`, \`ss-audit-fail-closed\`). Entries carry key names and ids, never a value. Who reads which audit is \`ss-audit-read\`; a refused attempt is not an entry (\`ss-audit-refused\`).

## Capability discovery and the unsupported state

\`getCapabilities\` lists the subjects the caller has a standing in, whether they may read and write them, and the features with their state (\`available\` or \`not_enabled\` with a reason). With a subject it lists its keys with \`read\`, \`write\` and \`availability\`. A key a device does not advertise is \`unsupported\` in the read and in the capabilities and is \`unsupported\` (501) when written: no control is shown for it and no write is made blindly (\`ss-unsupported\`).

## Federation

A peer that receives a put changes the state of its subject like a local write (\`ss-peer-receive\`). Every put carries its stamp and \`based_on\`, and two writes against one version at two peers can both pass, which is a residual risk that the contract makes visible and does not prevent (\`ss-version-peers\`, \`ss-conflict-visible\`). A device job belongs to the peer that accepted the apply (\`ss-job-owner\`) and expires after 7 days if it was never delivered (\`ss-job-expiry\`). A setting's stamp is the federation stamp of its event, with no clock of its own, so the settings fold and the federation fold always choose the same winner.

Every applied write of a non-secret key is one \`setting\` entity put, last writer wins, with the entity id \`<scope>/<subject_id>/<key>\`; a reset is a put with \`removed\` true and the default; a secret is carried as its state and the time it was set only (\`ss-federate\`, \`schemas/setting-entity.schema.json\`). Nothing is a tombstone, so a key can be set again.

## Errors

${errs}. The body is the Reader API's: \`{code, message, request_id, retryable}\`; only \`unavailable\` and \`invitation_limit\` are retryable, and the second carries \`Retry-After\` when it is the rolling day that is full.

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

${P.open_choices.length ? `One question has not been answered. It is drafted to the narrower option, so that nothing here widens an access, and is queued for the owner.\n\n| Question | Options | Recommendation |\n| --- | --- | --- |\n${open}` : 'None.'}

## Decided (2026-12-03)

The owner's answers, quoted, and one placement decision of the coder, marked as such, and what each does here.

| Question | Answer | By | Effect |
| --- | --- | --- | --- |
${decidedRows}

## How an implementation replays the cases

\`settings-scopes-reference.mjs\` is the reference model: the catalogue, the authorization rules, the preview and apply rules, the invitations and owner operations, the audit and the capability discovery, over a synthetic world of users, fleets, devices, installations and nodes with a counter of seconds. \`validate-settings-scopes.mjs\` replays every case against it. A case step names an actor and an operation and expects a status, an error code and a subset of the body; an implementation replays the same case files through an adapter that sends the request as that account and compares the answer. After every step the validator checks what must always hold: a fleet has an owner, and no secret literal is in the audit, an event, a preview, a job or an answer.
`;
emit('README.md', md);
