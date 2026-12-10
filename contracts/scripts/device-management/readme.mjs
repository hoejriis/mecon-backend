// Generates README.md from profile.json and the case files. Run by gen-device-management.mjs.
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
const matrix = P.operations.map((o) => `| \`${o.operation}\` | ${o.kind} | ${who(o.allow)} | ${o.capability ? `\`${o.capability}\`` : ''} |`).join('\n');
const errs = Object.entries(P.errors).map(([k, v]) => `\`${k}\` ${v}`).join(', ');
const moves = Object.entries(P.transitions).map(([k, v]) => `| \`${k}\` | ${list(v)} |`).join('\n');
const reasons = Object.entries(P.outcome_reasons).map(([k, v]) => `| \`${k}\` | ${list(v)} |`).join('\n');
const C = P.configuration;
const byRole = (d) => (!d.remote ? 'neither: USB console only' : d.roles.join(', '));
const catalogue = C.keys.map((d) => `| \`${d.key}\` | \`${d.kind}\` | ${d.type.replaceAll('_', ' ')} | ${d.range} | ${byRole(d)} | ${d.confirm ? 'yes' : 'no'} | ${d.source.replace(/^the public firmware, /, '')} |`).join('\n');
const kinds = C.kinds.map((d) => `| \`${d.kind}\` | \`${d.capability}\` | ${d.roles.join(', ')} | ${d.device_op.split(', ').map((x) => `\`${x}\``).join(', ')} |`).join('\n');

const md = `# Device Management API contract v1 (draft)

What a Fleet Owner or a Device User may ask of a device, as the caller sees it: enrolling a device and pairing a first Companion, assigning a device to a user and unassigning it, pushing a firmware update (over the air or by serial DFU), reading its health, its diagnostics and its log, reading and changing its configuration, rebooting it, moving it to another fleet, removing it from its fleet, revoking its credentials, reporting it lost, sending it a console line, following its live log, and finding out what a device can do. Every one of these is a job in the states of the [job lifecycle](../../job-lifecycle/v1/README.md), owned by the peer that accepted it, except a move, a removal, a revocation and a report of loss, which are done at the apply, and a live log, which is a subscription with a lease, and each is audited by ids. How the Backend then signs a command and delivers it to a device is the [device dispatch](../../device-dispatch/v1/README.md) contract, and how a held device is reached is the [connector hold](../../connector-hold/v1/README.md); this contract builds on them and changes neither.

