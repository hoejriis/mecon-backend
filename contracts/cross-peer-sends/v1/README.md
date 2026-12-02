# Cross-peer sends contract v1 (draft)

The one shared rule for how the peers of a Deployment treat a send attempt: how two peers recognise it as the same attempt, which single peer transmits it when more than one has accepted it, what a partition does to an attempt in flight, why an uncertain attempt is never retried on another peer, and how peers of different versions of this and of the citing contracts read each other. The other contracts cite it and do not restate it.

**Draft, interface only; target, not built.** No Backend implements any of it. The cases are synthetic and run against a fake world of peers, origin connections, federation links and radio transmissions, never a real Backend, a real federation transport or a real radio. Version `1.0.0-draft.1`. The ids in the cases are made up.

It changes none of the contracts it is cited by ([Reader API](../../reader-api/v1/openapi.yaml), [endpoint discovery](../../endpoint-discovery/v1/README.md), [job lifecycle](../../job-lifecycle/v1/README.md), [device dispatch](../../device-dispatch/v1/README.md)). It states, in one place, what they each assume of the peers behind them.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `profile.json` | The contract as data: the tiers, states and reasons, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks and what is not established. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/attempt-record.schema.json` | The record a peer federates about an attempt it accepted. |
| `fixtures/examples.json` | A golden record, two a reader must tolerate and 9 the schema must refuse. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/selection.json` | 9 cases: which peer transmits when more than one accepted the attempt, and what a peer with no origin does. |
| `cases/partition.json` | 6 cases: an attempt in flight in a partition, reconvergence, the one duplicate the contract cannot prevent, and a peer that never comes back. |
| `cases/retry.json` | 6 cases: a repeat to the same peer, a repeat that reaches another peer, a conflicting body, another identity, a client that breaks the bound rule. |
| `cases/compat.json` | 6 cases: unknown fields and states, minor, major and draft differences. |
| `cases/invariant.json` | 1 case: three peers, three attempts, each sent once. |

28 cases in all, in 5 files. `npm test` in `contracts/` replays every one. `node scripts/gen-cross-peer-sends.mjs --check` fails when the generated files differ from what the sources produce.

## Terms

- **Peer:** a full Backend instance of one Deployment, with its own database and a stable instance id. The instance ids of a Deployment are totally ordered; this contract compares them as strings.
- **Origin:** what transmits a message: the assigned Companion, or a Repeater Gateway. A peer holds an origin when it has a live connection to it. A device has one live connection at a time, so normally one peer holds it.
- **Accept:** to create the attempt in answer to a send request, with 201.
- **Record:** what a peer federates about an attempt it accepted (`schemas/attempt-record.schema.json`). A peer keeps its own record and the copies of the others'.

## Attempt identity

