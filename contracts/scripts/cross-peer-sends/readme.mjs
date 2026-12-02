// Generates README.md from profile.json and the case files. Run by gen-cross-peer-sends.mjs.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DIR, emit, readJson } from './common.mjs';

const P = readJson('profile.json');
const counts = Object.fromEntries(readdirSync(join(DIR, 'cases')).filter((f) => f.endsWith('.json') && !f.includes('schema')).map((f) => [f, readJson(`cases/${f}`).cases.length]));
const total = Object.values(counts).reduce((a, b) => a + b, 0);
const nInvalid = Object.keys(readJson('fixtures/examples.json').invalid).length;
const rules = P.rules.map((r) => `- \`${r.id}\`: ${r.text}`).join('\n');
const decisions = P.decisions.map((d) => `- \`${d.id}\` (${d.by}). ${d.decision} Rules: ${d.rules.map((r) => `\`${r}\``).join(', ')}.`).join('\n');
const risks = P.residual_risks.map((r) => `- ${r}`).join('\n');
const needs = P.needs_from_other_contracts.map((n) => `- **${n.contract}:** ${n.need}`).join('\n');
const notEst = P.not_established.map((n) => `- ${n}`).join('\n');
const unchanged = Object.entries(P.unchanged).map(([k, v]) => `- **${k.replaceAll('_', ' ')}:** ${v}`).join('\n');
const open = P.open_choices.length
  ? P.open_choices.map((o) => `| ${o.question} | ${o.options.join('; ')} | ${o.recommendation} |`).join('\n')
  : null;

const md = `# Cross-peer sends contract v1 (draft)

The one shared rule for how the peers of a Deployment treat a send attempt: how two peers recognise it as the same attempt, which single peer transmits it when more than one has accepted it, what a partition does to an attempt in flight, why an uncertain attempt is never retried on another peer, and how peers of different versions of this and of the citing contracts read each other. The other contracts cite it and do not restate it.