**Draft, interface only; target, not built.** No Backend implements any of it. The cases are synthetic and run against a reference model of the authorization, preview, apply and job rules, never a real Backend, device or database. Version \`${P.version}\`. The ids in the cases are made up.

It grants no permission the [roles and permissions](../../../docs/ROLES_AND_PERMISSIONS.md), [access model](../../../docs/ACCESS_MODEL.md) and [fleet owner](../../../docs/FLEET_OWNER_EXPERIENCE.md) documents do not grant, and it takes its permission model (who is a principal toward what, \`not_found\` against \`forbidden\`, preview and confirm, job ownership by the accepting peer, the seven-day job lifetime, write-time audit) from the settings and fleet scopes contract. The cases assert each refusal the allowlist implies: an outsider, a Device User acting on a device that is not assigned to them, the owner of another fleet, an Instance Admin who does not own the fleet starting an update, a release that is not published, a stale preview, a missing confirmation, a second peer delivering a job, an expired job, a move to a fleet the caller does not own, anything that would treat a device whose credentials are revoked as live, a console line to a device that does not list \`cli.run\`, and a live log for anyone but a Fleet Owner or past its lease.

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`openapi.yaml\` | The ${24} operations, their requests and answers, and the error codes. |
| \`profile.json\` | The contract as data: the allowlist, the job states and moves, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established and the open choices. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/audit-entry.schema.json\` | An audit entry: ids only, never a version, a name or anything a device reported. |
| \`fixtures/examples.json\` | Eight golden audit entries and ${nInvalid} documents the audit schemas must refuse. |
${fixtureNames.map((f) => `| \`fixtures/${f}\` | An answer the cases produce, validated against the schema of the operation that returns it. |`).join('\n')}
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
| \`cases/world.json\` | The synthetic world every case starts from. |
| \`cases/access.json\` | ${counts['access.json']} cases: sessions, hidden devices, the allowlist, the Device User on a device that is not theirs, co-owners, authority at the apply. |
| \`cases/enrol.json\` | ${counts['enrol.json']} cases: the enrolment of a Fleet Owner's own Companion and of a Device User's first, the account the enrolment names, the signed binding, the cable rule, the provisioning, the refusals, the device's own refusals, the signed read-back, expiry, the limit of five, cancelling, a Repeater and the abandon deadline. |
| \`cases/assign.json\` | ${counts['assign.json']} cases: assigning and unassigning, the confirmation token, idempotency, a stale and an expired preview, reassigning, an assignment at two peers. |
| \`cases/update.json\` | ${counts['update.json']} cases: who may start an update, the releases offered, the preview, published and compatible releases, the OTA and serial DFU runs to the device confirming the version, a device that does not, recovery, cancelling, one update at a time, an unsupported device, a queue that expires and a release catalogue that cannot be read. |
| \`cases/reads.json\` | ${counts['reads.json']} cases: health, diagnostics and log reads, the bounds, results and who reads them, idempotency, the open-read bound, expiry and late answers. |
| \`cases/jobs.json\` | ${counts['jobs.json']} cases: a caller's own jobs, the peer that owns a job, authority checked again before delivery, the abandon deadline, connection and route, an audit that is down and the job lifetime. |
| \`cases/discovery.json\` | ${counts['discovery.json']} cases: capability discovery and the unsupported state. |
| \`cases/audit.json\` | ${counts['audit.json']} cases: what an entry holds, who reads it, refusals that leave no entry. |
| \`cases/fleets.json\` | ${counts['fleets.json']} cases: the fleets a caller owns, an empty list for one who owns none, the order, the inventory of a fleet with what each device reported, its pages, its refusals and what it never carries. |
| \`cases/health.json\` | ${counts['health.json']} cases: a device with no health check, a first check, a check that is overdue (and one at the edge of its grace), the policy that sets the interval, a policy below the floor refused, a valid change by a preview and an apply, and presence: on Bluetooth, an unclean drop, an unknown reason and a return online. |
| \`cases/lifecycle.json\` | ${counts['lifecycle.json']} cases: a move between two fleets the caller owns, with the assignee kept or ended, its refusals (a destination not owned, a busy device) and its checks at the apply; a removal, a revocation and a report of loss, who may ask for each, what each ends, what a device whose credentials are revoked is refused, the confirmation, the replay, a stale preview, the audit of both fleets, and a revocation at one of two peers. |
| \`cases/config.json\` | ${counts['config.json']} cases: the configuration of a Companion and of a Repeater in its three states, who reads it, the preview of changes with each validity and its bounds, the apply with desired set at once and acknowledged only on the device's signed word, per-key refusals and unknown outcomes, stale, reused and another owner's previews, the region and power-saving kinds, the reboot confirmed only by the device's return, the position of a Companion, secrets and the audit. |
| \`cases/console.json\` | ${counts['console.json']} cases: a console line sent as one job to the device's signed result, unsupported until the device lists \`cli.run\`, who may send one, each check of the request in its order, the bounds of a line, the firmware's refusal by its privilege table, an unknown command, secrets removed from the reply (a PIN as a whole token), the answers that are ignored, the key, its replay and its conflict, one line at a time, the 600-second wait, a revoked device, the right checked at delivery, the audit down, and a line that carries a secret. |
| \`cases/offers.json\` | ${counts['offers.json']} cases: an offer made by a preview and an apply, its refusals as an assignment's (a device that has an assignee is unassigned first), its lifetime and the clock, one pending offer per device, a withdrawal by any owner and of a final offer, the offers read back, an accept with the assignment's effect and each of its refusals, a decline, the offers a lifecycle change withdraws, and the audit. |
| \`cases/contests.json\` | ${counts['contests.json']} cases: a device id that another key claims, the holder contested and refused what would send to it or act through it, the Instance Admin's list of open contests and its keeping or retiring one, a bound enrolment contested, and who may not |
| \`cases/logtail.json\` | ${counts['logtail.json']} cases: a live log subscribed, read and resumed, renewed and ended, who may subscribe and whose a subscription is, a device with no live log or out of reach, the lease and its renewal, what passes of a log line and what never does, the bounds, and its end by a revocation, a move, a lost right and with the audit down. |

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one against \`device-management-reference.mjs\`. \`node scripts/gen-device-management.mjs --check\` fails when the generated files differ from what the sources produce, and \`node scripts/mutation-device-management.mjs\` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## Terms

- **Principal:** what a caller is toward a device. ${list(P.principals)}. A role is never a principal by itself: an Instance Admin holds \`instance_admin\` and no operation, a Fleet Owner holds \`fleet_owner\` for the devices of the fleets they own, an account the device is assigned to holds \`assigned_user\`, and \`enrolee\` is the account an enrolment names. An account that is several holds each (\`dm-no-widen\`).
- **Relation:** whether a caller may know that a device exists. A caller with a relation and no permission is told \`forbidden\`; a caller with none is told \`not_found\`, the answer for a device that does not exist (\`dm-hide\`).
- **Device revision:** a counter that changes whenever the state of the device changes. A preview records it (\`dm-stale\`).
- **Job:** the record of one request that does something, with the states of the job lifecycle contract; the peer that accepted it owns it (\`dm-job-states\`, \`dm-job-owner\`).
- **Owner and member of a fleet:** an account the Backend records as one. A Backend that keeps no membership apart from assignment counts as members exactly the accounts assigned a device of the fleet (\`dm-members\`); \`owner_count\` counts the accounts recorded as owners, 1 where a fleet has a single owner.
- **Lifecycle:** whether a device's credentials are accepted: ${list(P.lifecycle.states)}. A removed device is in no fleet and no caller is told of it (\`dm-revoked\`).
- **Console line:** one line as typed in the Console, sent to the device as the firmware's signed \`cli.run\` and decided there by the firmware's own CLI privilege table (\`dm-console\`).
- **Live log subscription:** a Fleet Owner's subscription to a device's own log lines, with a lease of ${P.parameters.logtail_lease_s} seconds that the page renews; it is not a job (\`dm-logtail\`).
- **Direct connection:** the BLE or USB connection that a Reader holds to a device. It carries what the device says and what the Backend answers, and is never an authorization.

## Who may ask for what

The table is \`operations\` of \`profile.json\`, and it is the whole allowlist: an operation that is not in it does not exist, and a caller who holds none of its principals is refused. "Kind" is \`direct\` for a read of the Backend's own records, \`read\` for a read of the device (a job), \`change\` for a change that needs a preview and a confirmation, \`run\` for a console line, a job made at once with no preview, \`stream\` for a live subscription, and \`enrol\` for the two steps of an enrolment. A console line needs the device to list \`cli.run\`, as the capabilities show.

| Operation | Kind | Asked by | The device must advertise |
| --- | --- | --- | --- |
${matrix}

An Instance Admin who does not own the fleet is in none of the rows (\`dm-no-widen\`). A Device User reads the device assigned to them and asks for its health, and nothing else (\`dm-device-user\`); on a device of their fleet that is not theirs they are told \`forbidden\`. The owner decided on 2026-12-03 that no row is widened: only the Fleet Owner starts an update, a Device User's health is the only read of their device, and nothing widens without a new version (see Decided). The owner decided on 2026-12-06 that a revocation, a report of loss and a removal are any co-owner's, each previewed, confirmed and audited, and that an Instance Admin acts only through the Admin API's account disable (see Decided); a move is held to the same rule. The owner decided on 2026-12-06 that the Console sends any line as the firmware's signed \`cli.run\` under the firmware's own privilege table, and that the live log is the Fleet Owner's only (see Decided). The two reads of a fleet, \`fleets.list\` and \`fleet.inventory\`, are rows of the table like any other, and are not about one device, so the capabilities of a device do not list them.

## Enrolment and the first Companion

Enrolling a device puts it in a fleet and, for a Companion, gives it to one account. It takes three steps and a person holding the device, and a read to continue it:

1. \`createEnrolment\`: a Fleet Owner of the fleet opens an enrolment, for a Companion of the account that is to have it (their own by default) or for a Repeater (\`dm-enrol-open\`). The enrolment is a job, \`accepted\`, and lives 900 seconds unless asked for less, never more (\`dm-enrol-state\`). It is the opening owner's authority: if that owner no longer owns the fleet at the bind or the confirmation, the enrolment is void and its job \`refused\` (\`dm-enrol-open\`). It carries an \`Idempotency-Key\`, so that a caller who lost the answer can send it again: the same key and the same request answer 200 (a first answer is 201) with the first enrolment as it is now and open nothing again, another request under the key is \`idempotency_conflict\`, and the key is its caller's own, so another owner's identical request opens an enrolment of their own. The binding nonce is in a replay only for the caller who made the key and only while the enrolment is \`open\`, and \`null\` after (\`dm-enrol-replay\`). Coder's note: the replay is answered before the account and the audit are looked at, because it writes nothing.
2. \`bindEnrolment\`: the account the enrolment names, on a Reader that holds a direct connection to the device, sends the device \`hello\` with the enrolment's \`binding_nonce\` and reports the answer: the device's own id and node key, the node key's Ed25519 signature binding them for that nonce (as the firmware's authority contract defines it), and its hardware, role, firmware version, advertised capabilities and whether it already has a Deployment record, with the fleet the person was shown. A signature that does not verify, or another enrolment's nonce, is \`binding_invalid\` (\`dm-enrol-binding\`). The connection authorizes nothing: another account, the owner who opened the enrolment included, is told \`not_found\`, and so is anyone who only holds the cable (\`dm-enrol-bind\`). A first provisioning goes over the USB cable only, so a bind over BLE is \`cable_required\` (\`dm-enrol-cable\`). A device that already has a record, whose node key is known, or whose device id is already bound to another node key (the firmware's rule: one device id, one enrolled key, authority contract section 3.5), is \`already_enrolled\`, and the answer says in none of these whose it is; a fleet other than the enrolment's is \`wrong_fleet\`; another role is \`role_mismatch\`; and in each of these the enrolment stays open (\`dm-enrol-refusals\`). A refused id that another key holds puts the holder, not only the claimant, in doubt: the holder is contested until an Instance Admin decides (\`dm-enrol-contested\`, \`dm-contest-effects\`, and the section on contested device ids below). The answer names the id the Backend now knows the device by and carries the provisioning itself: the typed steps to write first, in order (a \`broker_profile\` step with the firmware's keys, then a \`ca_anchor\` step with exactly one of \`ca\` and \`fingerprint\`), then the firmware's \`deployment\` object and its exact text for \`deployment.provision\`, which names the node key the device presented and fits 4,096 bytes (\`dm-enrol-provisioning\`). When the Deployment issues local unlock secrets, the \`deployment\` object carries \`unlock_secret\` (32 random bytes as 64 lowercase hex characters, the firmware's encoding): it appears in the bind answer and in a repeat of it, and nowhere else; no read returns it and the audit never carries it (\`dm-enrol-unlock-secret\`). The job is \`dispatched\` and the nonce is spent; the same device presenting the same signed answer again gets the same bytes.
3. \`confirmEnrolment\`: the Reader reports what the device answered. \`provisioned\` carries the device's signed read-back, exactly as received (or the signed \`deployment.get\` that followed an unsigned one). It is the firmware's result envelope, \`{"v":1,"id":...,"status":"ok","result":{...},"op":...,"usig_boot":...,"usig_seq":...,"usig":...}\`; the Backend verifies its Ed25519 signature by the node key bound at the bind and checks that its \`status\` is \`ok\` and that its \`result\` says \`provisioned\` for this Deployment, the revision it sent and this device. Anything else is \`proof_invalid\` (\`dm-enrol-proof\`). Then the device joins the fleet, is assigned (to the owner by default, as the decision register says) and the job is \`succeeded\`; the assignment is one federated \`assignment\` put (\`dm-enrol-bound-to\`, \`dm-federate\`). \`refused\` reports the device's code: \`wrong_device\` ends the job \`failed\`, and any other (such as \`bad_broker_roles\` after a write in the wrong order) is recorded while the enrolment stays bound (\`dm-enrol-refusal\`). \`not_provisioned\` ends the job \`failed\`.

\`getEnrolment\` (\`GET /enrolments/{enrolment_id}\`, \`enrolment.read\`) reads an enrolment back, so that a client whose create answer was lost can continue it: its state, its expiry in Unix epoch seconds on the Backend's clock, its fleet, its role, the account that binds it and the assignee (null for a Repeater), the device once bound and its job. It is visible to the Fleet Owner who opened it, to every owner of the fleet and to the account it names while that account is still of the fleet; anyone else, a member it does not name included, is told \`not_found\`. The owners' reads never carry the binding nonce or any secret. The enrolee's read, and only theirs, carries \`binding_nonce\`: the nonce while the enrolment is \`open\` and its opener still owns the fleet, so that a Device User can bind, on their own Reader, an enrolment a Fleet Owner opened for them; and \`null\` once it is bound, completed, failed, cancelled or expired, or its opener's authority is gone, as the replay of the create says it (\`dm-enrol-read\`). Contract author's note: the nonce is in this read rather than in the \`device.enrol\` job's arguments, because a job is read more widely and kept longer than the enrolment is open.

### The steps before the provisioning

What the device takes before \`deployment.provision\` is an ordered list of typed steps, as the firmware's step-by-step enrolment over the cable lists its requests (\`dm-enrol-steps\`):

| Step | Members | The device's request |
| --- | --- | --- |
| \`broker_profile\` | \`profile\`, \`keys\`: only ${list(Object.keys(P.steps.broker_profile_keys))} | \`config.apply\` of \`mqtt.profile.<profile>.<key>\` |
| \`ca_anchor\` | \`profile\`, and exactly one of \`ca\` (base64 DER, at most ${P.steps.ca_max_chars} characters) and \`fingerprint\` | \`mqtt.profile.anchor\` |
| \`wifi_profile\` | \`profile\`, \`ssid\`, \`pwd\`, optional \`priority\` | \`config.apply\` of \`wifi.profile.<profile>.ssid\` and \`.pwd\` |

The Backend issues the first two, a broker profile and then the anchor of a profile a step before it wrote. The Wi-Fi step is the vocabulary of the person's own Wi-Fi, which comes before all of them and is not the Backend's: no bind carries one, and the Backend holds no Wi-Fi secret. The secrets are marked \`x-secret\` in the schema, for a client never to render, log or store: the Wi-Fi \`pwd\`, and the \`user\` and \`pwd\` of a broker profile. \`broker_roles\` of the provisioning must name profiles the steps wrote, each once, or the device refuses with \`bad_broker_roles\`: the reference never issues one that does not, and the validator fails any bind answer that does. Coder's note: the firmware's page gives the keys and the forms of the anchor but not a kind of value for each key, so the kinds here (numbers for a port and a priority, a boolean for the flag, text for the rest) are draft values, as are the bounds on the Wi-Fi step.

A Device User's first Companion is the case in which the enrolment names the Device User, and they bind and confirm it from their own Reader (\`dm-enrol-bound-to\`). A Device User does not open an enrolment themselves: the owner decided that the Fleet Owner does (\`dm-enrol-limit\` holds the limit of five devices in every case).

## Assignment and unassignment

\`previewOperation\` with \`device.assign\` or \`device.unassign\`, then \`applyPreview\` (\`dm-assign\`). A device has one assignee and is reassigned by unassigning it first. The Backend's assignment is in force when it is applied; the job is the device-side step, whose state the device view shows as \`identity_sync\` (\`dm-assign-immediate\`). That job is made by the peer that holds the device's connection: the owner's own job waits at the peer that accepted the apply, and a peer that holds the device, or gets it later, makes one \`device.assign\` job by \`system\` for the put, as for an unassignment. An identity job whose put has been overtaken is never delivered: it ends \`refused\` and the delivery answers \`superseded\`. Every change is previewed, confirmed with the token of its preview and applied once under an \`Idempotency-Key\` (\`dm-preview\`, \`dm-apply\`, \`dm-confirm\`, \`dm-idempotent\`, \`dm-order\`); a preview is for the device as it was (\`dm-stale\`).

## Device assignment offers

An offer is the friendlier way to give a person a device: a Fleet Owner offers it, and the person accepts or declines it in their own Reader. This contract is the offering half; the receiving half (the list of the person's own offers, the accept and the decline) is the Reader API's, under the same offer ids and in the same five states: \`pending\`, \`accepted\`, \`declined\`, \`withdrawn\` and \`expired\`, every one but \`pending\` final (\`dm-offer-states\`).

Making an offer is \`previewOperation\` with \`device.offer\` (exactly one of \`account_id\` and \`address\`, and \`expires_in_s\` if not the default), then \`applyPreview\`, under every rule of a change (\`dm-offer\`). It is refused where an assignment would be (\`dm-offer-refusals\`): a device that has an assignee is \`device_assigned\`, and the owner decided that reassigning it is unassigning the holder and then offering the device. It lives seven days unless asked for less, at least 300 seconds, and is \`expired\` as soon as the clock reaches its expiry (\`dm-offer-lifetime\`). A device has one pending offer at most: a newer one withdraws the older (\`dm-offer-one-pending\`), and any owner of the fleet withdraws one with \`device.offer_withdraw\` (\`dm-offer-withdraw\`). \`listDeviceAssignmentOffers\` shows a Fleet Owner every offer of the device (\`dm-offer-read\`).

An offer by \`address\` is how a person who is not in the fleet, or has no account at all, is given a device (\`dm-offer-address\`). The address is an email address, normalised as the identity module does, and an offer to it needs no account and no membership. Nothing in the answer says whether the address has an account: the preview, the apply, the offers of the device and the audit are the same for both, but for ids, and the offers of the device show the address to the owners as \`offered_to\`, never an account. When the address has no account the Backend issues the invitation the offer is made with, and the offer expires with that invitation, which lasts seven days (\`dm-offer-invitation\`); the person opens it, the account is made and the offer is its own. The person accepts as for any offer, and membership of the fleet starts at the accept. \`device.assign\` is unchanged and keeps \`user_not_in_fleet\`.

The answer is the Reader API's. As this half sees it (\`dm-offer-answer\`), an accept assigns the device with the effect of the offerer's own \`device.assign\`, and is refused when the offerer has lost that right (\`offer_authority_lost\`), when the device got another assignee (\`device_assigned\`), and on the assignment rules that may have changed while the offer waited; a decline assigns nothing. In a case the answer is the world step \`offer-answered\`, which names the offer, the account and \`accept\` or \`decline\`, and asserts the state it left or the code it was refused with. Every offer made, withdrawn, accepted or declined is audited by ids (\`dm-offer-audit\`); an expiry is not.

An account removed from a fleet (a member or a co-owner, by the settings and fleet scopes contract) loses its pending offers of that fleet's devices at once (\`dm-offer-member-removed\`): the peer that accepted the removal withdraws each one by itself, as the actor \`system\`, with the second row of \`system_operations\`, \`system.offer.withdraw\`, which makes no job and needs no preview. Each writes one \`offer_withdrawn\` entry by \`system\` with the device, the fleet, the offer and the account; a later accept is \`offer_withdrawn\`. Its offers in other fleets and other accounts' offers are untouched, and with the audit down nothing is withdrawn. In a case the trigger is the world step \`member-removed\`, which names the account and the fleet and asserts which offers were withdrawn and which were deferred.

## Unassignment by the system

An account that an Instance Admin disables loses its devices without a Fleet Owner asking (\`dm-system-unassign\`). The peer that accepted the disable unassigns each device assigned to the account by itself, as the actor \`system\`, with the same effect as the Fleet Owner's unassignment: the assignee is gone at once, \`identity_sync\` is \`pending\`, one \`assignment\` put with no user is made, and the same \`device.unassign\` job is made on that peer, in the same states, with the same seven-day lifetime, delivered like any other. A device that cannot be reached stays \`pending\` until it can, and if the lifetime ends first the job is \`expired\`, as for an owner's unassignment. It needs no preview and no confirmation token, because the disable was confirmed, and an update open on the device does not stop it.

It is not an operation: it is in \`system_operations\` of \`profile.json\` and not in the allowlist or the document's paths, no principal can ask for it (an Instance Admin and a Fleet Owner included), a request as \`system\` has no session, and no account can be called \`system\` or be assigned a device by that name. Enabling the account again inside its retention does not restore the assignment: nothing remembers it. The audit entry has the actor \`system\`, the device, fleet, job and account, and the id of the revocation the disable made, and nothing else. In a case the trigger is the world step \`account-disabled\`, which names the account and the revocation and asserts which devices were unassigned and which were deferred because the audit was down.

## Firmware update

\`listReleases\` offers the published releases built for the device; \`previewOperation\` with \`firmware.update\` shows the current version, the target version, the method and the route and a token; \`applyPreview\` makes the job (\`dm-release-published\`, \`dm-release-compat\`, \`dm-downgrade\`, \`dm-update-method\`).

- **Who:** the Fleet Owner of the device's fleet. Nobody else is a principal of the operation (\`dm-allowlist\`).
- **Which release:** only a published one, built for the device's hardware and role, newer than the one it runs. A release that is a draft, one withdrawn and one unknown are the same answer.
- **An unreadable catalogue:** a Backend that cannot read its release catalogue answers \`listReleases\`, a preview of \`firmware.update\` and the apply of an update's preview with 503 \`unavailable\`, retryable, with nothing changed; the same request is answered once the catalogue can be read again. A preview checks it after the caller's right, the lifecycle, the capability, a needed recovery, an open update and the form of the request, and before the release itself; an apply where it checks the release again. A preview of any other operation and every other read are not refused for it (\`dm-release-catalogue-unavailable\`). In a case the world step \`catalogue\` (\`down: true\` or \`false\`) makes the catalogue unreadable and readable again.
- **Which method:** \`ota\` goes through the broker; \`serial_dfu\` only through a held connection whose agent declared it can run one. A method the device does not advertise is \`unsupported\`; one with no route is \`not_reachable\`.
- **States and progress:** the job is \`accepted\`, \`dispatched\` when its peer sends it, \`running\` from the first phase the device reports (${list(P.update_phases.slice(1))}), and \`succeeded\` only when the device's own hello names the target version (\`dm-update-phases\`, \`dm-update-confirm\`). The device's version in the Backend changes then and not before.
- **Cancel:** before dispatch at once, and after it until the device begins to write, when the device confirms; never while it writes (\`dm-update-cancel\`).
- **Needs recovery:** a serial update interrupted after the device was erased ends the job \`failed\`, reported by the agent, with the phase \`needs_recovery\`; the device is marked, no update is previewed for it until it says hello again, and nothing is retried (\`dm-update-recovery\`).
- **One at a time:** one update is open on a device (\`dm-update-single\`).

## Health, diagnostics and logs

\`startRead\` makes a job at once (\`dm-read-ops\`); its result is read with the job by whoever made it, while they hold the right to the device (\`dm-read-result\`). A device that does not advertise the capability is \`unsupported\` and no job is made. Three reads at a time per device (\`dm-read-bound\`).

## Jobs

\`getJob\`, \`listJobs\` and \`cancelJob\` are the caller's own: any other job is \`not_found\`; the one exception is an enrolment's job, which the account the enrolment names reads as well (\`dm-job-scope\`).

| From | To |
| --- | --- |
${moves}

A terminal state never changes, and a late answer is ignored and counted (\`dm-late-result\`). The reasons that fit each:

| State | Reasons |
| --- | --- |
${reasons}

The peer that accepted a request owns the job, and only it delivers it, while it holds the connection to the device and the device is online (\`dm-job-owner\`). A job that stays \`accepted\` for its lifetime (at most ${P.parameters.job_ttl_s} seconds; ${P.parameters.enrolment_ttl_s} at most for an enrolment and ${P.parameters.read_ttl_s} for a read by default) becomes \`expired\` (\`dm-job-expiry\`); one that was sent and that nothing settled for ${P.parameters.abandon_s} seconds, counted from the last thing the device reported, ends \`unknown\`, and an update that ends so keeps the device busy until it says hello or its agent reports (\`dm-job-abandon\`, \`dm-update-single\`). The caller's authority is checked again before delivery (\`dm-authority-recheck\`).

## Console

\`sendConsoleLine\` (\`POST /devices/{device_id}/console\`, \`console.run\`) with \`{line}\` and an \`Idempotency-Key\` makes one job at once, answered 202; its result is read with \`getJob\` (\`dm-console\`). The owner decided on 2026-12-06 that any line may be sent, as the firmware's signed \`cli.run\`, under the firmware's own privilege table, and that a line runs as soon as it is sent, with no confirmation step, and is still audited.

- **Who:** a Fleet Owner of the device's fleet, any co-owner. A Device User (health is the only read of their device), a member and an Instance Admin who does not own the fleet are \`forbidden\`.
- **Which lines:** any. The Backend bounds a line only to be one line the firmware takes, 1 to ${P.parameters.console_line_max_bytes} bytes of UTF-8 with no control character, no line or paragraph separator (U+2028, U+2029), no format character (Unicode category Cf) and not only spaces (\`invalid_value\` otherwise, \`dm-console-bounds\`); the schema's \`maxLength\` counts characters, and the byte bound is the Backend's, and refuses none by what it says: the firmware's table decides. Through \`cli.run\` the firmware runs the read, write, private, update and posture classes, and refuses the secret class (\`secret-class\`), the destructive class (\`not-permitted\`), a reboot (\`reboots\`) and a multi-line mode (\`multi-line\`).
- **Unsupported until the device lists \`cli.run\`:** the capabilities show \`console.run\` as \`unsupported\` with that reason, and a line sent is 501 (\`dm-console-unsupported\`). \`cli.run\` is on the firmware's main branch and in no public release yet.
- **No preview, so every check at the request,** in this order: the session and the key; the right (a Fleet Owner of the device's fleet; no relation is \`not_found\`, a relation without the right \`forbidden\`); the lifecycle (\`device_revoked\`); \`cli.run\` listed (\`unsupported\`); the line's bounds (\`invalid_value\`); a replay (the same key and line answer 200 with the first job, another line under the key is \`idempotency_conflict\`), before the busy check because the job a replay names is what makes the device busy; one console line, change of settings or reboot open (\`device_busy\`); the audit. A preview of \`console.run\` is \`invalid_value\`. The line runs as typed, at once, with no revert window, so a radio, power or link change can cut the path to the device; a change of settings with its confirmation is the safe path for those keys.
- **The job:** one, which waits at most ${P.parameters.console_ttl_s} seconds to be delivered; the caller's right is checked again before it leaves. One console line, change of settings or reboot is open on a device at a time, and none while an update is (\`device_busy\`); by choice that is the Console's only rate bound of its own, and the firmware adds the bounds of every signed write.
- **The line itself** is kept apart from the job, and only until it leaves, exactly as typed; a replay is told by a hash of it kept with the key. The audit entry \`console_requested\` names its length (\`line_bytes\`) and never its text or a hash (\`dm-console-line-kept\`).
- **The answer:** the device's signed result for the job. A line that ran is \`succeeded\`, \`ran\` (or \`unknown_command\` when the console did not know it), with its \`class\` and the reply as at most ${P.parameters.console_output_lines_max} lines; a line the firmware refused is \`refused\` with its reason. Anything unsigned, by another key, for another job, over ${P.parameters.console_reply_max_bytes} bytes or of another shape is ignored; a line nothing settles ends \`unknown\` (\`dm-console-result\`).
- **Secrets:** the Backend replaces every secret, key, message text, packet and position it holds in the reply by \`***\` and says so (\`redacted\`), as for the live log, whatever the firmware already masks (\`dm-console-secrets\`). The rule: a secret of 8 characters or more is replaced wherever it occurs, the longest first; a stored secret shorter than that (a PIN) is replaced where it is a whole token, a maximal run of letters and digits equal to it, so \`ble.pin = 123456\` loses the PIN and the number \`1234567\` stays.

## Live log tail

\`subscribeLogTail\` (\`POST /devices/{device_id}/log-tails\`, \`logtail.subscribe\`), \`renewLogTail\`, \`endLogTail\` and the stream \`readLogTail\` (\`dm-logtail\`). The owner decided on 2026-12-06 that it is the Fleet Owner's only, shows the device's own log lines with secrets removed by the Backend and no message text or packet contents, lasts at most 15 minutes a subscription, renewable, ends when the page is left, and is audited.

- **Who:** a Fleet Owner of the device's fleet; a Device User, a member and an Instance Admin who does not own the fleet are \`forbidden\`. A subscription is its creator's alone: anyone else is told \`not_found\`.
- **Which devices:** one that lists \`stream.logs\` (\`unsupported\` otherwise), held online by the peer asked (\`not_reachable\` otherwise), whose credentials are not revoked (\`device_revoked\`).
- **Lease:** ${P.parameters.logtail_lease_s} seconds from its making or its last renewal, never more and never added to what was left. It ends when the page ends it (\`client\`), when it is not renewed (\`expired\`), when the caller loses the right (\`authority\`), when the device's credentials end by a revocation, a report of loss or a removal (\`revoked\`) and when the device moves (\`moved\`); then nothing more passes, a renewal is \`subscription_ended\` and a new one is made (\`dm-logtail-lease\`).
- **Stream:** a server-sent event stream as the Reader API's \`/events\`: an \`id\` per event, a resume after \`Last-Event-ID\`, a heartbeat at least every 25 seconds, and one final \`ended\` event with its reason. The cases read it as the batch of events after \`Last-Event-ID\`.
- **What passes** (\`dm-logtail-content\`): lines of the device's own log, the firmware's \`logs\` stream, and of each only \`ts\`, \`event\` and \`caller\` (each of the firmware's names, or the line is withheld), \`what\`, \`count\` and \`dropped\`. Nothing else the device sent is copied, so no message text or packet contents can pass, and nothing of another stream is passed. \`what\` passes only as a short name (1 to 32 of \`a-z\`, \`0-9\`, \`.\`, \`_\`, \`-\`) that holds none of the secrets, keys, message texts, packets or positions the Backend holds (by the Console's rule: a long one anywhere, a short one such as a PIN as a whole token); otherwise it is removed (null) and the line says \`redacted\`. The validator plants each of them and fails when one is in a live log.
- **Bounds:** ${P.parameters.logtail_max_per_device} subscriptions at a time per device and ${P.parameters.logtail_max_per_caller} per caller (\`subscription_limit\`), and ${P.parameters.logtail_buffer} lines kept per subscription; a resume after lines were dropped starts with one \`gap\` event that says how many (\`dm-logtail-bound\`).
- **Audit:** \`logtail_started\`, \`logtail_renewed\`, \`logtail_ended\` (by the caller, or by the peer) and \`logtail_expired\`, each with the subscription and never a line. A subscribe and a renewal are refused with the audit down; an end is not: the subscription ends and its entry is written when the audit is back (\`dm-logtail-audit\`).

## Capability discovery and the unsupported state

\`getCapabilities\` lists the devices the caller holds a principal toward, the operations of the allowlist their principals allow, whether each is \`available\` or \`unsupported\` for that device, and the features of this version (\`dm-capabilities\`). A device that does not advertise what an operation needs, or that the operation does not apply to, is \`unsupported\`, answered 501 and never given a job (\`dm-unsupported\`).

## Audit

Every enrolment step, assignment, update, read request, cancellation, expiry, refusal on authority, recovery flag, move, removal, revocation, report of loss, console line and subscribe, renewal and end of a live log writes one entry with the change, and a change that cannot be audited is not made (\`dm-audit-write\`, \`dm-audit-fail-closed\`). An entry has ids and nothing else (\`dm-audit-ids-only\`, \`schemas/audit-entry.schema.json\`). A Fleet Owner of the fleet reads it (\`dm-audit-read\`).

## Fleets and their inventory

\`listFleets\` (\`GET /fleets\`, \`fleets.list\`) answers which fleets the caller owns, for choosing one in the Fleet workspace (\`dm-fleets-list\`).

- **Who:** any signed-in account may ask. The answer holds only the fleets the caller is a Fleet Owner of; being a member of a fleet, or an Instance Admin, adds none (\`dm-no-widen\`). A Device User and an Instance Admin who own no fleet get \`items: []\`, not a refusal. Without a session the answer is 401.
- **What:** each fleet is \`fleet_id\`, \`name\` (the settings contract's \`fleet.name\`), \`device_count\` (0 for an empty fleet) and \`owner_count\` (the accounts the Backend records as owners: 1 where a fleet has a single owner, \`dm-members\`). No member list, no assigned user and no device id.
- **Order and size:** by \`name\`, then \`fleet_id\`. Not paged: an account owns few fleets. The answer is \`Cache-Control: no-store\`.

\`listFleetAccounts\` (\`GET /fleets/{fleet_id}/accounts\`, \`fleet.accounts\`) lists the accounts of one fleet, for choosing the assignee of an enrolment and of an assignment (\`dm-fleet-accounts\`).

- **Who:** a Fleet Owner of the fleet, every co-owner alike. A fleet that does not exist or that the caller has no relation to is \`not_found\`; a member of the fleet, or an Instance Admin who does not own it, is \`forbidden\`.
- **What:** the enabled owners and members, each \`user_id\` and \`display_name\` and nothing else, ordered by display name and then id, not paged, \`Cache-Control: no-store\`. The validator plants an address on accounts and fails any answer that holds one.
- Coder's note: this read may move to the settings and fleet scopes contract, which owns fleet membership. It is here because the Reader needs it for enrolment and assignment, and moving it would not change the answer.

\`listFleetDevices\` (\`GET /fleets/{fleet_id}/devices\`, \`fleet.inventory\`) is the inventory of one fleet, for its owners (\`dm-inventory\`).

- **Who:** a Fleet Owner of the fleet. A fleet that does not exist, or one the caller has no relation to, is \`not_found\`; a member of the fleet, or an Instance Admin who does not own it, is \`forbidden\` (\`dm-hide\`), as for the audit of a fleet.
- **What:** each item is the device view, member for member, and what the device last reported: \`name\` (\`{value, reported_at}\`), \`last_heard_at\` (the last time any peer of the Deployment heard anything from the device, which is never proof that it is reachable now), \`battery\` (\`{percent, millivolts, reported_at}\`), \`uptime\` (\`{seconds, reported_at}\`) and \`packets\` (\`{last_24h, last_7d, total, counted_at}\`, counts of the packets the Deployment observed from it). Times are Unix epoch seconds on the Backend's clock, as every time of this contract. Null always means not reported: the Backend never estimates, and a device that never reported its version has \`firmware_version: null\`, not listed in \`reported\`, and is offered no update (\`dm-version-reported\`).
- **Pages:** in the order of the device ids, \`limit\` 1 to 200 (50 by default), \`cursor\` the \`next_cursor\` of the page before, \`next_cursor\` null on the last; walking the pages gives every device once (\`dm-inventory-page\`). A \`limit\` out of bounds or a malformed \`cursor\` is \`invalid_value\`, told only to an owner of the fleet. The answer is \`Cache-Control: no-store\`.
- **Never in it:** message content, a key or a secret, a location (a position is consent-controlled elsewhere), or a device of another fleet. The validator plants a secret, a location and a message text in the world and fails when any of them is in an answer, and checks that every item is of the fleet asked for (\`dm-inventory-private\`).

## Health checks, presence and the fleet health policy

Three things a Backend shows of a device and of its fleet, so that a Reader can say when a device last checked in and why one is not reachable (\`dm-health\`, \`dm-presence\`, \`dm-health-policy\`). They are fields of the device view and of each inventory item, and of each fleet of \`listFleets\`, and one change.

- **\`health\`:** always present; null until the Backend has received a first health check from the device, otherwise \`{at, every_s, overdue}\`. \`at\` is when the latest check was received, \`every_s\` is the interval of the fleet's policy in force now (at least ${P.health.every_min_s}) and \`overdue\` is true when the Backend's clock is more than \`every_s\` plus a grace of ${P.health.grace_s} seconds past \`at\`; exactly that is not yet overdue. The grace is a draft value (\`dd-health-overdue-grace\`). Every check received is stored and the latest shown. Never a location.
- **\`presence\`:** always present; \`{state, reason, mode, since}\`. \`state\` is ${list(P.health.presence_states)}. \`reason\` and \`mode\` are what the device stated when it dropped (1 to 64 printable ASCII characters, else null); \`on_bluetooth\` only for the reason \`${P.health.presence_bluetooth.reason}\` with the mode \`${P.health.presence_bluetooth.mode}\`, which raises no offline alert; any other reason, even an unknown one, is passed through with the state \`offline\`, and a drop with no word has a null reason. Online clears the reason and the mode, and \`since\` moves only when the state does. \`online\` of the device view is true exactly when the state is \`online\`.
- **The policy:** \`health_policy\` (\`{every_s}\`, ${P.health.every_default_s} by default) is read in each fleet of \`listFleets\`. A Fleet Owner changes it with \`previewFleetOperation\` (\`POST /fleets/{fleet_id}/previews\`, \`fleet.health_policy\`) and \`applyPreview\`: a value below ${P.health.every_min_s}, or one that is not a whole number, is \`invalid_value\`; a member or an Instance Admin who does not own the fleet is \`forbidden\`; the apply makes no job and writes one audit entry, \`health_policy_changed\`. The change is the one change of a fleet, and it is in no device's capabilities (\`dd-health-policy-fleet-change\`).
- **On the devices:** the policy applies to every enrolled device of the fleet. A Backend puts a standing instruction on the fleet management channel for each device at its enrolment, with the default interval, and again after each change of the interval. That is the Backend's own step, not an operation of this contract; each device sends its checks on its own schedule and the Backend does not poll. What the device sends is the firmware's own interface.

## Configuration

\`getConfiguration\` (\`GET /devices/{device_id}/configuration\`, \`config.read\`) answers a device's settings to a Fleet Owner of its fleet (\`dm-config-read\`). A Device User is \`forbidden\` (health is the only read of their device, \`dm-device-user\`), and so is an Instance Admin who does not own the fleet (\`dm-no-widen\`).

- **What:** one entry for each key of the catalogue below that the device's role has, in the catalogue's order. Each has \`desired\` (\`{value, set_at, job_id}\`: the value the Backend last asked for), \`acknowledged\` (\`{value, at}\`: the value the device last confirmed in a signed answer) and \`observed\` (\`{value, reported_at}\`: the value it last reported unsigned), each null when there is none. The three may differ and are never merged (\`dm-config-states\`). \`writable\` is \`available\`, or \`unsupported\` with the reason: the device does not advertise the kind that writes the key, or the firmware sets the key over the USB console only. A key its role does not have is not listed; in a preview it is \`unsupported\` for that reason. Times are Unix epoch seconds on the Backend's clock. The answer is \`Cache-Control: no-store\`.
- **Writes:** through the preview and the apply every change of this contract uses, in one of three kinds, each one kind of device request (\`dm-config-apply\`). The preview takes \`{changes: [{key, value}]}\`, 1 to ${C.keys.length > 0 ? P.parameters.config_changes_max : 0} changes, each key once and each a key of the kind. Each change comes back with the key's three states, the new value and its validity: \`valid\`, \`unchanged\` (equal to the acknowledged value; it is sent all the same), \`invalid\` (of the wrong type or out of range, with the range) or \`unsupported\` (with the reason). A preview with an \`invalid\` or \`unsupported\` change is not \`applicable\`; its apply is refused, \`unsupported\` or \`invalid_value\`, and nothing is sent. The apply makes one job, sets each key's desired value and audits the keys (\`config_requested\`, with \`config_keys\` and no value).
- **Outcomes:** the job shows each change as \`pending\`, then \`applied\` (only on the device's signed result naming the job, which sets the acknowledged value), \`refused\` (with the device's reason, or \`not_delivered\` when it never left) or \`unknown\`. An unknown outcome is never shown as applied (\`dm-config-outcome\`).
- **Position:** \`lat\` and \`lon\` are a Repeater's keys. On a Companion they are absent: its position is its user's and belongs to the consent rules elsewhere (\`dm-config-location\`; decided by the owner, see Decided).
- **No secret:** a Wi-Fi password, broker credentials and channel keys are the settings contract's write-only secrets and never keys here; a change that names one is \`invalid_value\` (\`dm-config-no-secret\`).
- **Reboot:** \`previewOperation\` with \`device.reboot\` states the consequence (\`offline_until_return\`); the job is \`succeeded\`, its reboot \`confirmed\`, only on a hello after the device's acknowledgement whose boot counter is higher than at dispatch (a reconnect is not a reboot), and it ends \`unknown\` when it is never seen to (\`dm-reboot\`). One change of settings or reboot is open on a device at a time: another is \`device_busy\` until it ends.

| Kind | The device must advertise | Roles | Device request |
| --- | --- | --- | --- |
${kinds}
| \`device.reboot\` | \`${C.reboot_capability}\` | companion, repeater | \`device.reboot\` |

The key catalogue. "Type" and "Range" are what the public firmware checks, read from the source named in the last column (a file and the function or table that holds the key, in the public firmware repository). "Confirm" marks a key the firmware applies tentatively and reverts unless its caller confirms it, because it can cut the caller's path. Where the firmware gives a type and no range, the range says so.

| Key | Kind | Type | Range | Writable by role | Confirm | Source |
| --- | --- | --- | --- | --- | --- | --- |
${catalogue}

## Move, removal, revocation and loss

Four changes of where a device belongs, or of whether its credentials are accepted: \`previewOperation\` with ${list(P.lifecycle.operations)}, then \`applyPreview\` once, with the token of the preview and an \`Idempotency-Key\`. Each is a Fleet Owner's of the device's fleet, any co-owner equally, as the owner decided on 2026-12-06; a Device User and a member of the fleet are \`forbidden\`, the owner of another fleet \`not_found\`, and an Instance Admin who does not own the fleet \`forbidden\`: the Admin API's account disable is an Instance Admin's path, and it unassigns an account's devices and revokes none (\`dm-lifecycle-owners\`, \`dm-no-widen\`). Each is in force at the apply and makes no job of its own: the apply answers \`job: null\`, except a move that ends an assignment. Each raises the device's revision, so a preview made before it is stale, and writes one audit entry (${P.lifecycle.operations.map((o) => `\`${P.lifecycle.audit_actions[o]}\``).join(', ')}).

