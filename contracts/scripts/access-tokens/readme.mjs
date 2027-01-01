// Generates README.md from profile.json and the case files. Run by gen-access-tokens.mjs.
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
const open = P.open_choices.map((o) => `| ${o.question} | ${o.options.map((x, i) => `${i + 1}. ${x}`).join('<br>')} | ${o.recommendation} |`).join('\n');
const days = (s) => (s % 86400 === 0 ? `${s / 86400} days` : s % 3600 === 0 ? `${s / 3600} hours` : `${s} s`);
const OPENS = { api: 'the facade\'s API routes in its areas, as the minting account', hold: 'the device\'s hold socket', dfu: 'the device\'s DFU package fetch' };
const classRows = P.classes.map((x) => `| \`${x.class}\` | ${x.minted_by.map((m) => m.replaceAll('_', ' ')).join(', ')} | ${x.bound_to} | ${x.opens.map((o) => OPENS[o]).join('; ')} | ${days(x.default_s)} | ${days(x.cap_s)} |`).join('\n');
const errs = Object.entries(P.errors).map(([k, v]) => `\`${k}\` ${v}`).join(', ');

const md = `# Access tokens contract v1 (draft)

How the three kinds of token a Deployment hands out are minted, listed, revoked and checked: an **agent** token, with which a tool uses the API as the Instance Admin who minted it, and the **bridge** and **connector** tokens that open one device's hold socket ([\`connector-hold/v1\`](../../connector-hold/v1/README.md)). It also states how an agent token reaches the core: through the session lookup, as a second kind of credential ([\`session-lookup/v1\`](../../session-lookup/v1/openapi.yaml), major ${P.session_lookup_major}).

**Draft, implemented in part, not deployed.** The public core in \`core/\` implements \`mintToken\`, \`listTokens\` and \`revokeToken\` and the checks of bridge and connector tokens (\`core/README.md\`, "Access tokens"); no deployment is recorded, and no other Backend implements it. The cases here are synthetic and run against a reference model of the token tables, never a real Backend, socket or database. Version \`${P.version}\`. The ids and the secrets in the cases are made up: a secret here is a counter written as 64 hexadecimal digits, never anything drawn at random.

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`openapi.yaml\` | The three operations (mint, list, revoke), their requests and answers, and the error codes. |
| \`profile.json\` | The contract as data: the classes and their bounds, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks and what is not established. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/token.schema.json\` | A token's record, as a list shows it: never the secret or its hash. |
| \`schemas/audit-entry.schema.json\` | An audit entry of a mint, a revoke or a write made with an agent token. |
| \`fixtures/examples.json\` | A golden audit entry, two golden records and ${nInvalid} documents the two schemas must refuse. |
${fixtureNames.map((f) => `| \`fixtures/${f}\` | An answer the cases produce, validated against the schema of the operation that returns it. |`).join('\n')}
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
| \`cases/world.json\` | The synthetic world every case starts from. |
| \`cases/agent.json\` | ${counts['agent.json']} cases: agent tokens: the mint, the bounds, the areas and the access, expiry, revocation, the live check, the rate limit, the last use, the fleet bound. |
| \`cases/bridge.json\` | ${counts['bridge.json']} cases: bridge tokens: who mints them, the hold socket of one device, expiry, revocation and its frame, the live check, enrolment and retirement, the fleet bound. |
| \`cases/connector.json\` | ${counts['connector.json']} cases: connector tokens: who mints them, the hold socket and the DFU fetch, the live check of the minter's role, an owner removed and a fleet transferred. |
| \`cases/shared.json\` | ${counts['shared.json']} cases: the list and the revoke by id, the minter's only, and the one refusal at every way in. |
| \`cases/lookup.json\` | ${counts['lookup.json']} cases: an agent token through the session lookup. |

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one against \`access-tokens-reference.mjs\`. \`node scripts/gen-access-tokens.mjs --check\` fails when the generated files differ from what the sources produce, and \`node scripts/mutation-access-tokens.mjs\` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## The three classes

| Class | Minted by | Bound to | Opens | Default life | Cap |
| --- | --- | --- | --- | --- | --- |
${classRows}

Every class: a mint without an expiry gets the default; one above the cap or below the floor of ${P.parameters.expiry_floor_s} seconds is refused with 422 \`invalid_expiry\`, never clamped; no class has a token that lasts until revoked (\`at-expiry-default\`, \`at-expiry-bounds\`).

An agent token's areas are ${list(P.areas)}, the capabilities of a session lookup's Caller, and its access is ${list(P.access)}.

## The secret

256 random bits, written \`mtk_\` and 64 lowercase hexadecimal digits (\`${P.secret_pattern}\`). It is returned once, in the answer of the mint, and never again; only its SHA-256 is stored (\`at-secret-once\`). A list shows ${list(['id', 'class', 'label', 'binding', 'fleet_id', 'minted_by', 'created_at', 'expires_at', 'last_used_at', 'revoked_at', 'revoked_reason'])} and, for an agent token, \`rate_limit_per_min\`; never the secret or its hash (\`at-list\`). A bridge or connector token revoked because its minter lost access (\`minter_lost_role\`, \`fleet_transferred\`) is still listed, with \`device_id\` null: the device now answers to someone else. The validator fails a case when a secret it saw minted, or its hash, is in any other answer, an audit entry, the revocation feed or a frame.

## Minting is a person's act

\`mintToken\`, \`listTokens\` and \`revokeToken\` take a browser session (the Reader API's cookie and CSRF token) and nothing else. A token presented to any of them, of any class, known or not, with a session beside it or not, is refused with 403 \`token_cannot_mint\` before anything else is looked at (\`at-no-token-mint\`). No token can mint its own successor, or any other token.

## Every use is checked live

Each use asks the tables, with no cache (\`at-live-check\`): not expired, not revoked, and the binding still valid. For an agent token the minting account must still be enabled and an Instance Admin (\`at-agent-live\`); for a bridge token the minter must still hold the device as its assigned user, an owner of its fleet or an Instance Admin (\`at-bridge-live\`); for a connector token the minter must still be an owner of the device's fleet or an enabled Instance Admin (\`at-connector-live\`). An unknown, expired, revoked or unbound token gets one answer at each way in: 401 \`unauthenticated\` at the facade, 403 before accept at the hold socket, 404 at the DFU package fetch (\`at-indistinguishable\`).

An agent token has a per-minute limit, ${P.parameters.rate_default_per_min} by default and at most ${P.parameters.rate_cap_per_min} (\`at-rate-limit\`). \`last_used_at\` moves at most once in ${P.parameters.last_used_granularity_s} seconds (\`at-last-used\`).

A mint may name one fleet: the token then opens nothing outside it (\`at-fleet-bound\`). This is how a credential handed to a tool for a test fleet is kept from every other fleet.

## Revocation

A revoke takes effect at once (\`at-revoke\`). An agent token ends on the session lookup's revocation feed with the reason \`revoked\`; a hold socket open on a bridge or connector token gets \`{"type":"refused","reason":"connector token revoked"}\` and close 1008 (\`at-revoke-signal\`). Tokens also end, in the same step as the change and each with its own audit entry, when ${list(P.revoke_reasons.filter((r) => r !== 'revoked'))} (\`at-cascade\`, \`at-minter-lost-role\`, \`at-fleet-transferred\`):

- an enrolment revoked or a device retired ends every token bound to the device;
- an account disabled ends every token it minted;
- a person's role in a fleet removed ends every bridge and connector token they minted for that fleet's devices;
- a person's assignment of a device ended, or the device assigned to someone else, ends every bridge and connector token they minted for that device;
- a fleet transferred ends every bridge and connector token for its devices, whoever minted it, an Instance Admin included.

## Each person sees and revokes their own tokens

A list shows the caller only the tokens they minted, and a revoke by id works only on them, whoever the caller is, an Instance Admin and a fleet owner included (\`at-list\`, \`at-revoke\`). Anyone else's token id is 404 \`not_found\`, the answer for a token that does not exist, so the device ids of an assignee's tokens are shown to no one else (\`dc-minter-only\`). An owner or an Instance Admin still cuts off another person's bridge or connector token, through the device or the person: revoking the device's enrolment, retiring the device, removing the person's role in the fleet or ending their assignment of the device revokes it in the same step (\`at-cascade\`, \`at-minter-lost-role\`).

## Agent tokens through the session lookup

A facade that receives \`Authorization: Bearer <token>\` passes it to \`/lookup\` with \`credential_kind: agent_token\` (the default stays \`cookie\`). The core answers a \`Caller\` with \`credential: agent_token\` and the token's id as \`session_ref\`; every capability outside the token's areas is \`forbidden\`, and a \`write\` lookup with a \`read\` token is \`Denied\` \`out_of_scope\` (\`at-lookup-agent\`, \`at-lookup-scope\`). There is no Origin or CSRF check for a bearer: it is not an ambient credential, and the facade never sets a cookie for one (\`at-lookup-no-csrf\`). Every later core call carries the ref, so the core keeps scoping each operation itself. The lookup steps of the cases are checked against the session lookup contract's own \`LookupRequest\`, \`Caller\`, \`Denied\` and \`RevocationItem\` schemas.

## The area of each route

Each route of the facade belongs to exactly one area, and no other area stands in for it: a token with \`admin\` alone is 403 \`forbidden\` on a \`fleet\` route (\`at-agent-live\`). \`listJobs\`, \`getJob\`, \`listEnrolments\` and \`getEnrolment\` of the device management contract belong to \`fleet\`; \`getBrokerStatus\` and \`readEvents\` of the Admin API belong to \`admin\`. The area opens the route only: the answer is what the token's account may see, less what is outside the token's fleet when it names one, and a fleet-bound token never opens those two, which are the whole Deployment's and the whole instance's.

## Audit

Every mint and every revoke writes one audit entry: the actor, the class, the token id, the binding, the fleet and the expiry, and for a revoke the reason; never the secret (\`at-audit\`). A write made with an agent token is audited with the token id beside the account (\`at-audit-write\`).

## Errors

${errs}. The body is the Reader API's: \`{code, message, request_id, retryable}\`; only \`rate_limited\` is retryable, and it carries \`Retry-After\`.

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

${P.open_choices.length ? `| Question | Options | Recommendation |\n| --- | --- | --- |\n${open}` : 'None.'}

## How an implementation replays the cases

\`access-tokens-reference.mjs\` is the reference model: the token tables, the mint, list and revoke, the live check, the three ways in (\`use\` steps \`via\` \`api\`, \`hold\` and \`dfu\`), the session lookup of an agent token and the changes of the world that end tokens, over a synthetic world of accounts, fleets, devices and DFU jobs with a counter of seconds. \`validate-access-tokens.mjs\` replays every case against it. A case step names an actor and an operation and expects a status, an error code and a subset of the body; a \`use\` step presents a token at one way in; a \`world\` step makes a change another contract owns (an account disabled, an owner removed, a fleet transferred). An implementation replays the same case files through an adapter. After every step the validator checks what must always hold: no secret or hash where it must not be, every lifetime within its class's bounds, and one audit entry per mint and per revoke.
`;
emit('README.md', md);
