// Generates profile.json: the contract's data, with the numbers taken from the reference. Run by gen-cross-peer-sends.mjs.
import { emit } from './common.mjs';
import { CONTRACT_VERSION, SELECTION_RULE, TIERS, KNOWN_STATES, NO_TRANSMIT_REASONS } from '../../cross-peer-sends-reference.mjs';

const rules = [
  ['xp-key', 'Peers recognise one attempt by its key: the Deployment id, the sending identity id and the client attempt id, which the Reader API requires to equal the Idempotency-Key. The peer-local attempt id is never compared and never leaves the peer that made it. The same client attempt id under another identity is another attempt.'],
  ['xp-digest', 'An attempt also carries the SHA-256 of the canonical form (RFC 8785) of its request body. Two records with the same key and different digests are a conflict: a peer that holds either answers a new request for it with 409 and the Reader API\'s idempotency conflict, and never accepts it.'],
  ['xp-bound', 'An attempt is bound to the peer that accepted it. A peer that did not accept it, and holds a record of it, has no claim on its transmission.'],
  ['xp-remote-never', 'A peer never transmits an attempt of which it holds only a copy of another peer\'s record. It answers a read or a repeat from the copy and decides nothing.'],
  ['xp-read-through', 'A request for an attempt that this peer has not accepted but holds a record of is answered as an idempotent repeat (200) from the record, with the status the records show. It is not accepted, no record is made for this peer, and nothing is sent.'],
  ['xp-select', 'When more than one peer holds a record of the same attempt in the accepted state, the peer that transmits is chosen from the published records only: the lowest tier, where a peer holding the assigned Companion\'s live connection is tier 1 and a peer holding a live eligible gateway connection is tier 2, then the lowest instance id. Every peer computes the same answer from the same records, and no peer asks another anything.'],
  ['xp-transmitted-first', 'A record in the transmitted state outranks every claim: when any peer has transmitted the attempt, no other peer transmits it, whatever its tier or id. If several have, the choice among them is the lowest instance id, and the duplicate is recorded.'],
  ['xp-no-origin', 'A peer with no live eligible origin for the attempt (tier 0) never transmits it and never wins the choice. It keeps the attempt accepted and decides again when an origin connects or a record changes.'],
  ['xp-supersede', 'A peer that is not the chosen transmitter marks its own record superseded, names the peer it yields to, and never transmits. Superseded is final for that attempt on that peer, so a claim that later changes cannot make two peers send.'],
  ['xp-no-round', 'There is no coordination round: no peer waits for another peer, asks it to transmit, asks it for a lock or an answer, or delays a send until federation delivers. A peer decides from its own record and the copies it already holds.'],
  ['xp-reconverge', 'When federation delivers a record that shows a second peer accepted the same attempt, each peer applies the same selection and transmitted-first rules to what it now holds. A peer that has not transmitted either transmits as the chosen peer or becomes superseded.'],
  ['xp-no-takeover', 'No peer takes over an attempt another peer accepted, however long it stays untransmitted, whatever that peer\'s state and whether or not it can be reached. The other peer may have sent it already. An attempt that is never sent ends as the Reader API ends any unsent attempt, and the user makes a new attempt.'],
  ['xp-no-forward', 'No peer forwards an attempt to another peer for transmission, and no peer re-dispatches an attempt another peer accepted. Version 1 defines no hand-off.'],
  ['xp-same-peer-repost', 'An ambiguous outcome is answered only by repeating the same attempt to the peer that holds it, which acts once. The repeat returns the existing attempt and sends nothing. Another peer is never asked to send it instead.'],
  ['xp-invariant', 'No-duplicate RF: for each attempt key the number of transmissions in the radio log is at most one. It is checked after every step of every case. The only cases that may show two name the attempt, and are about what the contract cannot prevent.'],
  ['xp-duplicate-evidence', 'When two peers have each transmitted an attempt, the merged view shows it: the transmissions are the sum over the records, and the view reports duplicate_transmission. Neither record is rewritten or hidden.'],
  ['xp-conflict', 'A peer that finds a record of the same key with a different body digest marks its own record conflicted and never transmits it. The view of the attempt is unknown, never failed.'],
  ['xp-compat-fields', 'A peer ignores a field of a record that it does not know, and stores and relays the record as received, with every field.'],
  ['xp-compat-state', 'A peer that finds a record in a state it does not know treats the attempt as possibly transmitted: it does not transmit, and does not supersede itself. It decides again when the record changes. The view of the attempt is unknown.'],
  ['xp-compat-minor', 'Peers of the same major version, each a released version, read each other whatever the minor and patch numbers, and choose the same transmitter. A minor version only adds optional fields and states that an older peer answers by holding.'],
  ['xp-compat-major', 'A peer that finds a record of a different major version does not read it. It does not transmit the attempt and does not supersede itself.'],
  ['xp-compat-draft', 'A draft version is compatible only with the identical draft version. Two peers on different drafts treat each other\'s records as another major version.'],
].map(([id, text]) => ({ id, text }));

