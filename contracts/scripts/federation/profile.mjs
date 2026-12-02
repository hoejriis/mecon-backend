// Generates profile.json: the contract's data, with the numbers taken from the reference. Run by gen-federation.mjs.
import { emit } from './common.mjs';
import { CONTRACT_VERSION, STALE_AUTHZ_S, SKEW_S, NONCE_TTL_S, PAGE_DEFAULT, PAGE_MAX, KINDS, NOT_FEDERATED, SECRET_FIELD_RULE, REFUSALS, GRANT_OPS, CONFIRMATION_ACTION } from '../../federation-reference.mjs';

const kindInfo = {
  user: ['the user id', 'the peer where the change is made', 'That the account exists, and its roles. Not whether it is disabled: a disable is a `revocation`. The login address and other profile fields are the core\'s and ride along in data. A tombstone is a permanent deletion.'],
  membership: ['the fleet id and the user id', 'the peer where the change is made', 'A user\'s role in a fleet. A removal is a put with `removed` true, and a later put with a higher stamp re-creates the membership.'],
  assignment: ['the device id, so a device has one assignee', 'the peer where the change is made', 'Which user a device is assigned to. An unassignment is a put with a null user, and a later put assigns the device again.'],
  setting: ['the scope and the key', 'the peer where the change is made', 'A setting of a scope that an administrator changes live. A reset is a put with `removed` true or the default value, and a later put sets it again.'],
  revocation: ['a revocation id', 'the peer where the revocation is made', 'That a user or a credential no longer has authority, and so a disable. It is never removed; only a `lift` that names it ends its effect.'],
  lift: ['a lift id', 'the peer where an administrator re-enables', 'That the revocation named in `revocation_id` no longer applies. Grow-only: a lifted revocation stays lifted, and a new revocation has a new id.'],
  credential: ['the credential id', 'the peer where the credential is made or revoked', 'A coverage ingestion credential as a record: its source, its kind and whether it is active or revoked (revoking is a put, final by the sticky rule). Never the secret. A tombstone is a permanent deletion.'],
  consent: ['the consent record id', 'the peer where the holder gives or withdraws it', 'A source\'s consent record: granted or withdrawn (withdrawing is a put, final by the sticky rule), and whether withdrawal deletes. A tombstone is a permanent deletion.'],
  message: ['the message id', 'the peer that accepted the message', 'An authorized message in the history the peers share. Written once. A tombstone is a permanent deletion.'],
  attempt: ['the attempt key and the peer id', 'the peer named in the record', 'The attempt record of the cross-peer sends contract, one per peer that accepted the attempt.'],
  peer: ['the instance id', 'any peer, with the confirmation and acknowledgement rules of retirement', 'The registry of the Deployment\'s instances: active, retiring, retired.'],
};
const kinds = Object.entries(KINDS).map(([kind, r]) => ({
  kind, merge: r.merge, tombstone: r.tombstone, ...(r.terminal ? { terminal: r.terminal } : {}), ...(r.order ? { order: r.order } : {}),
  entity_id: kindInfo[kind][0], written_by: kindInfo[kind][1], carries: kindInfo[kind][2],
}));
const notWhy = {
  session: 'A session belongs to one instance and its origin; moving between instances is the grant exchange of endpoint discovery.',
  grant_use: 'A grant is accepted once, by the audience instance, from that instance\'s own record of used grants.',
  cache: 'Peer-local caches and read models are rebuilt from the state; they are not state.',
  secret: 'Instance keys, device keys, delegated key material, sign-in links, pairing codes, credential values and continuity material are never carried.',
  connection: 'Which origin, broker or device a peer is connected to is that peer\'s own and changes by the second.',
  coverage_observation: 'Raw coverage records converge by the catch-up of the coverage ingestion contract, with their own log, cursor and tombstones.',
  rate_limit: 'Counters belong to the instance that counts.',
  nonce: 'The nonces a peer has seen are its own replay cache.',
};
const parameters = { stale_authz_s: STALE_AUTHZ_S, skew_s: SKEW_S, nonce_ttl_s: NONCE_TTL_S, page_default: PAGE_DEFAULT, page_max: PAGE_MAX };

