// Generates README.md from profile.json and the case files. Run by gen-federation.mjs.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DIR, emit, readJson } from './common.mjs';

const P = readJson('profile.json');
const counts = Object.fromEntries(readdirSync(join(DIR, 'cases')).filter((f) => f.endsWith('.json') && !f.includes('schema')).map((f) => [f, readJson(`cases/${f}`).cases.length]));
const total = Object.values(counts).reduce((a, b) => a + b, 0);
const ex = readJson('fixtures/examples.json');
const nInvalid = Object.values(ex.invalid).reduce((n, g) => n + Object.keys(g).length, 0);
const rules = P.rules.map((r) => `- \`${r.id}\`: ${r.text}`).join('\n');
const decisions = P.decisions.map((d) => `- \`${d.id}\` (${d.by}). ${d.decision} Rules: ${d.rules.map((r) => `\`${r}\``).join(', ')}.`).join('\n');
const risks = P.residual_risks.map((r) => `- ${r}`).join('\n');
const needs = P.needs_from_other_contracts.map((n) => `- **${n.contract}:** ${n.need}`).join('\n');
const notEst = P.not_established.map((n) => `- ${n}`).join('\n');
const unchanged = Object.entries(P.unchanged).map(([k, v]) => `- **${k.replaceAll('_', ' ')}:** ${v}`).join('\n');
const kindRows = P.kinds.map((k) => `| \`${k.kind}\` | ${k.entity_id} | ${k.merge}${k.terminal ? ` (terminal: ${k.terminal})` : ''}${k.order ? ` (${k.order.join(' < ')})` : ''} | ${k.tombstone ? 'yes' : 'no'} | ${k.carries} |`).join('\n');
const notRows = P.not_federated.map((n) => `| \`${n.item}\` | ${n.why} |`).join('\n');
const refusals = P.refusals.map((r) => `\`${r}\``).join(', ');
const open = P.open_choices.map((o) => `| ${o.question} | ${o.options.map((x, i) => `(${String.fromCharCode(97 + i)}) ${x}`).join('; ')} | ${o.recommendation} |`).join('\n');
const caseRows = [
  ['envelope.json', 'the envelope, the origin and its sequence, the kinds, what is refused (a bad id, an unknown origin, a secret, a kind that never leaves its instance, another Deployment), duplicates'],
  ['conflict.json', 'a conflict rule of each kind, a tombstone and its replay, and the check that 25 random orders of the same events give one state'],
  ['catchup.json', 'chunked catch-up, the bounds of a page, a bad cursor, an expired cursor and the snapshot that follows, what a snapshot keeps'],
  ['auth.json', 'an unauthenticated peer, a peer of another Deployment, an unknown or revoked instance, a bad signature, a wrong audience, a stale timestamp, a replayed nonce, an answer signed by the wrong key'],
  ['revocation.json', 'revocation reaching a peer, the 3600-second bound at its edge, a partition, a peer that converges with one peer, a peer with no peers, a credential at an isolated peer'],
  ['compat.json', 'an older peer meeting a newer field, a newer kind and a newer operation, a different major, a different draft, two released versions'],
  ['attempts.json', 'the attempt record carried with every field, revisions out of order, a partition with two acceptances, and the pointer to a winner whose record has not arrived'],
  ['retire.json', 'retirement with and without the owner confirmation, the acknowledgement of a remaining peer, the wipe and what it leaves, a peer retired while out of reach'],
].map(([f, t]) => `| \`cases/${f}\` | ${counts[f]} cases: ${t}. |`).join('\n');