- **Move** (\`device.move\`, with \`fleet_id\`): to another fleet of the same Deployment that the caller also owns (\`dm-move\`). A destination the caller has no relation to, or that does not exist, is \`not_found\`, so a move tells nobody that a fleet exists; one they are a member or an Instance Admin of without owning it is \`forbidden\`; the same fleet is \`invalid_value\`. A device with an update open, or a job that has not ended other than the device-side step of an assignment, is \`device_busy\`. The assignee stays only when they are an enabled owner or member of the destination; anyone else loses the device by the same unassignment as an owner's, with its put and its identity job, which the apply answers with. The apply checks again that the caller owns the destination, that an assignee the preview kept is still in it (\`user_not_in_fleet\`) and that no job has opened since (\`device_busy\`). The entry \`device_moved\` names both fleets and is in the audit of each; what came before stays with the fleet it left.
- **Removal** (\`device.remove\`): out of its fleet, and not a factory reset: nothing is sent to the device (\`dm-remove\`). It revokes the credentials and ends the assignment; the device is then in no fleet, and no caller, the owner who removed it and an Instance Admin included, is told it exists. The Backend keeps the record of its node key and the audit, which stays with the fleet it left.
- **Revocation** (\`device.revoke\`): the device's node key stops being accepted (\`dm-revoke\`). A job that waits is refused, one already sent ends \`unknown\` at its abandon deadline, and the assignee loses the device at once, by one \`assignment\` put and no identity job. It proceeds with an update or any job open. The device stays in its fleet and its inventory as \`revoked\`, and comes back only by a new enrolment with a new node key.
- **Loss** (\`device.report_lost\`): a revocation and a mark; the device stays listed as \`lost\` (\`dm-lost\`). A revoked device can be reported lost; a lost one is \`device_revoked\`.

What a device whose credentials are revoked gets (\`dm-revoked\`): nothing it, or its agent, says about a job is accepted (ignored and counted, \`revoked\`), its hello and its reports are not recorded, no job is made or delivered for it, a bind with its node key is \`already_enrolled\`, and anything that would send to it or change it (a health, diagnostics or log read, an update, an assignment, a change of settings, a reboot, a move, a second revocation) is 409 \`device_revoked\`; the capabilities list those as \`unsupported\` with that reason, and the configuration each of its keys. A Fleet Owner still reads it, its releases, its configuration and its audit, removes it, and reports a revoked device lost.

Bringing a device back (\`dm-reenrol\`, the owner's decision of 2026-12-06): a revoked node key is never accepted again. The way back is a factory reset by cable, which gives the device a new node key and device id and wipes its settings, then an enrolment as a new device. An unenrol alone is not enough: \`deployment.reset\` keeps the node key, as does an app-only reflash (only a full chip erase gives a new one), and a bind with the old key is \`already_enrolled\`. \`identity.rotate\`, signed and needing a readable record, gives a new key and keeps the device id. A key exported and written back with \`set prv.key\` on an unenrolled device is refused the same way, which is why this refusal is the guard. These firmware facts are the firmware maintainers' statement and have not been checked against a device here.

## Federation

The assignment of a device, and nothing else of it, is federated: one \`assignment\` put, keyed by the device (\`dm-federate\`). A peer that receives one changes the device's state as a local change does (\`dm-peer-receive\`). A job is not federated: it is known to the peer that accepted it and to no other.

## Contested device ids

The firmware's rule is one device id, one enrolled key, and two verified claims for one id are both refused and alerted (authority contract, section 3.5, rule 1). A bind that presents an id another node key holds is refused \`already_enrolled\`, as any known device is, and the holder is contested at once (\`dm-enrol-contested\`), because the key that holds an id could itself be the squatter:

- **For its fleet:** the device view and the inventory item carry \`contested: true\`, and one \`device_id_contested\` audit entry, made by \`system\`, is in the audit of the fleet that holds the id (a bound enrolment, in the same way). Every operation that would send to the device or be done through it is \`device_contested\` (409, not retryable); reads still work, and the listed operations are \`unsupported\` with the reason. The one thing the Fleet Owner keeps is cutting the device off: removing it, revoking it and reporting it lost are still allowed, and removing or revoking it ends its contest as resolved by the owner (the removal's or revocation's own audit entry carries the contest's id; the claimant stays refused and opens no contest again; a report of loss leaves the contest open). A contested bound enrolment is refused at its confirmation (\`dm-contest-effects\`).
- **For an Instance Admin:** \`listContests\` lists the open contests (the contest's opaque id, the holder's fleet, the device or bound enrolment, \`opened_at\`; nothing of the claimant) and \`resolveContest\` decides one under an \`Idempotency-Key\`: \`keep\` clears it and the claimant stays refused (the Backend remembers the refused key for that device id, never shows it, and refuses the same key again without opening a contest; another key opens a new one), \`retire\` removes the holder as a removal does, or ends a bound enrolment \`failed\` (\`dm-contest-admin\`). Any other account is \`forbidden\` to both. Both resolutions are audited in the holder's fleet.

The Instance Admin's two operations are not device operations and are not in the table above. A device that has no fleet, being removed, is refused all the same and contests nothing.

## Errors

${errs}. The body is the Reader API's: \`{code, message, request_id, retryable}\`; only \`unavailable\` is retryable.

## What stays unchanged

${unchanged}

## Deferred

- **Fleet-wide operations (Upgrade All, Health Ping):** no bulk operation is in this version. A client asks for each device in turn: \`firmware.update\` for an upgrade, \`health.read\` for a ping. Each request is checked, run and refused for its own device, with an update's preview and confirmation per device too. The reason it is deferred: every rule here is written per device (the right, the device's lifecycle and open work, the preview and its token, the job and its audit entry). A bulk operation would add rules of its own: partial failure, the order it goes in, how many run at once, and one confirmation standing for many devices. A client fanning out one request per device reaches the same result and shows each device's refusal as that device's. To revisit when a fleet is large enough that fanning out is too slow, or when a Backend's rate limits refuse it.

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

${P.open_choices.length ? `${P.open_choices.length === 1 ? 'One question has' : `${['No', 'One', 'Two', 'Three', 'Four', 'Five'][P.open_choices.length] ?? P.open_choices.length} questions have`} not been answered. ${P.open_choices.length === 1 ? 'It is' : 'Each is'} drafted to the first, narrower option, so that nothing here widens an access, and is queued for the owner.\n\n| Question | Options | Recommendation |\n| --- | --- | --- |\n${open}` : 'None.'}

## Decided

${P.decided.length ? `The owner's answers, quoted, and what each does here; and the readings the coder took where the owner was not asked, marked "the coder, not the owner", each with its reason.\n\n| Question | Answer | By | Effect |\n| --- | --- | --- | --- |\n${decidedRows}` : 'Nothing is recorded here as an answer of the owner. The decisions above are the coder\'s technical choices, marked as such, or the decision register\'s.'}