const rules = [
  // scope and envelope
  ['fd-kinds', 'The federated kinds are `user`, `membership`, `assignment`, `setting`, `revocation`, `lift`, `credential`, `consent`, `message`, `attempt` and `peer`. Each is a set of entities with an id; a change is an event for one entity. Nothing else is federated.'],
  ['fd-not-federated', `Sessions, grant uses, caches, secrets, connection state, coverage observations, rate-limit counters and nonces never leave the instance that holds them. An event of a kind named ${NOT_FEDERATED.map((n) => `\`${n}\``).join(', ')} is refused not_federated and is neither stored nor relayed.`],
  ['fd-no-secrets', 'No event carries a secret. A field name is judged by its whole segments, not by substrings. The name is split at underscores, hyphens, spaces and changes of case, and an event whose data has, at any depth, a name with a segment secret, password, passphrase, passwd or seed, with token as its last segment, with private, api, signing, access, auth or session directly before key, or with key directly before material, is refused secret_field. A name that only contains such letters, or has a segment such as private alone, is carried: private, private_channel_id, token_count, seeded_at and a field called key. A credential is federated as a record (its source, its kind, whether it is revoked), never as its value.'],
  ['fd-envelope', 'Every event carries `contract` (the maker\'s version), `deployment_id`, `origin`, `origin_seq`, `id` (equal to origin, a colon and origin_seq), `kind`, `entity_id`, `op` (put or tombstone), `lamport` and, for a put, `data`. Any other field is allowed and is relayed.'],
  ['fd-origin-seq', 'An origin numbers its own events 1, 2, 3 with no gap and writes only its own events; a peer relays the events of every origin and rewrites none. An event whose id is not its origin and sequence, or whose fields are not those of the envelope, is refused bad_event.'],
  ['fd-origin-known', 'An event whose origin the peer does not know (it is in neither the peer\'s catalogue nor its registry) is refused unknown_origin.'],
  ['fd-attempt-writer', 'An attempt record is written only by the peer it names in `peer_id`, under the entity id of the attempt key and that peer. An event of another origin for it is refused origin_mismatch.'],
  ['fd-order', 'Instance ids are ASCII (letters, digits, underscore, hyphen) and are compared by code point. Events are ordered by their stamp: the Lamport clock, then the origin id, then the origin\'s sequence. Two events never have the same stamp, so the order is total.'],
  ['fd-lamport', 'A peer gives each event it makes a Lamport clock above every clock it has seen, its own and those of events it received, so a change made after seeing a value is ordered after it. No wall clock enters the order.'],
  ['fd-idempotent', 'An event already held (same id, same content) changes nothing. An event with a held id and other content is refused event_conflict and the held one stays: an origin that makes two events of one id is a fault, not a conflict to merge.'],
  ['fd-fold', 'The state of a peer is the fold of the set of events it holds, by the rules below. Peers that hold the same set of events hold the same state, whatever order the events arrived in and however often.'],
  // conflicts
  ['fd-lww', 'For `user`, `membership`, `assignment` and `setting`, of two puts for one entity the one with the higher stamp is kept. An assignment is keyed by its device, so a device has one assignee at every peer. The user record says whether the account exists and its roles; it never says whether the user is disabled, so no edit of it can undo a disable.'],
  ['fd-removal', 'Removing a membership, unassigning a device and resetting a setting are ordinary changes, not tombstones: each is a put (`removed` true, a null user, the default value) under the normal rule of its kind, so a later put with a higher stamp re-creates it and the user can rejoin, the device can be assigned again and the setting can be set again. These three kinds cannot be tombstoned.'],
  ['fd-sticky', 'For `credential` and `consent` a put in the terminal state (revoked, withdrawn) wins over any put that is not, whatever the stamps; among terminal puts the lowest stamp is kept. A revoked credential never becomes active again and a withdrawn consent never becomes granted again: a new credential or consent has a new id.'],
  ['fd-grow-only', 'A `revocation` is never removed. Of two events for one revocation the lowest stamp is kept. It cannot be tombstoned. Only a `lift` ends its effect.'],
  ['fd-lift', 'A disable is a `revocation` naming the user, never a field of the user record. Re-enabling is a `lift`, an event of its own that names the id of the revocation it lifts in `revocation_id`; a lift that names none is refused bad_event, and a lift names one revocation only. A lift may name only a revocation that targets a user (a disable). A lift that names a revocation of a credential is refused bad_event by the peer that would make it and is ignored when received from another peer, so a revoked credential stays revoked and a new credential has a new id. A lift is grow-only: a lifted revocation stays lifted, and disabling again is a new revocation with a new id. A write to the user record, however late its stamp, lifts nothing.'],
  ['fd-immutable', 'A `message` is written once. Of two puts for one message id the one with the lowest origin, then the lowest sequence, is kept and the other is not applied.'],
  ['fd-single-writer', 'An `attempt` entity has one writer. Of two puts the higher `rev` of the record is kept, so a record is never replaced by an older revision of itself.'],
  ['fd-monotone', 'A `peer` entity moves along active, retiring, retired and never back: of two puts the later state is kept, and of equal states the higher stamp.'],
  ['fd-tombstone-final', 'A tombstone is a permanent deletion, and only a `user`, a `credential`, a `consent` record and a `message` may have one. Such an entity is deleted at every peer that holds the tombstone, whatever the stamp of any put for it and whether the put was delivered before or after. Of two tombstones the lowest stamp is kept. An id is never reused.'],
  ['fd-tombstone-kinds', 'A `membership`, an `assignment`, a `setting`, a `revocation`, a `lift`, an `attempt` and a `peer` entity cannot be tombstoned; the event is refused tombstone_not_allowed.'],
  ['fd-deleted', 'The peer that would make a put for an entity it holds a tombstone of refuses it with 409 deleted and makes no event, so the caller learns that the id is gone. A put for it that arrives from another peer, made before that peer knew of the deletion, is stored and changes nothing.'],
  ['fd-tombstone-keep', 'In version 1 a tombstone is kept for the life of the Deployment and a snapshot carries it. A later major version may bound that; this one does not.'],
  // catch-up
  ['fd-log', 'A peer keeps a log of every event it has accepted, its own and relayed ones, in the order it accepted them; events it holds but does not understand are in it.'],
  ['fd-relay', 'A peer serves its whole log, so an event reaches a peer that cannot reach its origin through any peer that can reach both. A peer has converged with another when it has read that peer\'s log to its end, in answers that verified.'],
  ['fd-cursor', 'An events request is `GET /api/federation/v1/events?after=<cursor>&limit=<n>`. A cursor is opaque, and names the log\'s epoch and a position in it. `limit` is 1 to 500 and 100 when absent; anything else is 400 bad_request. A value that is not a cursor is 400 bad_cursor.'],
  ['fd-page', 'A page holds at most `limit` events, in log order, and `has_more` is true until the reader has seen the whole log. A reader that stops mid-way resumes from `next_cursor` and loses nothing; reading again from the start applies nothing twice.'],
  ['fd-expired', 'A cursor of an earlier epoch (the log was rebuilt by compaction) is 410 cursor_expired. The reader drops it, takes a snapshot, applies it and resumes from the snapshot\'s `resume_cursor`.'],
  ['fd-snapshot', 'A snapshot (`GET /api/federation/v1/snapshot`) is the compacted log in pages: for each entity its winning put, or its first tombstone, every held event, and a vector of per-origin sequence marks. Applying it is applying events, by the same rules. It keeps tombstones and every field of every event.'],
  ['fd-vector', 'A peer counts, for each origin, the highest sequence it holds with no gap below it. A snapshot\'s vector raises that count for the events it replaces, so the count survives compaction.'],
  ['fd-no-db-copy', 'Peers exchange these events and nothing else. Copying or replicating a database file, a table or a broker message is not a federation mechanism and nothing here permits it.'],
  // authentication
  ['fd-auth-signed', 'Every request to a federation route is authenticated by a signature of the sender\'s instance key, not by mutual TLS. The request carries the contract version, the Deployment id, the sender\'s instance id, the audience instance id, the method, the path with its query, the digest of the body, a timestamp and a nonce, and a signature over the canonical form (RFC 8785) of the rest.'],
  ['fd-auth-response', 'An answer is signed too, over the contract version, the answering instance, the audience, the request\'s nonce, the status and the digest of the body. A client that cannot verify an answer with the key the catalogue lists for the instance it asked discards it (bad_response_signature), applies nothing and counts no convergence.'],
  ['fd-auth-keys', 'Instance keys come from the catalogue of endpoint discovery and from nowhere else. An instance the catalogue does not list is refused unknown_instance, one it lists as revoked instance_revoked, and a catalogue of a lower version than the one held is refused catalogue_rollback. A peer the registry shows retired is refused peer_retired.'],
  ['fd-auth-deployment', 'A request that names another Deployment is refused 403 foreign_deployment, signed or not, and nothing is served and nothing about the Deployment is said. An event of another Deployment is refused the same way.'],
  ['fd-auth-required', 'A request with no authentication is 401 unauthenticated. A signature that does not verify, a path or method other than the one signed is 401 bad_signature; an audience that is not the receiver is 403 wrong_audience; a timestamp more than 300 seconds from the receiver\'s clock is 401 stale_timestamp; a nonce seen from that instance in the last 600 seconds is 401 replayed_nonce.'],
  // revocation
  ['fd-revoke-propagate', 'A revocation (a `revocation` event, which is also how a user is disabled; a credential revoked; a consent withdrawn) is an ordinary event. It reaches every peer that converges with a peer that holds it, through relay if the origin is out of reach; this contract sets no other bound on it than the one below.'],
  ['fd-authz-age', 'The authorization age of a peer is the number of seconds since it last converged with any peer, and 0 when it has no peers. The peers counted are those its catalogue lists, not revoked there and not retired in its registry.'],
  ['fd-isolated', 'A peer whose authorization age is more than 3600 seconds (3600 itself is not) is isolated from every peer. It refuses to issue or accept a session exchange grant and refuses a send made from an exchanged session, with 403 authorization_stale; it still signs in its own users, judged by its own state. Convergence with one peer is enough to not be isolated, whatever the others do. The number is the one of endpoint discovery.'],
  ['fd-isolated-scope', 'The isolation bound applies to grants and to sends from exchanged sessions. It does not apply to ingestion credentials or consent: a peer honours a credential until it holds the revocation.'],
  ['fd-user-authorized', 'A user is authorized at a peer when the peer holds the user entity, not deleted, and no revocation naming the user is unlifted. A user who is not authorized is refused user_not_authorized.'],
  // compatibility
  ['fd-compat-fields', 'A peer ignores an event field or a data field it does not know, applies the ones it does, and stores and relays the event as received, with every field, in its log and in its snapshots.'],
  ['fd-compat-kind', 'An event of a kind or an operation the peer does not know is held: stored, relayed and counted, and not applied. When the peer learns the kind, the held events are applied by the rules of that kind.'],
  ['fd-compat-minor', 'Peers of one major version, each a released version, read each other whatever the minor and patch numbers. A draft version is compatible only with the identical draft.'],
  ['fd-compat-major', 'A request or an event of another major version (or another draft) is not read. A request is refused 426 incompatible_version; an event is refused and neither stored nor relayed.'],
  // attempts
  ['fd-attempt-carry', 'The attempt record of the cross-peer sends contract is carried as an `attempt` entity, one for each attempt key and peer, whose data is the record as its maker wrote it. Every peer receives every record, at least once, through catch-up and relay, with every field, and keeps the highest `rev` of each.'],
  ['fd-winner-known', 'A peer learns the record of the peer that won an attempt only when that peer\'s own `attempt` event reaches it, from the winner or from any peer that holds it. `superseded_by` in another record names a peer; it is a pointer, not the winner\'s record.'],
  ['fd-pointer-inert', 'A `superseded_by` whose winner\'s record the peer does not hold is never itself a reason to transmit, including for the peer it names when that peer holds no record of the attempt of its own, and is not evidence that the winner exists or has transmitted. The decision is the one the cross-peer sends rules give from the records held, as if the pointer were not there; the peer reports the winner as unseen until its record arrives.'],
  // retirement
  ['fd-retire-confirm', 'A peer is retired only on an owner confirmation: an administrator\'s id, the time and the action `wipe_after_convergence`, carried in the retiring event. Without it the request is refused confirmation_required and nothing is made; an event of the registry without it is refused the same way.'],
  ['fd-retire-final', 'The retiring event names `final_seq`: the retiring peer\'s own last sequence when it retires itself, or, when another peer retires it, the highest sequence of its events that peer holds with no gap below it. A retiring peer originates nothing after its retirement (peer_retiring), and its events past `final_seq` are not applied anywhere.'],
  ['fd-retire-ack', 'A peer is marked retired only by another, remaining, peer that holds every event of the retiring peer up to `final_seq`, and the event says so (`acked_by`, `acked_seq` at least `final_seq`). Before that the request is refused not_converged. So every event the retiring peer originated is acknowledged by at least one remaining peer before it is retired, and relay carries them to the rest.'],
  ['fd-retire-wipe', 'A retiring peer wipes its data only when it holds the retired record that names it and has originated nothing past `final_seq`. The wipe removes its log, its state, its cursors, its nonces, its catalogue and its key; afterwards it serves nothing. Otherwise it answers not_converged or unreplicated_events and deletes nothing.'],
  ['fd-retire-after', 'A retired peer is refused by the remaining peers (peer_retired) and is served only its own retirement, signed, so that it can learn it. The remaining peers keep everything it originated up to `final_seq`.'],
  ['fd-retire-scope', 'The wipe covers what the retiring peer holds. How a peer joins, cold recovery when no trusted peer survives and a change of profile that keeps the Deployment identity are not in this contract.'],
].map(([id, text]) => ({ id, text }));

const decisions = [
  ['dc-signed-request', 'contract author', 'Peers authenticate to each other with a signed request, not mutual TLS. The keys the peers hold are the signing keys of the endpoint catalogue, not certificates; a federation request may cross an intermediary that terminates TLS; and a signature covers the Deployment, the audience, the path and a nonce, which a certificate does not. TLS still protects the transport.', ['fd-auth-signed', 'fd-auth-response', 'fd-auth-keys']],
  ['dc-fold', 'contract author, following the coverage ingestion contract', 'State is a fold of a set of events by total orders, so peers need no coordination and no peer waits for another. A partition costs freshness, never agreement.', ['fd-fold', 'fd-order', 'fd-lww', 'fd-idempotent']],
  ['dc-logical-clock', 'contract author', 'Conflicts are decided by a Lamport clock, then the origin id, never by a wall clock: a peer with a wrong clock cannot overwrite what it has not seen, and a change made after seeing a value is ordered after it.', ['fd-lamport', 'fd-order']],
  ['dc-sticky-terminal', 'contract author, following the user lifecycle decision', 'Revoked and withdrawn are final: authority withdrawn at one peer is never restored by a concurrent edit at another. A disable is a revocation, not a field of a record that an edit can overwrite, and only a lift that names the revocation restores it. A restored credential or consent is a new record.', ['fd-sticky', 'fd-grow-only', 'fd-lift', 'fd-revoke-propagate']],
  ['dc-removal-is-a-change', 'contract author, after a peer review', 'Removing a member, unassigning a device and resetting a setting are puts under the normal rule, not tombstones, so the id can be used again; only the entities whose id is never reused (a user, a credential, a consent record, a message) have permanent tombstones, and a peer refuses a put to one rather than answer 201 and change nothing.', ['fd-removal', 'fd-tombstone-final', 'fd-tombstone-kinds', 'fd-deleted']],
  ['dc-tombstones-kept', 'contract author', 'Permanent tombstones are kept for the life of the Deployment in version 1. Dropping one lets an old put return; the price is a table that only grows, which a later major version may bound.', ['fd-tombstone-final', 'fd-tombstone-keep']],
  ['dc-stale-limit', 'owner, 2026-12-02, as recorded in the endpoint discovery contract', 'An instance that has not converged with at least one of its peers for more than 3600 seconds refuses grants and exchanged-session sends and still serves its own sign-ins. This contract defines what converging with a peer is, and states the number once more.', ['fd-authz-age', 'fd-isolated']],
  ['dc-isolation-scope', 'contract author, flagged as an open choice', 'The bound is applied to what endpoint discovery applies it to and to nothing else, so that coverage uploads and consent keep working at a site cut off from every other peer. Whether credentials and consent should be bounded too is put to the owner.', ['fd-isolated-scope']],
  ['dc-pointer', 'contract author, answering a review of the cross-peer sends contract', 'A pointer to a winner is not the winner\'s record. A peer decides from the records it holds and the pointer changes neither a decision to transmit nor a decision to hold; the winner becomes known only by receiving its own record.', ['fd-winner-known', 'fd-pointer-inert', 'fd-attempt-carry']],
  ['dc-wipe-after-convergence', 'owner, 2026-12-02: "Wipe after convergence"', 'A retired peer\'s local data is wiped once its state has converged on the remaining peers, with an owner confirmation at retirement. This contract states the confirmation (an administrator, a time, the action) and the moment the wipe may happen.', ['fd-retire-confirm', 'fd-retire-wipe']],
  ['dc-ack-by-one', 'contract author, following the decision above', 'Convergence for a retirement means that at least one remaining peer holds every event the retiring peer originated, and says so in the retired record. Relay does the rest; asking every peer would let one peer that is down hold the wipe forever.', ['fd-retire-ack', 'fd-retire-final', 'fd-retire-after']],
  ['dc-no-forced-wipe', 'contract author, flagged as an open choice', 'A peer that was retired while it could not be reached, and holds events nobody acknowledged, does not wipe: wiping would delete the only copy. It keeps its data until the owner decides.', ['fd-retire-wipe', 'fd-retire-final']],
].map(([id, by, decision, r]) => ({ id, by, decision, rules: r }));

const profile = {
  contract: 'mecon-federation',
  version: CONTRACT_VERSION,
  status: 'Draft, interface only; target, not built. The cases are synthetic and run against a fake world of peers, a fake clock and federation links that are up or cut. The signature is a stand-in with the interface of Ed25519.',
  builds_on: { coverage_ingestion: 'coverage-ingestion/v1', endpoint_discovery: 'endpoint-discovery/v1', cross_peer_sends: 'cross-peer-sends/v1' },
  parameters,
  event_fields: { required: ['contract', 'deployment_id', 'origin', 'origin_seq', 'id', 'kind', 'entity_id', 'op', 'lamport'], optional: ['data'] },
  kinds,
  not_federated: NOT_FEDERATED.map((item) => ({ item, why: notWhy[item] })),
  secret_field_rule: SECRET_FIELD_RULE,
  refusals: REFUSALS,
  grant_operations: GRANT_OPS,
  routes: [
    { id: 'events', method: 'GET', path: '/api/federation/v1/events', auth: 'signed request of a peer', note: 'The log in pages. Never through a Proxy.' },
    { id: 'snapshot', method: 'GET', path: '/api/federation/v1/snapshot', auth: 'signed request of a peer', note: 'The compacted log in pages, with the per-origin vector and the cursor to resume from.' },
  ],
  request_signature: {
    signed_fields: ['contract', 'deployment_id', 'instance_id', 'audience', 'method', 'path', 'body_digest', 'timestamp', 'nonce'],
    algorithm: 'Ed25519 over the RFC 8785 (JCS) canonical form of the signed fields, by the instance key the catalogue lists for the sender; the reference uses a stand-in with the same interface',
    mutual: 'The answer carries a proof signed by the answering instance\'s key over its contract version, instance id, the audience, the nonce, the status and the digest of the body.',
    transport: 'https; the choice between signed requests and mutual TLS is made for signed requests (dc-signed-request)',
  },
  retirement: {
    states: ['active', 'retiring', 'retired'],
    confirmation_action: CONFIRMATION_ACTION,
    confirmation_fields: ['by', 'at', 'action'],
    wipe_when: 'the peer holds a retired record naming it, signed by a remaining peer that holds every event it originated up to final_seq, and it has originated nothing past final_seq',
  },
  rules,
  decisions,
  unchanged: {
    coverage_ingestion: 'Unchanged. Its catch-up for raw coverage records stays its own; this contract carries the credential and consent records it needs and its revocation. It states the bound it left open only for grants and exchanged sessions.',
    endpoint_discovery: 'Unchanged. The catalogue, the identity proof, the grant exchange and the 3600-second limit are as it states them; this contract supplies what it asked of federation: the marker of the last convergence with a peer and ids that are stable across the peers.',
    cross_peer_sends: 'Unchanged. The record, the selection and the no-duplicate invariant are its own; this contract carries the record and states how the winner\'s record becomes known.',
    reader_api: 'Unchanged. No federation route is a Reader route and no Reader sees an event.',
  },
  needs_from_other_contracts: [
    { contract: 'join and recovery (not yet written)', need: 'How a peer joins, is given its first catalogue and keys, and recovers when no trusted peer survives; how a profile change keeps the Deployment identity. This contract starts after a peer is in the catalogue and ends at its retirement.' },
    { contract: 'endpoint-discovery/v1', need: 'The catalogue lists every peer\'s instance key and its revoked instances; a new catalogue version reaches the peers; the Deployment id and the instance ids are the ones this contract uses.' },
    { contract: 'cross-peer-sends/v1', need: 'Nothing new. Its record is carried unchanged; a version that wants the pointer to count as evidence needs a new major version of it.' },
    { contract: 'coverage-ingestion/v1', need: 'Nothing new. Its credential and consent records are the `credential` and `consent` entities, and a source retirement of its own log is not a federation tombstone.' },
  ],
  residual_risks: [
    'A user disabled or a credential revoked at one peer is honoured at another until the revocation reaches it: for a peer that converges with some peer, until the next convergence along a chain of relays; for a peer cut off from every peer, until it has been isolated for more than 3600 seconds, and then only for grants and exchanged-session sends. Sign-ins, ingestion credentials and consent at an isolated peer are honoured until it converges.',
    'Concurrent writes to one entity keep the one with the higher stamp and lose the other without a trace in the state; the lost event stays in the logs. An assignment changed at two peers at once ends with one assignee, and which one is decided by the clocks, not by the administrators.',
    'Two peers that each transmit an attempt before either holds the other\'s record send it twice. The cross-peer sends contract states this; carrying its record cannot prevent it.',
    'A retiring peer is acknowledged by one remaining peer. If that peer is lost before relaying, the others lack events the retired peer originated, and nothing here recovers them.',
    'A peer retired while unreachable, with events nobody acknowledged, never wipes and keeps its data until the owner decides.',
    'A peer that holds a fault: two events with one id and different content, or a log that is not what it served before, is detected only when both reach one peer, and one of the two is refused.',
    'Tombstones and the registry grow without bound in version 1.',
  ],
  not_established: [
    'Anything about a real Backend, a real network or a real clock: the cases run against a fake world in one process, with a clock the cases move.',
    'The signature scheme: the reference uses a stand-in, so no real key, signature or verification is exercised. Whether Ed25519 over the canonical form as written is implementable in each language is not tried.',
    'The fields of each entity beyond those named: they are the core\'s, relayed intact, and no case reads them.',
    'How a peer decides when to catch up, how often and in what order; the cases move data when a step says so.',
    'The size and speed of a snapshot or a catch-up on a real database, and the load of serving a log to many peers.',
    'Behaviour of more than three peers beyond the random-order check, which delivers every event to one fresh peer.',
    'The cases replay the same reference on every peer; they do not run two different implementations against each other.',
    'How an administrator\'s confirmation is made in the interface, and who may give it.',
  ],
  open_choices: [
    {
      id: 'oc-isolation-scope',
      question: 'Should a peer that has been isolated from every other peer for more than 3600 seconds also refuse ingestion credentials and consent records, as it refuses grants and exchanged-session sends?',
      options: [
        'No, as drafted: it keeps honouring a credential until it holds the revocation, so coverage uploads continue at a site cut off from every other peer; a revoked credential works there until the peer converges',
        'Yes: after 3600 seconds of isolation it refuses ingestion credentials too, so a revoked credential is honoured for at most an hour of isolation, and uploads at a site with no federation link stop after an hour',
      ],
      recommendation: 'No for version 1, as drafted. The limit exists to bound a stolen exchanged session; coverage uploads are the data a site collects while it is offline. Revisit when a credential format and a reading surface exist.',
    },
    {
      id: 'oc-unreplicated-wipe',
      question: 'When a peer was retired while it could not be reached and later returns holding events no remaining peer has seen, may anyone wipe it anyway?',
      options: [
        'No, as drafted: it keeps its data and the owner decides case by case what to do with the events it holds',
        'Yes, with a second owner confirmation that names how many events will be lost',
      ],
      recommendation: 'No for version 1, as drafted. The decision to wipe after convergence is the owner\'s; a wipe before convergence deletes the only copy, and a later version can add the second confirmation once there is a way to show the owner what would be lost.',
    },
  ],
};
emit('profile.json', JSON.stringify(profile, null, 1) + '\n');