**Draft, interface only; target, not built.** No Backend implements any of it. The cases are synthetic and run against a fake world of peers, origin connections, federation links and radio transmissions, never a real Backend, a real federation transport or a real radio. Version \`${P.version}\`. The ids in the cases are made up.

It changes none of the contracts it is cited by ([Reader API](../../reader-api/v1/openapi.yaml), [endpoint discovery](../../endpoint-discovery/v1/README.md), [job lifecycle](../../job-lifecycle/v1/README.md), [device dispatch](../../device-dispatch/v1/README.md)). It states, in one place, what they each assume of the peers behind them.

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`profile.json\` | The contract as data: the tiers, states and reasons, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks and what is not established. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/attempt-record.schema.json\` | The record a peer federates about an attempt it accepted. |
| \`fixtures/examples.json\` | A golden record, two a reader must tolerate and ${nInvalid} the schema must refuse (among them two instance ids that UTF-16 and code-point order sort differently). |
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
| \`cases/selection.json\` | ${counts['selection.json']} cases: which peer transmits when more than one accepted the attempt, and what a peer with no origin does. |
| \`cases/partition.json\` | ${counts['partition.json']} cases: an attempt in flight in a partition, reconvergence, the one duplicate the contract cannot prevent, and a peer that never comes back. |
| \`cases/retry.json\` | ${counts['retry.json']} cases: a repeat to the same peer, a repeat that reaches another peer, a conflicting body, another identity, a client that breaks the bound rule. |
| \`cases/compat.json\` | ${counts['compat.json']} cases: unknown fields and states, minor, major and draft differences. |
| \`cases/invariant.json\` | ${counts['invariant.json']} case: three peers, three attempts, each sent once. |

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one. \`node scripts/gen-cross-peer-sends.mjs --check\` fails when the generated files differ from what the sources produce.

## Terms

- **Peer:** a full Backend instance of one Deployment, with its own database and a stable instance id. An instance id is ASCII (letters, digits, dot, underscore, hyphen) and two are compared by code point (\`xp-order\`). The record schema refuses any other id, because UTF-16 order and code-point order disagree for some characters (U+1F600 sorts before U+FF5E by UTF-16 code unit and after it by code point), and two implementations would then pick different winners.
- **Origin:** what transmits a message: the assigned Companion, or a Repeater Gateway. A peer holds an origin when it has a live connection to it. A device has one live connection at a time, so normally one peer holds it.
- **Accept:** to create the attempt in answer to a send request, with 201.
- **Record:** what a peer federates about an attempt it accepted (\`schemas/attempt-record.schema.json\`). A peer keeps its own record and the copies of the others'.

## Attempt identity

An attempt is identified across peers by its **key**: \`deployment_id\`, \`identity_id\` and \`client_attempt_id\` (\`xp-key\`). The Reader API already requires the Idempotency-Key to equal the client attempt id, so the same attempt reaches any peer under the same key. The attempt id each peer makes for itself (the \`id\` of the Reader API's send attempt) is local: it is never compared and never leaves the peer.

The record also carries \`body_digest\`, \`sha256:\` and the lower-case hex SHA-256 of the canonical form of the request body. The canonical form is RFC 8785 (JCS), the same one the [coverage ingestion](../../coverage-ingestion/v1/README.md) contract uses for its record digest: keys in UTF-16 code unit order, numbers as ECMAScript writes them (5.0 is 5), no white space. Two records with the same key and different digests are the idempotency conflict the Reader API already defines, now seen across peers (\`xp-digest\`, \`xp-conflict\`): a peer that holds either record answers a new request for it with 409; a peer that finds the conflict among its own and a federated record marks its own conflicted and never transmits it. The view is \`unknown\`, never failed.

## Which peer transmits

An attempt is **bound** to the peer that accepted it (\`xp-bound\`). A peer that only holds a copy never transmits (\`xp-remote-never\`), and answers a request for it from the copy as an idempotent repeat (\`xp-read-through\`).

Only when more than one peer has accepted the same attempt does a choice arise. It is deterministic and made from fields that never change once a record is published (\`xp-select\`, \`xp-transmitted-first\`, \`xp-no-origin\`). Each record carries \`tier_at_accept\`, written when the peer accepts the attempt and never updated: 1 if the peer held the assigned Companion's live connection then, 2 if it held a live eligible gateway connection, 0 if it held neither.

1. If any record is \`transmitted\`, the attempt has been sent: the lowest instance id among those is the winner and nobody else transmits.
2. Otherwise, among the records in \`accepted\`, the best \`tier_at_accept\` wins (1, then 2, then 0), and ties go to the lowest instance id.
3. The winner transmits as soon as it holds a live eligible origin, and until then holds. Every other peer marks its own record \`superseded\`, names the winner and never transmits, whether or not it holds an origin now. A peer's live connections are not an input, so two peers that hold each other's records agree whatever their connections do afterwards: a Companion that connects to the loser later does not make the loser send.

The winner transmits through the origins it holds, with the rounds, the observation window and the acknowledgement rule of the device dispatch contract. **There is no coordination round** (\`xp-no-round\`, \`xp-supersede\`): no peer asks another, waits for another or locks anything. A peer that has not yet received the other's record decides alone, from its own, which is the residual risk below.

A record is federated with a higher \`rev\` each time it changes (a transmission, a yielding). Version 1 defines no hand-off: a peer that accepted an attempt but holds no origin does not pass it to the peer that does (\`xp-no-forward\`, \`dc-no-handoff\`).

## The invariant

**No duplicate RF** (\`xp-invariant\`): for each attempt key, the radio log holds at most one transmission. The validator reads the fake world's radio log after every step of every case and fails a case that shows two, unless the case names the attempt as one that shows what the contract cannot prevent (\`allow_duplicate\`, and then it must assert the duplicate). An implementation states the same property over its own transmission records: group by key, count at most one.

**What a peer shows** (\`xp-view\`). A peer shows an attempt as queued only while it holds its own record of it, accepted. A peer that holds only copies, or whose own record is superseded, shows it as sent when any record says so, and otherwise as unknown: it must not promise a send it does not control.

## A partition

A partition is a federation link that is down. Nothing is coordinated in it, so nothing is waited for.

- **In flight.** An attempt accepted by a peer stays bound to it. The peer transmits through its own origins as it would without the partition, and the other side never transmits it: it has no record of it, or only a copy (\`xp-bound\`, \`xp-remote-never\`).
- **Learning.** When federation delivers the record, the other peer holds a copy and answers from it. It never takes the attempt over, whatever the state of the first peer and however well placed it is itself (\`xp-no-takeover\`): the first peer may have sent it already.
- **Both accepted.** If both peers accepted the attempt while partitioned (a client that did not keep the endpoint discovery rule to post only to the instance an attempt is bound to), then at reconvergence each peer applies the same rules to the records it now holds (\`xp-reconverge\`). A peer that has not transmitted either transmits, as the chosen peer, or becomes superseded.
- **Residual risk, stated plainly.** If both peers had already transmitted before reconvergence, the attempt was sent twice, and nothing in this contract could have prevented it: preventing it takes a coordination round, which would stop every send for the length of a partition and is the cost \`dc-deterministic\` refuses. What the contract does is keep each peer's record intact and show the duplicate: the merged view reports the sum of the records' \`transmissions\` and \`duplicate_transmission\` (\`xp-duplicate-evidence\`). Federation lag has the same effect as a partition for the moment it lasts.

## No uncertain retry on another peer

An ambiguous outcome (an answer lost, a 5xx, a connection that dropped) is answered only by repeating the same attempt to the peer that holds it, which acts once and returns the existing attempt (\`xp-same-peer-repost\`). This is the Backend side of the endpoint discovery rule that an ambiguous attempt is posted again only to the instance it is bound to, at most twice. No peer asks another to send, and none re-dispatches an attempt another accepted (\`xp-no-forward\`, \`xp-no-takeover\`). A new attempt is the user's act.

## Compatibility

Versions are \`MAJOR.MINOR.PATCH\`, with \`-draft.N\` on a draft. Every record names the version of its maker in \`contract\`.

- **Released versions of one major** read each other whatever the minor and patch numbers (\`xp-compat-minor\`). A minor version may add optional fields and new states. It may not change which peer is chosen, so a change of the selection rule is a major version (\`selection_rule\` names it).
- **An unknown field** is ignored, and the record is stored and relayed as received, every field kept (\`xp-compat-fields\`).
- **An unknown state** is taken as possibly transmitted: the peer does not transmit, does not supersede itself, shows the attempt as \`unknown\` and decides again when the record changes (\`xp-compat-state\`, \`dc-hold\`). A minor version that adds a state is safe for older peers for this reason, and only for this reason.
- **Another major version** is not read: the peer holds (\`xp-compat-major\`).
- **A draft** is compatible only with the identical draft (\`xp-compat-draft\`).

Holding costs liveness and never correctness: two incompatible peers that both accepted an attempt leave it unsent, and the user sees it unsent.

**How the other contracts cite this one.** A contract names this one by directory and version (\`cross-peer-sends/v1\`) and states only what it adds. A change of this contract that is not breaking is a minor version and changes no citing contract; a breaking change is a new major version in a new directory, and each citing contract then names it in a version of its own. The three citing contracts today say so in one line each.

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

${open ? `| Question | Options | Recommendation |\n| --- | --- | --- |\n${open}` : 'None. Which peer transmits is the Backend\'s choice by the standing architecture decisions (the Backend owns origin selection and sequencing, and never double-sends silently); the rule above follows them and adds only the instance id as the last tie-break, which is not a product matter.'}

## How an implementation replays the cases

\`cross-peer-sends-reference.mjs\` is the fake peer and the fake world: peers with origin connections, federation links that are up or cut, and a radio log. \`validate-cross-peer-sends.mjs\` replays every case against it. A future implementation replays the same case files through an adapter for the verbs a case uses: \`post\` (a send request to a peer, with the option not to dispatch yet, and the option to lose the answer), \`dispatch\` (the peer decides now), \`origin\` (an origin connects or drops), \`cut\` and \`heal\` (a federation link), \`sync\` (federation delivers what each side holds, then each peer decides again), \`read\` (the attempt as the peer shows it), \`rf\` (the radio log for one attempt), \`stored\` (a copy a peer holds) and \`forge\` (a record changed as a newer implementation would make it). An implementation that passes them has the same decisions, record for record. The mutation script \`scripts/mutation-cross-peer-sends.mjs\` breaks the reference and the checks one rule at a time and requires a test to fail for each.
`;
emit('README.md', md);