## How an implementation replays the cases

\`device-management-reference.mjs\` is the reference model: the allowlist, the authorization rules, the preview and apply rules, the enrolment, the jobs with their owner, expiry and abandon deadline, the update phases and their confirmation, the audit and the capability discovery, over a synthetic world of users, fleets, devices and releases with a counter of seconds. \`validate-device-management.mjs\` replays every case against it. A case step names an actor and an operation and expects a status, an error code and a subset of the body; the steps \`deliver\`, \`event\`, \`hello\`, \`sweep\` and \`sync\` stand for the Backend's delivery, a device's answer (for a change of settings, its signed result), a device saying hello, the passing of the job lifetime and the exchange of events between two peers, the world step \`report\` for a device's unsigned report of its settings and the world step \`log\` for an event of one of its streams, and an implementation supplies them from its own test harness. An implementation replays the same case files through an adapter that sends each request as that account and compares the answer. After every step the validator checks what must always hold: a job only moves along the moves above and is delivered once, by its owner; one update is open on a device; a succeeded update left the device on its version; nobody has more than five devices; nothing a device reported is in the audit, an event or a preview; no secret, key, message text or Companion position is in the audit, an event, a preview or a job; a change is applied only in a job that succeeded and pending only in one that has not ended; a reboot is confirmed only in a job that succeeded; a device that is not removed is in exactly one fleet and a removed one in none; a device whose credentials are revoked has no job made for it afterwards, its jobs only end at their abandon deadline, and nothing it holds changes; a console line is kept only until it is sent and its outcome agrees with its job; and every line of a live log was passed within its lease, to a Fleet Owner, of a live device, within the bounds, with nothing after its end.
`;
emit('README.md', md);