const md = `# Federation contract v1 (draft)

How the peers of one Deployment keep one application state: which things are federated and which are not, the event one peer makes and every peer relays, how concurrent changes are decided so that every peer ends with the same state, how a peer catches up (cursors, snapshots, tombstones), how one instance proves itself to another, how a revocation travels and what bounds it, how peers of different versions read each other, how the attempt record of the cross-peer sends contract is carried, and how a peer is retired and its data wiped.

**Draft, interface only; target, not built.** No Backend implements any of it. The cases are synthetic and run against a fake world of peers, a clock the cases move and federation links that are up or cut, never a real Backend, network or key. Version \`${P.version}\`. The ids in the cases are made up. Joining a peer, cold recovery and a change of profile that keeps the Deployment identity are not here (see \`fd-retire-scope\`).

It builds on three contracts and changes none of them: the catch-up model of [coverage ingestion](../../coverage-ingestion/v1/README.md) (events, opaque cursors with an epoch, chunked pages, expired cursors, tombstones, convergence that does not depend on order, and no database copying), the instance identity, keys, catalogue and 3600-second limit of [endpoint discovery](../../endpoint-discovery/v1/README.md), and the attempt record of [cross-peer sends](../../cross-peer-sends/v1/README.md).

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`profile.json\` | The contract as data: the kinds and their merge rules, what is not federated, the parameters, the refusals, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks and what is not established. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/event.schema.json\` | The application-state event. |
| \`schemas/entities.schema.json\` | The data of the kinds, as far as the contract fixes it. The attempt kind uses the schema of the cross-peer sends contract. |
| \`schemas/registry.schema.json\` | The data of a \`peer\` entity: active, retiring, retired, with the owner confirmation and the acknowledgement. |
| \`schemas/page.schema.json\` | A page of the log and a page of a snapshot. |
| \`schemas/request-auth.schema.json\` | The authentication a federation request carries. |
| \`fixtures/examples.json\` | A golden event of each kind, the pages, the request authentication and the registry data, three events a reader must tolerate and ${nInvalid} documents the schemas must refuse (among them instance ids that UTF-16 and code-point order sort differently). |
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
${caseRows}

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one. \`node scripts/gen-federation.mjs --check\` fails when the generated files differ from what the sources produce.

## Terms

- **Peer:** a full Backend instance of one Deployment, with its own database and a stable instance id. An instance id is ASCII (letters, digits, underscore, hyphen, at most 64) and two are compared by code point.
- **Origin:** the peer that made an event. **Relay:** passing on an event made elsewhere.
- **Event:** one change to one entity, made by one origin (\`fd-envelope\`). **Entity:** a thing with an id in one of the kinds. **State:** what a peer derives from the set of events it holds (\`fd-fold\`).
- **Converged with a peer:** having read that peer's log to its end, in answers that verified (\`fd-relay\`).
- **Held:** stored and relayed but not applied, because the peer does not know the kind or the operation (\`fd-compat-kind\`).

## What is federated, and what is not

The federated kinds are the application state that every peer must agree on (\`fd-kinds\`). An entity has one id, and a change to it is an event.

| Kind | Entity id | Conflict rule | Tombstone | Carries |
| --- | --- | --- | --- | --- |
${kindRows}

**Not federated** (\`fd-not-federated\`, \`fd-no-secrets\`). These never leave the instance that holds them. An event naming one of these kinds is refused \`not_federated\`: it is not stored and not relayed. An event whose data has a field with a secret's name, at any depth, is refused \`secret_field\`. The name is judged by its whole segments, split at underscores, hyphens, spaces and changes of case: refused are a segment \`secret\`, \`password\`, \`passphrase\`, \`passwd\` or \`seed\`, \`token\` as the last segment, \`private\`, \`api\`, \`signing\`, \`access\`, \`auth\` or \`session\` directly before \`key\`, and \`key\` directly before \`material\` (so \`secret\`, \`api_token\`, \`private_key\`, \`auth_secret\` and \`access_key\` are refused). Carried are \`private\`, \`private_channel_id\`, \`token_count\`, \`seeded_at\` and a field called \`key\`.

| Kind that is refused | Why |
| --- | --- |
${notRows}

The fields of each entity beyond the ones the schemas name belong to the core and are relayed intact. This contract fixes only what a conflict rule or a check reads.

## The event

\`\`\`
{ contract, deployment_id, origin, origin_seq, id, kind, entity_id, op, lamport, data }
\`\`\`

\`id\` is the origin, a colon and \`origin_seq\`. An origin numbers its events 1, 2, 3 with no gap and writes only its own (\`fd-origin-seq\`); a peer relays the events of every origin and rewrites none. \`lamport\` is above every clock the origin had seen when it made the event (\`fd-lamport\`): a change made after seeing a value is ordered after it, and no wall clock enters. The order of two events is their **stamp**: the clock, then the origin by code point, then the sequence (\`fd-order\`); no two events share a stamp. \`op\` is \`put\` or \`tombstone\`. An event with a new field is stored and relayed as it came (\`fd-compat-fields\`).

An event is refused when its id is not its origin and sequence or its fields are not those above (\`bad_event\`), when its origin is unknown (\`unknown_origin\`, \`fd-origin-known\`), when it is of another Deployment (\`foreign_deployment\`), when the same id is held with other content (\`event_conflict\`, \`fd-idempotent\`), and, for an \`attempt\`, when its origin is not the peer the record names (\`origin_mismatch\`, \`fd-attempt-writer\`).

## One state from one set of events

The state of a peer is the fold of the events it holds (\`fd-fold\`). Every rule below picks between two events by a total order, so the result is the same whatever order the events arrive in and however often: there is no coordination and no peer waits for another. The conformance run delivers the same events to a fresh peer in 25 random orders with repeats and requires one state, the state the peers hold.

- \`fd-lww\`: for \`user\`, \`membership\`, \`assignment\` and \`setting\` the higher stamp wins. An assignment is keyed by its device, so a device has one assignee. The \`user\` record says that the account exists and its roles and **never whether it is disabled**, so no edit of it can undo a disable.
- \`fd-sticky\`: a revoked \`credential\` and a withdrawn \`consent\` win over anything else, whatever the stamps. They are never restored: a new credential has a new id.
- \`fd-grow-only\`: a \`revocation\` is never removed and cannot be tombstoned. \`fd-lift\`: a disable is a \`revocation\` naming the user; re-enabling is a \`lift\`, a grow-only event that names the id of the revocation it lifts (\`revocation_id\`), and only a lift ends a revocation. A lift may name only a revocation of a user: a lift of a credential's revocation is refused \`bad_event\` where it would be made and ignored where it is received, so a revoked credential stays revoked. A user is authorized when the user record exists and no revocation naming the user is unlifted, so a concurrent role edit with any stamp, delivered in any order, cannot re-enable. Disabling again is a new revocation with a new id.
- \`fd-immutable\`: a \`message\` is written once; of two for one id the lowest origin and sequence stays.
- \`fd-single-writer\`: an \`attempt\` record has one writer; the higher \`rev\` stays.
- \`fd-monotone\`: a \`peer\` entity goes active, retiring, retired and never back.
- \`fd-removal\`: removing a member, unassigning a device and resetting a setting are **ordinary puts** (\`removed\` true, a null user, the default value) under the normal rule, not tombstones: a later put with a higher stamp brings each back, and these kinds cannot be tombstoned (\`fd-tombstone-kinds\`).
- \`fd-tombstone-final\`: the **permanent** tombstones are the deletion of a \`user\`, a \`credential\`, a \`consent\` record and a \`message\`, entities whose id is never reused. Such an entity stays deleted, whatever put arrives, before or after. \`fd-deleted\`: the peer that would make a put for it refuses with 409 \`deleted\` and makes no event, so no caller gets a 201 that changed nothing; a put made by another peer before it knew of the deletion is stored and changes nothing. Revoking a credential and withdrawing consent are puts (final by \`fd-sticky\`), not deletions. \`fd-tombstone-keep\`: in version 1 a permanent tombstone is kept for the life of the Deployment.

The losing event stays in the logs; it is not in the state. A concurrent edit is therefore lost without a trace in the state (see the risks).

## Catching up

A peer keeps a log of every event it has accepted, its own and relayed ones, in the order accepted (\`fd-log\`), and serves all of it, so an event reaches a peer that cannot reach its origin through any peer that can reach both (\`fd-relay\`). Peers exchange these events and nothing else: no database file, table or broker message is a federation mechanism (\`fd-no-db-copy\`). A federation route is never forwarded by a Proxy, never served to a Reader and never on a public route list.

- \`GET /api/federation/v1/events?after=<cursor>&limit=<n>\` returns \`{events, next_cursor, has_more}\` (\`schemas/page.schema.json\`). The cursor is opaque and names the log's epoch and a position. \`limit\` is 1 to 500, 100 when absent (\`bad_request\` otherwise); a value that is not a cursor is \`bad_cursor\` (\`fd-cursor\`). A reader that stops mid-way resumes from \`next_cursor\` and loses nothing (\`fd-page\`).
- A cursor from before the log was rebuilt (compaction) is 410 \`cursor_expired\` (\`fd-expired\`). A reader with no cursor for a peer, or a dead one, takes a **snapshot** first: \`GET /api/federation/v1/snapshot\` returns, in pages, the compacted log: the winner of each entity or its first tombstone, and every held event, with a \`vector\` of per-origin counts and the \`resume_cursor\` to read events from (\`fd-snapshot\`). Applying a snapshot is applying events by the same rules. A peer counts, for each origin, the highest sequence it holds with no gap below it; a snapshot's vector raises the count for the events it replaced (\`fd-vector\`).

## Mutual instance authentication

**Signed requests, not mutual TLS** (\`dc-signed-request\`). The keys the peers hold are the Ed25519 instance keys of the endpoint catalogue, which sign identity answers and grants; they are not certificates. A federation request may cross a hop that terminates TLS, and a certificate does not bind a request to its audience, path and a nonce. https still protects the transport. Every request carries the authentication of \`schemas/request-auth.schema.json\`: the contract version, the Deployment id, the sender, the audience, the method, the path with its query, the digest of the body, a timestamp and a nonce, and a signature of the sender's instance key over the canonical form (RFC 8785) of the rest (\`fd-auth-signed\`). The answer is signed too, over the answering instance, the audience, the request's nonce, the status and the digest of the body; a client that cannot verify it with the key the catalogue lists for the instance it asked discards it and counts no convergence (\`fd-auth-response\`).

Refusals, in the order a peer applies them (\`fd-auth-required\`, \`fd-auth-keys\`, \`fd-auth-deployment\`): 401 \`unauthenticated\` (none), 403 \`foreign_deployment\`, 426 \`incompatible_version\`, 403 \`unknown_instance\` (the catalogue does not list it), 403 \`instance_revoked\`, 401 \`bad_signature\` (a signature that does not verify, or a path or method other than the one signed), 403 \`wrong_audience\`, 401 \`stale_timestamp\` (more than 300 seconds from the receiver's clock), 401 \`replayed_nonce\` (a nonce from that sender in the last 600 seconds), and last 403 \`peer_retired\` (a peer the registry shows retired, which has proved who it is and is served only its retirement). A catalogue of a lower version than the one held is not taken (\`catalogue_rollback\`). A request that names another Deployment gets nothing but the refusal. The client side adds \`bad_response_signature\`. Keys come from the catalogue and from nowhere else.

## Revocation and its bound

A revocation is an ordinary event (\`fd-revoke-propagate\`): a \`revocation\` (which is how a user is disabled), a credential revoked or a consent withdrawn. It reaches every peer that converges with a peer that holds it, through relay if the origin is out of reach. A user is authorized at a peer when the peer holds the user, not deleted, and no revocation naming the user is unlifted (\`fd-user-authorized\`).

**The bound** is endpoint discovery's, now defined on federation. The **authorization age** of a peer is the seconds since it last converged with any peer, and 0 when it has no peers; the peers counted are those its catalogue lists, not revoked there and not retired (\`fd-authz-age\`). A peer whose age is **more than 3600 seconds** is isolated from every peer: it refuses to issue or accept a session exchange grant, and refuses a send from an exchanged session, with 403 \`authorization_stale\`; it still signs in its own users, judged by its own state (\`fd-isolated\`). Convergence with one peer is enough to not be isolated. The bound applies to nothing else (\`fd-isolated-scope\`, and the first open choice): an ingestion credential or a consent is honoured until the revocation arrives.

What this does not do: a user disabled at one peer is honoured at an isolated peer for up to an hour of isolation, for sign-ins for as long as it stays isolated, and at a peer that converges for as long as it takes the revocation to arrive.

## Compatibility

Every event and request names the maker's version in \`contract\`. Released versions of one major read each other whatever the minor and patch numbers; a draft reads only the identical draft (\`fd-compat-minor\`). **An unknown field** is ignored and the event is stored and relayed as received, in the log and in snapshots (\`fd-compat-fields\`). **An unknown kind or operation** is held: stored, relayed and counted, not applied; when the peer learns the kind, the held events are applied by its rules (\`fd-compat-kind\`). **A different major** is not read: a request is refused 426, an event is refused and neither stored nor relayed (\`fd-compat-major\`). Holding costs freshness, never agreement: the peers that understand an event apply it, and the one that does not applies it later.

## Carrying the attempt record

The \`attempt\` kind carries the record of the cross-peer sends contract unchanged: one entity for each attempt key and each peer, written only by that peer (\`fd-attempt-carry\`, \`fd-attempt-writer\`). Every peer receives every record with every field, and keeps the highest \`rev\` of each (\`fd-single-writer\`), so a record is never replaced by an older revision of itself. That is what the cross-peer sends contract asked of federation.

**How a winner becomes known** (\`fd-winner-known\`, \`dc-pointer\`). A record that yielded names the peer it yielded to in \`superseded_by\`. That name is a pointer. A peer learns the winner's record only when the winner's own \`attempt\` event reaches it, from the winner or from any peer that holds it: relay carries it, so a peer that can reach the peer that yielded learns it from there. Until it does, the pointer **is not evidence** that the winner exists, has transmitted or will, and it is **never a reason to transmit** (\`fd-pointer-inert\`): not for the peer it names, when that peer holds no record of the attempt of its own (it holds a copy and never transmits), and not for any other peer. It is not a reason to hold either. The peer decides as the cross-peer sends rules decide from the records it holds, as if the pointer were not there, and reports the winner as unseen until its record arrives. The cases check that the decision is the same with and without the pointer.

## Retiring a peer

The owner decided that a retired peer's local data is wiped once its state has converged on the remaining peers, with an owner confirmation at retirement (\`dc-wipe-after-convergence\`). Federation supports it so:

1. **Confirmation** (\`fd-retire-confirm\`). Retirement is a \`peer\` event in the state \`retiring\` that carries \`confirmation\`: the administrator's id (\`by\`), the time (\`at\`) and the action \`wipe_after_convergence\`. Without it the request is refused \`confirmation_required\` and nothing is made. The interface in which an administrator gives it is not defined here.
2. **Final sequence** (\`fd-retire-final\`). The event names \`final_seq\`: the retiring peer's own last sequence when it retires itself, or, when another peer retires it because it cannot be reached, the highest sequence of its events that peer holds with no gap below it. A retiring peer originates nothing after (\`peer_retiring\`), and its events past \`final_seq\` are not applied anywhere.
3. **Acknowledgement** (\`fd-retire-ack\`, \`dc-ack-by-one\`). A remaining peer that holds every event of the retiring peer up to \`final_seq\` marks it \`retired\`, naming itself (\`acked_by\`) and its count (\`acked_seq\`). Before that the request is \`not_converged\`; a retired record whose acknowledgement is short or not by another peer is \`bad_ack\`. So the wipe may happen **only once every event the retiring peer originated has been acknowledged by at least one remaining peer**; relay carries them to the others.
4. **Wipe** (\`fd-retire-wipe\`). The retiring peer learns it is retired by reading from any remaining peer, which serves a retired peer nothing but its own retirement, signed (\`fd-retire-after\`). It wipes only when it holds the retired record naming it and has originated nothing past \`final_seq\`: its log, state, cursors, nonces, catalogue and key are removed and it serves nothing. Otherwise it answers \`not_converged\` or \`unreplicated_events\` and deletes nothing.

The remaining peers keep everything the retired peer originated up to \`final_seq\`. A retired peer is no longer counted among the peers for the authorization age. Joining a peer and cold recovery are left to the join and recovery contract.

## What stays unchanged

${unchanged}

## Needs from other contracts

${needs}

## Rules

${rules}

## Decisions

${decisions}

## Refusals

${refusals}.

## Residual risks

${risks}

## Not established

${notEst}

## Open choices for the owner

| Question | Options | Recommendation |
| --- | --- | --- |
${open}

## How an implementation replays the cases

\`federation-reference.mjs\` is the fake peer and the fake world: peers with a log, a state, a catalogue, a clock and instance keys, links that are up or cut, and a radio log for attempts. \`validate-federation.mjs\` replays every case against it. A future implementation replays the same case files through an adapter for the verbs a case uses: \`emit\` (a peer makes an event), \`inject\` (an event is handed to a peer, from another peer's log, changed or hand-made), \`pull\` and \`sync\` (a peer reads another's log from its cursor, taking a snapshot when it has none), \`cut\`, \`heal\` and \`advance\` (a link, the clock), \`compact\`, \`upgrade\`, \`catalogue\`, \`spoof\`, \`state\`, \`agree\`, \`log\`, \`have\`, \`age\`, \`authz\`, \`credential\`, \`retire\`, \`finish\`, \`wipe\`, \`registry\`, \`attempt\`, \`attempt_set\`, \`decide\`, \`dispatch\`, \`stored\`, \`rf\` and \`converge_random\`. An expectation is a subset of what the step returns. The validator also refuses a case that asserts nothing, a rule no case cites, a kind no case makes an event of, a refusal no case asserts, and checks after every step that no attempt was transmitted twice.
`;
emit('README.md', md);