An attempt is identified across peers by its **key**: `deployment_id`, `identity_id` and `client_attempt_id` (`xp-key`). The Reader API already requires the Idempotency-Key to equal the client attempt id, so the same attempt reaches any peer under the same key. The attempt id each peer makes for itself (the `id` of the Reader API's send attempt) is local: it is never compared and never leaves the peer.

The record also carries `body_digest`, `sha256:` and the lower-case hex SHA-256 of the canonical form (RFC 8785) of the request body. Two records with the same key and different digests are the idempotency conflict the Reader API already defines, now seen across peers (`xp-digest`, `xp-conflict`): a peer that holds either record answers a new request for it with 409; a peer that finds the conflict among its own and a federated record marks its own conflicted and never transmits it. The view is `unknown`, never failed.

## Which peer transmits

An attempt is **bound** to the peer that accepted it (`xp-bound`). A peer that only holds a copy never transmits (`xp-remote-never`), and answers a request for it from the copy as an idempotent repeat (`xp-read-through`).

Only when more than one peer has accepted the same attempt does a choice arise. It is deterministic and made from the published records alone (`xp-select`, `xp-transmitted-first`, `xp-no-origin`):

1. If any record is `transmitted`, the attempt has been sent: the lowest instance id among those is the winner and nobody else transmits.
2. Otherwise, among the records in `accepted` that publish an origin, the lowest **tier** wins: tier 1 is a peer holding the assigned Companion's live connection, tier 2 a peer holding a live eligible gateway connection. Ties go to the lowest instance id.
3. A record with tier 0 (no live eligible origin) is never chosen. If no record qualifies, no peer transmits; each keeps the attempt accepted and decides again when an origin connects or a record changes.

The peer chosen transmits through the origins it holds, with the rounds, the observation window and the acknowledgement rule of the device dispatch contract. Every other peer marks its own record `superseded`, names the peer it yields to and never transmits (`xp-supersede`). **There is no coordination round** (`xp-no-round`): no peer asks another, waits for another or locks anything. Each peer computes the same answer from the same records.

A peer sets `tier` in its record whenever an origin connects or drops, and a record is federated with a higher `rev` each time it changes. Version 1 defines no hand-off: a peer that accepted an attempt but holds no origin does not pass it to the peer that does (`xp-no-forward`, `dc-no-handoff`).

## The invariant

**No duplicate RF** (`xp-invariant`): for each attempt key, the radio log holds at most one transmission. The validator reads the fake world's radio log after every step of every case and fails a case that shows two, unless the case names the attempt as one that shows what the contract cannot prevent (`allow_duplicate`, and then it must assert the duplicate). An implementation states the same property over its own transmission records: group by key, count at most one.

## A partition

A partition is a federation link that is down. Nothing is coordinated in it, so nothing is waited for.

- **In flight.** An attempt accepted by a peer stays bound to it. The peer transmits through its own origins as it would without the partition, and the other side never transmits it: it has no record of it, or only a copy (`xp-bound`, `xp-remote-never`).
- **Learning.** When federation delivers the record, the other peer holds a copy and answers from it. It never takes the attempt over, whatever the state of the first peer and however well placed it is itself (`xp-no-takeover`): the first peer may have sent it already.
- **Both accepted.** If both peers accepted the attempt while partitioned (a client that did not keep the endpoint discovery rule to post only to the instance an attempt is bound to), then at reconvergence each peer applies the same rules to the records it now holds (`xp-reconverge`). A peer that has not transmitted either transmits, as the chosen peer, or becomes superseded.
- **Residual risk, stated plainly.** If both peers had already transmitted before reconvergence, the attempt was sent twice, and nothing in this contract could have prevented it: preventing it takes a coordination round, which would stop every send for the length of a partition and is the cost `dc-deterministic` refuses. What the contract does is keep each peer's record intact and show the duplicate: the merged view reports the sum of the records' `transmissions` and `duplicate_transmission` (`xp-duplicate-evidence`). Federation lag has the same effect as a partition for the moment it lasts.

## No uncertain retry on another peer

An ambiguous outcome (an answer lost, a 5xx, a connection that dropped) is answered only by repeating the same attempt to the peer that holds it, which acts once and returns the existing attempt (`xp-same-peer-repost`). This is the Backend side of the endpoint discovery rule that an ambiguous attempt is posted again only to the instance it is bound to, at most twice. No peer asks another to send, and none re-dispatches an attempt another accepted (`xp-no-forward`, `xp-no-takeover`). A new attempt is the user's act.

## Compatibility

Versions are `MAJOR.MINOR.PATCH`, with `-draft.N` on a draft. Every record names the version of its maker in `contract`.

- **Released versions of one major** read each other whatever the minor and patch numbers (`xp-compat-minor`). A minor version may add optional fields and new states. It may not change which peer is chosen, so a change of the selection rule is a major version (`selection_rule` names it).
- **An unknown field** is ignored, and the record is stored and relayed as received, every field kept (`xp-compat-fields`).
- **An unknown state** is taken as possibly transmitted: the peer does not transmit, does not supersede itself, shows the attempt as `unknown` and decides again when the record changes (`xp-compat-state`, `dc-hold`). A minor version that adds a state is safe for older peers for this reason, and only for this reason.
- **Another major version** is not read: the peer holds (`xp-compat-major`).
- **A draft** is compatible only with the identical draft (`xp-compat-draft`).

Holding costs liveness and never correctness: two incompatible peers that both accepted an attempt leave it unsent, and the user sees it unsent.

**How the other contracts cite this one.** A contract names this one by directory and version (`cross-peer-sends/v1`) and states only what it adds. A change of this contract that is not breaking is a minor version and changes no citing contract; a breaking change is a new major version in a new directory, and each citing contract then names it in a version of its own. The three citing contracts today say so in one line each.

## What stays unchanged

- **reader api:** The send attempt, its Idempotency-Key, its statuses and its definite and ambiguous answers are as the Reader API states them. The record is internal to the peers of a Deployment and never reaches a Reader. A Reader sees only the existing statuses; where the records do not settle one it sees unknown.
- **endpoint discovery:** The client rules (bound to one instance, at most two repeats to it, a check by an explicit user action, a new attempt only by the user) are unchanged. This contract states what the peers do when a client does not keep them.
- **job lifecycle:** A job is delivered at most once per attempt by the peer that holds it. That is unchanged; this contract adds that no other peer delivers it.
- **device dispatch:** Origins, rounds and acknowledgements are as the device dispatch contract states them, on the one peer that transmits.

## Needs from other contracts

- **federation of application state (not yet written):** Carry the attempt record to every peer, at least once and without reordering a record's revisions, including after a partition heals; keep the highest revision of each record by the peer that made it; relay a record with every field it was received with.
- **Reader API:** No change. A Reader that meets the status unknown for an attempt shows it as unknown and never as failed, which the Reader API already requires.
- **device dispatch:** Report whether a transmission was made, so that a peer sets transmitted only on evidence of the handover to its origin, and sets it before the attempt can be delivered a second time.

## Rules

- `xp-key`: Peers recognise one attempt by its key: the Deployment id, the sending identity id and the client attempt id, which the Reader API requires to equal the Idempotency-Key. The peer-local attempt id is never compared and never leaves the peer that made it. The same client attempt id under another identity is another attempt.
- `xp-digest`: An attempt also carries the SHA-256 of the canonical form (RFC 8785) of its request body. Two records with the same key and different digests are a conflict: a peer that holds either answers a new request for it with 409 and the Reader API's idempotency conflict, and never accepts it.
- `xp-bound`: An attempt is bound to the peer that accepted it. A peer that did not accept it, and holds a record of it, has no claim on its transmission.
- `xp-remote-never`: A peer never transmits an attempt of which it holds only a copy of another peer's record. It answers a read or a repeat from the copy and decides nothing.
- `xp-read-through`: A request for an attempt that this peer has not accepted but holds a record of is answered as an idempotent repeat (200) from the record, with the status the records show. It is not accepted, no record is made for this peer, and nothing is sent.
- `xp-select`: When more than one peer holds a record of the same attempt in the accepted state, the peer that transmits is chosen from the published records only: the lowest tier, where a peer holding the assigned Companion's live connection is tier 1 and a peer holding a live eligible gateway connection is tier 2, then the lowest instance id. Every peer computes the same answer from the same records, and no peer asks another anything.
- `xp-transmitted-first`: A record in the transmitted state outranks every claim: when any peer has transmitted the attempt, no other peer transmits it, whatever its tier or id. If several have, the choice among them is the lowest instance id, and the duplicate is recorded.
- `xp-no-origin`: A peer with no live eligible origin for the attempt (tier 0) never transmits it and never wins the choice. It keeps the attempt accepted and decides again when an origin connects or a record changes.
- `xp-supersede`: A peer that is not the chosen transmitter marks its own record superseded, names the peer it yields to, and never transmits. Superseded is final for that attempt on that peer, so a claim that later changes cannot make two peers send.
- `xp-no-round`: There is no coordination round: no peer waits for another peer, asks it to transmit, asks it for a lock or an answer, or delays a send until federation delivers. A peer decides from its own record and the copies it already holds.
- `xp-reconverge`: When federation delivers a record that shows a second peer accepted the same attempt, each peer applies the same selection and transmitted-first rules to what it now holds. A peer that has not transmitted either transmits as the chosen peer or becomes superseded.
- `xp-no-takeover`: No peer takes over an attempt another peer accepted, however long it stays untransmitted, whatever that peer's state and whether or not it can be reached. The other peer may have sent it already. An attempt that is never sent ends as the Reader API ends any unsent attempt, and the user makes a new attempt.
- `xp-no-forward`: No peer forwards an attempt to another peer for transmission, and no peer re-dispatches an attempt another peer accepted. Version 1 defines no hand-off.
- `xp-same-peer-repost`: An ambiguous outcome is answered only by repeating the same attempt to the peer that holds it, which acts once. The repeat returns the existing attempt and sends nothing. Another peer is never asked to send it instead.
- `xp-invariant`: No-duplicate RF: for each attempt key the number of transmissions in the radio log is at most one. It is checked after every step of every case. The only cases that may show two name the attempt, and are about what the contract cannot prevent.
- `xp-duplicate-evidence`: When two peers have each transmitted an attempt, the merged view shows it: the transmissions are the sum over the records, and the view reports duplicate_transmission. Neither record is rewritten or hidden.
- `xp-conflict`: A peer that finds a record of the same key with a different body digest marks its own record conflicted and never transmits it. The view of the attempt is unknown, never failed.
- `xp-compat-fields`: A peer ignores a field of a record that it does not know, and stores and relays the record as received, with every field.
- `xp-compat-state`: A peer that finds a record in a state it does not know treats the attempt as possibly transmitted: it does not transmit, and does not supersede itself. It decides again when the record changes. The view of the attempt is unknown.
- `xp-compat-minor`: Peers of the same major version, each a released version, read each other whatever the minor and patch numbers, and choose the same transmitter. A minor version only adds optional fields and states that an older peer answers by holding.
- `xp-compat-major`: A peer that finds a record of a different major version does not read it. It does not transmit the attempt and does not supersede itself.
- `xp-compat-draft`: A draft version is compatible only with the identical draft version. Two peers on different drafts treat each other's records as another major version.

## Decisions

- `dc-origin` (architecture decision: automatic observation-driven send origins). The Backend owns origin selection and sequencing. The user never picks the transmitting gateways; the peer holding the assigned Companion's connection comes first, then a connected Repeater Gateway. This contract extends that order across the peers of one Deployment and adds the instance id as the last tie-break. Rules: `xp-select`, `xp-no-origin`.
- `dc-no-double` (architecture decision: send safety). Never silently double-send, never retransmit an uncertain attempt automatically. Across peers this means no peer sends an attempt another peer holds, and a repeat goes to the same peer only. Rules: `xp-bound`, `xp-remote-never`, `xp-no-takeover`, `xp-invariant`.
- `dc-same-peer` (owner, 2026-12-02, as recorded in the endpoint discovery contract: "Same Backend only"). An ambiguous attempt is posted again only to the instance it is bound to, which deduplicates it. This contract states the Backend side of that rule. Rules: `xp-same-peer-repost`, `xp-no-forward`.
- `dc-deterministic` (contract author, following the two decisions above). The transmitter is chosen by a function of the published records (transmitted first, then tier, then instance id), with no coordination round, so that any two peers that hold the same records agree and a partition costs availability of coordination, not correctness of choice. Rules: `xp-select`, `xp-transmitted-first`, `xp-no-round`, `xp-reconverge`.
- `dc-final` (contract author). Superseded is final on the peer that reaches it. A choice that could be undone could be made twice. The price is that an attempt may stay unsent if the chosen peer loses its origin before it sends; the user then sees it as unsent and makes a new attempt. Rules: `xp-supersede`.
- `dc-hold` (contract author). A record the peer cannot read (an unknown state, another major or another draft) is a reason to hold, never to send and never to give way. Holding is the one answer that cannot cause a second transmission. Rules: `xp-compat-state`, `xp-compat-major`, `xp-compat-draft`.
- `dc-no-handoff` (contract author). Version 1 defines no way for a peer to hand an accepted attempt to the peer that holds the Companion. A peer transmits through the origins it holds. A hand-off needs its own acknowledgement and its own failure cases, and is left to a later version. Rules: `xp-no-forward`, `xp-bound`.

## Residual risks

- Two peers that accept the same attempt and each transmit before either has a record of the other send it twice. The contract cannot prevent this without a coordination round, which would stop every send during a partition. It makes the case rare (a client posts an attempt to the instance it is bound to only) and makes it visible: the merged view shows two transmissions.
- Federation lag is not a partition: a record accepted a moment ago on one peer may not have reached the other when a second request for the same attempt arrives there. That request is accepted, and the same risk applies.
- A chosen transmitter that loses its origin or fails before it sends leaves the attempt unsent, and the peers that yielded do not take it over. The user sees the attempt unsent and makes a new one.
- A half-open connection can make two peers each believe they hold the Companion. The lower instance id is chosen, even if its connection is the stale one; nothing is sent twice, and the attempt may be late or unsent.
- Two peers on incompatible versions hold every attempt both have accepted, and neither sends it.

## Not established

- Anything about a real Backend, a real federation transport or a real radio: the fake world has none of the three.
- How a peer learns that its origin connection is live, and how fast. The contract takes the connection state as given.
- Timing: no bound is set on how long an accepted attempt may wait, for an origin or for a record. The Reader API and the device dispatch contract end an attempt that is never sent.
- Behaviour of more than three peers, which the cases do not run.
- The cases replay the same reference on every peer; they do not run two different implementations against each other.

## Open choices for the owner

None. Which peer transmits is the Backend's choice by the standing architecture decisions (the Backend owns origin selection and sequencing, and never double-sends silently); the rule above follows them and adds only the instance id as the last tie-break, which is not a product matter.

## How an implementation replays the cases

`cross-peer-sends-reference.mjs` is the fake peer and the fake world: peers with origin connections, federation links that are up or cut, and a radio log. `validate-cross-peer-sends.mjs` replays every case against it. A future implementation replays the same case files through an adapter for the verbs a case uses: `post` (a send request to a peer, with the option not to dispatch yet, and the option to lose the answer), `dispatch` (the peer decides now), `origin` (an origin connects or drops), `cut` and `heal` (a federation link), `sync` (federation delivers what each side holds, then each peer decides again), `read` (the attempt as the peer shows it), `rf` (the radio log for one attempt), `stored` (a copy a peer holds) and `forge` (a record changed as a newer implementation would make it). An implementation that passes them has the same decisions, record for record. The mutation script `scripts/mutation-cross-peer-sends.mjs` breaks the reference and the checks one rule at a time and requires a test to fail for each.