const decisions = [
  ['dc-origin', 'architecture decision: automatic observation-driven send origins', 'The Backend owns origin selection and sequencing. The user never picks the transmitting gateways; the peer holding the assigned Companion\'s connection comes first, then a connected Repeater Gateway. This contract extends that order across the peers of one Deployment and adds the instance id as the last tie-break.', ['xp-select', 'xp-no-origin']],
  ['dc-no-double', 'architecture decision: send safety', 'Never silently double-send, never retransmit an uncertain attempt automatically. Across peers this means no peer sends an attempt another peer holds, and a repeat goes to the same peer only.', ['xp-bound', 'xp-remote-never', 'xp-no-takeover', 'xp-invariant']],
  ['dc-same-peer', 'owner, 2026-12-02, as recorded in the endpoint discovery contract: "Same Backend only"', 'An ambiguous attempt is posted again only to the instance it is bound to, which deduplicates it. This contract states the Backend side of that rule.', ['xp-same-peer-repost', 'xp-no-forward']],
  ['dc-deterministic', 'contract author, following the two decisions above', 'The transmitter is chosen by a function of the published records (transmitted first, then tier, then instance id), with no coordination round, so that any two peers that hold the same records agree and a partition costs availability of coordination, not correctness of choice.', ['xp-select', 'xp-transmitted-first', 'xp-no-round', 'xp-reconverge']],
  ['dc-final', 'contract author', 'Superseded is final on the peer that reaches it. A choice that could be undone could be made twice. The price is that an attempt may stay unsent if the chosen peer loses its origin before it sends; the user then sees it as unsent and makes a new attempt.', ['xp-supersede']],
  ['dc-hold', 'contract author', 'A record the peer cannot read (an unknown state, another major or another draft) is a reason to hold, never to send and never to give way. Holding is the one answer that cannot cause a second transmission.', ['xp-compat-state', 'xp-compat-major', 'xp-compat-draft']],
  ['dc-no-handoff', 'contract author', 'Version 1 defines no way for a peer to hand an accepted attempt to the peer that holds the Companion. A peer transmits through the origins it holds. A hand-off needs its own acknowledgement and its own failure cases, and is left to a later version.', ['xp-no-forward', 'xp-bound']],
].map(([id, by, decision, r]) => ({ id, by, decision, rules: r }));

const profile = {
  contract: 'mecon-cross-peer-sends',
  version: CONTRACT_VERSION,
  status: 'Draft, interface only; target, not built. The cases are synthetic and run against a fake world of peers, origin connections, federation links and radio transmissions.',
  builds_on: { reader_api: 'reader-api/v1', endpoint_discovery: 'endpoint-discovery/v1', job_lifecycle: 'job-lifecycle/v1', device_dispatch: 'device-dispatch/v1' },
  selection_rule: SELECTION_RULE,
  tiers: TIERS,
  states: KNOWN_STATES,
  no_transmit_reasons: NO_TRANSMIT_REASONS,
  attempt_key: ['deployment_id', 'identity_id', 'client_attempt_id'],
  record_fields: {
    required: ['contract', 'deployment_id', 'identity_id', 'client_attempt_id', 'body_digest', 'peer_id', 'state', 'tier', 'transmissions', 'rev'],
    optional: ['id', 'selection_rule', 'superseded_by', 'superseded_reason'],
  },
  rules,
  decisions,
  unchanged: {
    reader_api: 'The send attempt, its Idempotency-Key, its statuses and its definite and ambiguous answers are as the Reader API states them. The record is internal to the peers of a Deployment and never reaches a Reader. A Reader sees only the existing statuses; where the records do not settle one it sees unknown.',
    endpoint_discovery: 'The client rules (bound to one instance, at most two repeats to it, a check by an explicit user action, a new attempt only by the user) are unchanged. This contract states what the peers do when a client does not keep them.',
    job_lifecycle: 'A job is delivered at most once per attempt by the peer that holds it. That is unchanged; this contract adds that no other peer delivers it.',
    device_dispatch: 'Origins, rounds and acknowledgements are as the device dispatch contract states them, on the one peer that transmits.',
  },
  needs_from_other_contracts: [
    { contract: 'federation of application state (not yet written)', need: 'Carry the attempt record to every peer, at least once and without reordering a record\'s revisions, including after a partition heals; keep the highest revision of each record by the peer that made it; relay a record with every field it was received with.' },
    { contract: 'Reader API', need: 'No change. A Reader that meets the status unknown for an attempt shows it as unknown and never as failed, which the Reader API already requires.' },
    { contract: 'device dispatch', need: 'Report whether a transmission was made, so that a peer sets transmitted only on evidence of the handover to its origin, and sets it before the attempt can be delivered a second time.' },
  ],
  residual_risks: [
    'Two peers that accept the same attempt and each transmit before either has a record of the other send it twice. The contract cannot prevent this without a coordination round, which would stop every send during a partition. It makes the case rare (a client posts an attempt to the instance it is bound to only) and makes it visible: the merged view shows two transmissions.',
    'Federation lag is not a partition: a record accepted a moment ago on one peer may not have reached the other when a second request for the same attempt arrives there. That request is accepted, and the same risk applies.',
    'A chosen transmitter that loses its origin or fails before it sends leaves the attempt unsent, and the peers that yielded do not take it over. The user sees the attempt unsent and makes a new one.',
    'A half-open connection can make two peers each believe they hold the Companion. The lower instance id is chosen, even if its connection is the stale one; nothing is sent twice, and the attempt may be late or unsent.',
    'Two peers on incompatible versions hold every attempt both have accepted, and neither sends it.',
  ],
  not_established: [
    'Anything about a real Backend, a real federation transport or a real radio: the fake world has none of the three.',
    'How a peer learns that its origin connection is live, and how fast. The contract takes the connection state as given.',
    'Timing: no bound is set on how long an accepted attempt may wait, for an origin or for a record. The Reader API and the device dispatch contract end an attempt that is never sent.',
    'Behaviour of more than three peers, which the cases do not run.',
    'The cases replay the same reference on every peer; they do not run two different implementations against each other.',
  ],
  open_choices: [],
};
emit('profile.json', JSON.stringify(profile, null, 1) + '\n');
