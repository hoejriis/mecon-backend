# Device dispatch, version 1 (draft)

How the Backend turns a request into a **typed command** for one device, which separate facts it keeps about each **attempt** to run it, over which **route** an attempt's bytes reach the device, when a device's answer counts, and why an uncertain attempt is never sent a second way while its delivery is open. The job that wraps a command (its state, claim, restart and cancellation) is the [job lifecycle](../../job-lifecycle/v1/README.md) contract; this one is what that contract signs, sends and reads back.

**Status: draft, version `1.0.0-draft.5`.** The catalogue is a synthetic subset: it fixes the shape of an entry and the rules around it, and a real catalogue adds ops by pull request. The fixtures are synthetic: no real device, key, host or user appears in them. Signing, key custody and the wire encoding of a command are outside this contract: an attempt's signed bytes are an opaque value here.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `schemas/catalogue.json` | The catalogue: each op with a JSON Schema for its args, the roles it applies to, whether it changes state, whether it is internal and whether it may be relayed; and the roles that may relay. |
| `schemas/command.schema.json` | JSON Schema for a command: an op and its args. |
| `schemas/result.schema.json` | JSON Schema for a device result as the Backend receives it. |
| `schemas/dispositions.schema.json` | JSON Schema for the dispositions of one attempt. |
| `schemas/origin-state.schema.json` | JSON Schema for the origin scheduling state after one step. |
| `schemas/delivery.schema.json` | JSON Schema for the facts kept about one delivery of an attempt: its route, the relay answer, the deadline and how it was settled. |
| `fixtures.schema.json` | JSON Schema for the fixtures. |
| `fixtures/I-dispositions.json` | Fixture I: dispositions kept distinct: broker acceptance, duty hold, transmission, a native ACK (`acked`) on a direct message and never on a channel message. |
| `fixtures/J-typed-commands.json` | Fixture J: every catalogue op accepted, and invalid commands refused before anything is signed. |
| `fixtures/K-invalid.json` | Fixture K: documents the schemas reject. |
| `fixtures/L-origins.json` | Fixture L: the origin rules for a multi-gateway send of a packet whose bytes are fixed. |
| `fixtures/M-routes.json` | Fixture M: routes. Direct, a Reader bridge and a LoRa relay through a gateway of the same fleet; eligibility at each delivery; relay answers that are never device results; no second route while a delivery is open; the relay wait and budget; a lost relayed reply followed by its status read over the same relay. |

`npm test` in `contracts/` validates the catalogue, every schema and every fixture. It replays I, J, L and M through `device-dispatch-reference.mjs`, a reference model written from this README, and compares each step's expected output exactly; for M it also checks the rules of section 7 as properties of every step, apart from the replay. It fails when a fixture file or schema is not referenced here, when a fixture names another version than this one, and when no fixture covers a catalogue op, a step kind, a command refusal reason, an origin result, a route kind, a relay answer or refusal code, a settle reason, a route refusal or wait, or an attempt end. `scripts/mutation-device-dispatch.mjs` breaks the reference's route rules and the validator's route checks one at a time, and requires `device-dispatch-check.test.mjs` to fail for each. `scripts/gen-job-dispatch-fixtures.mjs` regenerates the expected outputs of the scripted fixtures; a changed expectation is reviewed by hand, and a second implementation replaying the same fixtures is what checks the reference.

Fixture letters are per contract. The job lifecycle contract has its own fixtures A to H and K.

---

## 1. Typed commands

There is no door for "send any op". A command is `{ "op": ..., "args": {...} }` (`schemas/command.schema.json`), and it is valid only when the catalogue says so. `schemas/catalogue.json` lists each op once, with:
- `roles`: the device roles the op applies to (`companion`, `repeater`);
- `changes_state`: whether running it changes the device;
- `internal`: whether only the Backend may request it;
- `relay`: whether the op may be delivered over a `lora_relay` route (section 7.3);
- `cancellable_states`: the device job states in which a `job.cancel` still has something to cancel (section 3);
- `status_read`: the internal op the Backend uses to ask the device where a job of this op stands: `job.get` for the job ops and `message.get` for `message.send`; null for the internal ops;
- `args`: a closed JSON Schema (`additionalProperties` is false, required args are listed).

The synthetic catalogue holds `contact.put`, `contact.remove`, `message.send`, `packet.transmit`, `config.apply`, `device.reboot`, `status.get`, `link.reset`, `deployment.authority_update`, `job.cancel`, `job.get`, `message.get` and `rf.request`. Beside the ops it lists `relay_roles`, the device roles that may carry a relayed delivery as its gateway (section 7.2). The last four are internal: the Backend signs them itself, and a caller cannot request them. The first three of them manage a job it already has; `rf.request` carries a `lora_relay` delivery to its gateway (section 7.5). `deployment.authority_update` is internal as well, but is not signed by the Backend at all (section 1.1). A `job.cancel` is a signed request and takes a job number of its own. **A `job.get` is a plain read:** it carries no job number of its own and no signature-bound job id, it takes no place in the job number sequence, and `target_job_number` only names the job it reads.

**A message is not a job.** On the device `message.send` lives in a separate table of 8 slots held in RAM, and a `job.get` for it always answers `unknown-job`. Its status read is **`message.get`** with `{"message": <identity>}` (here `msg_<n>`, the attempt's job number). It is a plain read like `job.get`: no job number of its own. A Backend never reads a `message.send` with `job.get`.

A command is checked **before anything is signed**, against the device's role. The first failing check names the reason, and the reasons are checked in this order:

| Reason | When |
| --- | --- |
| `unknown_op` | The command is not an object, or its `op` is not a string the catalogue lists. |
| `internal_op` | The op is internal and the request does not come from the Backend. |
| `wrong_role` | The op is known but not for this device's role. |
| `invalid_args` | `args` is missing, has an extra or missing field, or breaks the op's schema; or the command has a key besides `op` and `args`. |

A refused command is `invalid` at the job lifecycle's create, and nothing is created, signed or sent. The reason is for the Backend's own use: an error body never says which check failed.

### 1.1 The un-numbered, unsigned ops

`deployment.authority_update` delivers the Deployment's authority set, with any root rotation statements before it, to a device that already holds a Deployment record. It differs from every other op in four ways, and the catalogue says so with `numbered` false, `signed` false and `routes`:
- **It is already signed.** The request carries the set and its signature (and each rotation statement with its signature), made by the Deployment's authority key itself. The Backend adds no manager signature and no wrapper, and stores and delivers the request text exactly as it built it. The job store never passes it to the signer.
- **It has no job number.** It takes no place in the device's job number sequence, so no replay guard of a job number protects it. Delivering the identical bytes again never applies a set twice: the device answers a set it already holds with `ok` and writes nothing. **A request with rotations differs.** The device checks them against its key as it is now, so once it has applied the request it refuses the same bytes with `untrusted_authority_key`. A refusal therefore proves that nothing ran only when the request was delivered once (section 3).
- **Only the Backend requests it.** It is `internal`: a caller's request for it is refused `internal_op`, and no caller route and no agent route creates it.
- **It goes over `direct` or `reader_bridge` only,** never `lora_relay` (`relay` is false), and a gateway named for it is refused `not_relayable`.

The args are `authority_set`, `authority_set_sig` and, when the device is behind, `rotations` (1 to 8 statements, oldest first, each `{rotation, sig}`). **The Backend refuses before anything is sent** with `device_needs_cable` (the device is ahead of the Deployment, more than 8 epochs behind, or holds a key the statements do not continue) and `foreign_deployment` (the device belongs to another Deployment); the device refuses with its own codes (`bad_authority_set`, `untrusted_authority_key`, `bad_authority_signature`, `wrong_deployment`, `stale_revision`, `deployment_record_corrupt`), each under `refused`.

`deployment.get` reads the device's Deployment record and is un-numbered and unsigned in the same way, `internal` and over `direct` or `reader_bridge` only. It takes no args and changes nothing. **It is sent plain, not signed by the manager:** the device answers it to any caller, and refuses a signed request that names a newer authority revision than it holds (`authority_revision_ahead`), which is exactly the device this read is for.

**The record in an answer.** The `ok` answer to `deployment.get` carries `deployment`: `state` (`provisioned`, `none` or `corrupt`) and, when it is `provisioned`, the `deployment_id`, `authority_epoch` and `authority_revision` the device holds. The `ok` answer to `deployment.authority_update` carries it too when the device gave it. The Backend keeps the latest record of each device, and it is what tells the Backend whether a device is behind.

**When the Backend reads and updates.** It reads a device it holds no record for, and one whose last `deployment.authority_update` or `deployment.get` ended after the record was taken, whatever the outcome. It updates a device whose record is of this Deployment and behind the set the Backend holds. One such request to a device is open at a time, and after one that did not help the next waits an hour, then twice as long each time, at most a day.

### 1.2 Where the catalogue differs from the firmware

The firmware owns its device interface (`docs/contract/OPERATIONS.md` in mecon-firmware), and this catalogue follows it. It does not yet: the ops below were written before the firmware's were settled, and **a device refuses them as they stand here**. An implementation signs `args` unchanged, so they must be corrected before the first job goes to a real device.

| Here | On the device |
| --- | --- |
| `link.reset` | `net.restart`, with an optional `link`: `all` (the default), `wifi` or `mqtt` |
| `config.apply` with `settings` | `config.apply` with `set`; the keys have dots, such as `flood.max` |
| `contact.put` with `contact_ref` and `name` | `contact.put` with `key` (the contact's node key, 64 hex digits) and the fields to set; a new contact needs `name` and `type` |
| `contact.remove` with `contact_ref` | `contact.remove` with `key` |
| `message.send` with `kind`, `target` and `text` | `message.send` with `text` and either `to` (a node key) or `channel` (a slot) |
| `packet.transmit` with `packet_hex`, Companion and Repeater | `packet.transmit` with `packet` in base64, on a Repeater only |
| `job.get` and `job.cancel` with `target_job_number` | the same ops with `job` |
| not listed | `cli.run` with `line`: signed only, never over LoRa |

## 2. Dispositions

`schemas/dispositions.schema.json`. Each attempt has five dispositions. Each has its own timestamp, or is null, and **none implies another**:

| Disposition | Set when |
| --- | --- |
| `signed` | The attempt's bytes were signed and stored. |
| `transport_accepted` | A transport took a delivery: the broker accepted the publish, or a hold relay took it. Never set before `signed`. |
| `device_answered` | The device answered. It holds the device's `status`, `error` code, `state`, packet `outcome` and `duty_held` flag (each may be null or false) and when it arrived, and is replaced by each later answer. |
| `rf_transmitted` | The device reported a transmission: the message state `transmitted`, or a `packet.transmit` that is `applied` with the outcome `transmitted`. A count, and the first and last time. Each such answer adds its `rf_count`, 1 when absent. |
| `acked` | A direct message was acknowledged natively by its recipient: the device reported the state `acked`. Only ever for `message.send` with `kind` `direct`, never for a channel message. Set once. |

**Broker acceptance is never a device result.** `transport_accepted` says a message was handed over, and nothing about the device. A device that never answers has a null `device_answered` however many publishes the broker accepted.

A set `signed`, `transport_accepted` or `acked` never changes, and `rf_transmitted` only grows.

## 3. Results and correlation

`schemas/result.schema.json`. A device answer carries `signed_by` (the device whose signature verified, or null when none does), the `request_id` and `job_number` it answers, and the answer as the device sends it: a `status` and, depending on it, an `error` code or a job `state`. For a `job.get` the job number is the one of the job it reads, since the read has none of its own. **A request id is also the device request's `id`:** it has the form `rq-<n>` (at most 32 characters of `[0-9A-Za-z._:-]`, no underscore), the pattern of `schemas/result.schema.json`.

**A result is applied to an attempt only when** it is signed by the attempt's own device, and names that attempt's request id and the job number the attempt carries for that device. Anything else is **ignored and counted** (`ignored_results`), never applied: an unsigned result, one signed by another device, one naming another request id, one naming another job number, an answer that is not well formed (below), and a state the attempt's op cannot have (section 4). An attempt that was never signed has no request id to answer.

**An un-numbered op** (section 1.1) has no job number to name, so its answer belongs to it only when it is signed by the attempt's own device, names its request id **and its op**, and carries no job number. An answer with the right request id and another op is a different request's answer (a bridge that withholds a request cannot answer it with an earlier result of the same id), and one that carries a job number is not an answer to it: both are ignored and counted. **The status decides, and the error code is only recorded:**
- `ok` is final and ends the attempt `device_final`. It has no `state`: on the wire the device's result holds its Deployment record, whose own `state` (`provisioned`) is not a job state.
- `refused`, `invalid`, `unknown-op` and `unsupported-version` prove nothing ran when the request was delivered once. After more than one delivery the device may have applied an earlier one, so the job ends `unknown`.
- `failed` can follow the device's write (`storage`, `result-expired`), so the job ends `unknown`, never `failed`.
- `busy` (`rate-limited`, `no-memory`, `marks`) leaves the request standing for the next delivery.

Reading the device's record with `deployment.get` is what settles an `unknown`. The job itself stays `unknown`; the device's record then says what the device holds. `deployment.get` changes nothing, so every answer to it but `ok` and `busy` means nothing ran, and an `ok` without a well-formed record is ignored and counted. **The same answer applied twice is recorded once:** once an answer that is not a plain `busy` has been applied, a later answer to the request is ignored and counted.

**Statuses:** `ok`, `refused`, `invalid`, `unknown-op`, `unsupported-version`, `busy` and `failed`. Their meaning, with the error codes:

| Answer | Means |
| --- | --- |
| `ok` with a `state` | The device has the job, and `state` is where it stands (below). |
| `refused`, `invalid`, `unknown-op`, `unsupported-version` | The device did not run it. |
| `busy` | The device is occupied and did not run it. The attempt stands and is delivered again later. |
| `busy` with error `job-open` | The device is occupied by another open job and did not run it. |
| `refused` with error `replay` and a `mark` | The device has seen this job number. `mark` is the highest job number the device has seen. |
| `failed` with error `duplicate` | The job number already ran, or a power cut lost its answer. What happened is not known. |
| `failed` with error `unknown-job` | The device has no job with that number. |
| `failed` | The device ran it and it failed. |

**Replay and duplicate are error codes, not statuses.** An error code goes only with its status (`replay` with `refused`, `duplicate` and `unknown-job` with `failed`, `job-open` with `busy`), `replay` always carries a `mark` and nothing else does, and a `state` goes only with `ok`. Any other combination is not well formed.

**Device states differ by kind.** A **message** (`message.send`) has message states; every other op is a **device job** with job states.

| Kind | Class | States |
| --- | --- | --- |
| message | open | `queued`, `duty-held`, `transmitted` (direct message), `timed-out` |
| message | final success | `acked` (direct message), `transmitted` (channel message: a channel has no ACK to wait for) |
| job | open | `accepted`, `progress`, `awaiting-confirm` |
| job | final success | `applied` (terminal unless the op needs confirmation, which goes to `awaiting-confirm` instead), `confirmed`; for `packet.transmit`, `applied` with the outcome `transmitted` |
| job | final failure | `reverted`, `failed`; for `packet.transmit`, `applied` with the outcome `expired` or `failed` |
| job | cancelled | `cancelled` |
| either | unknown | `unknown`; for `packet.transmit`, `applied` with the outcome `unknown` |

**`timed-out` is not final.** It does not prove the message was not received, and a late ACK moves it to `acked`. A message in `timed-out` stays `running`, a later `acked` ends it `succeeded`, and at the abandon deadline it ends `unknown`, never `failed`.

**`applied` is final for every job op** and ends the job `succeeded`; a `job.cancel` on a terminal job is refused by the device as not cancellable. **A `packet.transmit` is a device job.** Its state `applied` carries an `outcome` (`transmitted`, `expired`, `failed` or `unknown`) in its result. A duty hold is the state `accepted` with `duty_held` true. The message states do not apply to it (section 4).

A device state of `unknown` is the device saying it does not know how the job ended. It ends the job `unknown`, never `failed`.

**The answer to a `message.get`** carries the device `epoch`. When the entry is found, `state` is the entry's state, applied like any other state. When it is not found the answer is `ok` with `state` `unknown` and the current epoch: the entry was evicted, lost to a reboot, or never sent, and these cannot be told apart. That answer settles nothing: it is never `refused`, never `failed` and never "nothing ran", so the job stays where it is and is not delivered again. Contrast `unknown-job` from a `job.get` on a job op, which ends the job `unknown` (job lifecycle contract, section 4).

**What can be cancelled.** A `job.cancel` is useful only while the job's latest state is in its op's `cancellable_states`: `accepted` and `awaiting-confirm` for the data and settings ops (cancelling an awaiting job reverts it); for `packet.transmit` only `accepted` (a duty hold included): `progress` means the packet is handed to the radio and cannot be recalled. No op lists `applied`, which is terminal. `message.send` has none: the device has no cancel for a message (a `job.cancel` looks only in the job table), so a caller's cancel of a dispatched message is recorded and never sent, and the job runs to its device outcome. A `progress` state would be cancellable only for an update op, which the synthetic catalogue does not have.

## 4. Which states an op can have

`queued`, `duty-held`, `transmitted`, `acked` and `timed-out` are **message** states, for `message.send` only. A result with one of them for another op is ignored and counted. `acked` also needs a direct message: for a channel message it is ignored and counted, because a channel has no recipient to acknowledge. A job op's answer with a message state is ignored in the same way, and a message's answer with a job state other than `unknown` too. `duty_held` goes only with the state `accepted` of a `packet.transmit`, and `outcome` only with its state `applied`; otherwise the answer is not well formed.

## 5. No automatic resend

The only repetition of an attempt is **a re-delivery of the identical stored bytes** (job lifecycle contract, section 7), which is safe because the device keeps one run per job number. For an attempt whose outcome is uncertain the Backend:
- never signs it again;
- never sends it by a second route while a delivery of it is open: a route change is a re-delivery of the identical bytes, and only once the current delivery is settled (section 7.6);
- never picks another origin for it.

A user's retry is a new job, with a new job number and a new signature. A Backend never turns an uncertain outcome into a certain one by sending again.

**This is about one job's attempt.** In a multi-gateway send (section 6) each origin is its own job with its own single attempt, which is never sent again. Choosing another origin sends the same packet bytes, already public once any gateway has transmitted them, from a different gateway, and the mesh deduplicates a packet by its hash. That is the design of the profile and not a retry of the uncertain job: the earlier origin's job is left to settle on its own.

## 6. Origin rules for a multi-gateway send (a profile)

A message may be sent from more than one gateway: the user's own Companion, or Repeaters that can reach the destination. These rules decide the **origin**, the gateway whose transmission starts the packet. **The profile applies only to packet sends whose bytes are fixed before the first origin is chosen:** every origin sends the same packet, so a second origin can add nothing the first did not, and the mesh drops a repeat by its hash. Each origin is its own job (section 5). A fixture of kind `origin` states the gateways, a seeded order, the window (10 to 15 seconds), the Companion's timeout (120 seconds) and the send's lifetime (600 seconds).

- **The first origin is the user's Companion** when it is connected, capable, eligible and authorized. Otherwise the first round picks a Repeater.
- **The Companion's 120 seconds.** If it shows no transmission within 120 seconds of the start, the next round picks a Repeater.
- **Rounds continue** until every eligible gateway has heard or transmitted the packet. A gateway is an origin at most once, and there is no other limit on the number of rounds. After an origin's first `transmitted` result the next round begins when the window (10 to 15 s) has run out.
- **The next origin is chosen at random** among the eligible gateways that are **authorized again at that moment** and have neither heard nor transmitted the packet and have not been an origin. The fixtures make the choice deterministic with a seeded `order` in the setup: the first gateway of the order that qualifies.
- **After an origin ends `refused`, `expired`, `failed` or `unknown`,** the next round begins at once and picks another origin. The ended origin is never sent again.
- **Nothing left:** when no gateway qualifies the scheduling closes as `no_candidates`, or as `no_origin` when no first origin could be found.
- **A native DM ACK stops scheduling.** It closes the scheduling as `native_ack` and sends `job.cancel` to the **Repeater** origins whose jobs are still dispatched (no transmission yet), **never to the Companion**. A cancel the device refuses is retried for up to 300 seconds from the ACK, and then given up. A cancelled origin that later reports `transmitted` counts as transmitted. For a channel message the ACK is ignored and counted.
- **The send's lifetime is 600 seconds,** after which the scheduling closes as `lifetime`.

Results per origin: `queued` (the origin's job is `accepted`), `duty-held` (`accepted` with `duty_held`), `transmitted`, `refused`, `expired`, `failed`, `unknown`, and `cancelled` once a cancel was accepted; null before the first report. **"Silent" means no report at all,** and a silent Repeater is waited for until the send's lifetime ends. A Repeater that expires its own hold after 60 seconds reports `expired`, and that starts the next round at once. A result for a gateway that is not an origin, and a result after the first transmission or a final result, are ignored and counted; a result for an origin that is `queued`, `duty-held` or `cancelled` is recorded even after the scheduling closed.

## 7. Routes

An attempt is delivered over a **route**. No new frame is needed: a relayed delivery is the Companion op `rf.request` of the firmware contract, `{"to": <target node key>, "message": <the signed request, as text>, "slot"?, "xid"?}`, which carries the target's signed device-interface request verbatim; the reply comes back on the gateway's `rf` stream, `{"from", "xid", "message"}`, as it came. The gateway adds no authority: the target verifies the signature exactly as on its own link, keeps one run per job number, and answers a repeat with its stored result, `duplicate` or the job's current state. The job number watermark survives reboots and route changes.

### 7.1 Route kinds

| Kind | Path | Who carries it |
| --- | --- | --- |
| `direct` | The target's own link: its broker connection or its Connector hold. | The broker or the hold relay. |
| `reader_bridge` | A Reader session holding a local BLE or USB link to the target itself. | The Reader. |
| `lora_relay` | An online gateway of the same fleet, by `rf.request` over LoRa to the target. | The gateway; `via` is its device id. |

A Reader holding a gateway that hears the target is a `lora_relay` whose gateway is reached through that Reader; `via` is still the gateway.

### 7.2 Who may carry an attempt

Eligibility is checked **before each delivery**, not once per job: a gateway that left the fleet, or went offline, since the last delivery is not used.
- **`direct`:** the target's own link is up.
- **`reader_bridge`:** the Reader session's account is the target's fleet owner or its assigned user, and the device on the session's link proved the target's node key by its hello.
- **`lora_relay`:** the `via` gateway is a device of the **same fleet** as the target, enrolled and active (not revoked, contested or removed), online on its own link, and of a role the catalogue's `relay_roles` lists. The synthetic list is `companion` only; whether a Repeater may relay is an open point (below). A gateway of another fleet, or the target itself, is never a relay.

A refusal by eligibility is the reason `ineligible`, never a device result, and nothing is sent.

### 7.3 Which ops may be relayed

An op may go over `lora_relay` only when its catalogue entry has `relay` true. The firmware relays only ops that opt into LoRa; never write-only settings, `secret`-class ops, `cli.run` or the sensitive ops of its authority rules. The synthetic catalogue marks `device.reboot` (it changes state; repeater and companion), `status.get` (a plain read) and `link.reset` (the connectivity reset that does not reboot; the firmware's name is `net.restart`) as relayable. The firmware has `device.reboot` and `net.restart` on its LoRa list since v0.4.12. `message.send` and `packet.transmit` are radio sends of their own and are not; `config.apply` is not either, because the synthetic catalogue cannot tell a write-only key apart. The Backend's own `job.get` and `job.cancel` are relayable too: the firmware's point-to-point list includes them, and a job's owed result is fetched with `job.get` over any path, so the status read of a relayed job can go the same way. `message.get` is not (a message is the Companion's own, and a message's Companion is not a relayed target here), and neither are `contact.put` and `contact.remove`.

`direct` and `reader_bridge` carry every op the target's role takes. **An op that is not relayable is never offered a `lora_relay` route:** the route choice skips it, and a caller who names a gateway (`via`) for it is refused `not_relayable` at create, before anything is signed.

### 7.4 Route choice

The Backend picks, **per delivery**, the first eligible route in this order:
1. `direct`;
2. `reader_bridge`;
3. `lora_relay`, through the caller's named gateway when one is named, else the first gateway of a seeded order that is eligible, not in its relay wait, within its hourly budget (section 7.7), and has not refused this attempt.

A named gateway that is not eligible refuses the delivery `ineligible`; it is never replaced by another gateway. When no route is eligible the delivery waits as `no_route`, nothing is sent, and the job's own deadlines (job lifecycle contract) decide. The fixtures make the order deterministic, as the origin profile does.

### 7.5 Relay answers are not device results

The gateway's own answer to `rf.request` is a **relay answer**, kept on the delivery and apart from `device_answered`:

| Relay answer | Means | Then |
| --- | --- | --- |
| `relay_accepted` | The gateway took the bytes for transmission. It sets `transport_accepted`. | Wait for the target's answer on the `rf` stream. |
| `relay_busy` with `wait_s` | The gateway's duty window or queue holds it. Nothing was transmitted. | The same gateway again after `wait_s`, or another eligible route at once. |
| `relay_refused` with a code (`too-large`, `unknown-op` at the gateway, `not-eligible`) | The gateway did not take it. Nothing was transmitted. | Another eligible route at once. |

A relay answer **never** sets `device_answered`, never ends the job and never counts as "nothing ran" for the target. **The only result is the target's own:** its signed answer, carried back verbatim, is applied by section 3 exactly as a direct answer (signed by the target, naming its request id and its job number). A reply signed by the gateway, or by anyone else, is ignored and counted.

**The gateway's request.** Each `lora_relay` delivery is one `rf.request` of its own, signed by the Backend for the gateway: a new request id, the gateway's next job number, `to` the target's node key and `message` the target's stored bytes, unchanged. It is numbered and stored with the delivery before it is sent, over the gateway's own link, and it is sent once. The Backend sends no `slot` and no `xid`, so it goes point to point as a new radio message. The gateway's answer is read only when the gateway signed it and it names that request id and job number:

| The gateway answers | Relay answer |
| --- | --- |
| `ok` with a result `{"xid", "frames"}` | `relay_accepted` |
| `busy` with a result `{"wait_s"}` (error `duty`) | `relay_busy` with that `wait_s`, at most 3600 |
| `busy` without a `wait_s` (another message is being sent, or no memory) | `relay_busy` with a `wait_s` of 30 |
| `refused` with error `replay` and its `mark` | `relay_busy` with a `wait_s` of 1; the gateway's next job number is above the mark |
| `invalid` with error `too-large` | `relay_refused` `too-large` |
| `unknown-op` | `relay_refused` `unknown-op` |
| any other `refused` or `invalid`, or `unsupported-version` | `relay_refused` `not-eligible` |
| `failed`, or `ok` without that result | none: it does not say whether anything was transmitted, so the delivery stays open to its deadline |

A gateway whose link refused the `rf.request` before it was sent settles the delivery `ineligible`. Once it was sent, a gateway that goes offline before it answers leaves the delivery open to its deadline, because it may have transmitted.

### 7.6 Never sent twice while uncertain

- **The bytes never change.** A route change is a **re-delivery of the identical stored bytes** (job lifecycle contract, section 7): never a re-sign, never a new job number.
- **Another delivery is allowed only when the current one is settled:** it was never transmitted (`relay_busy`, `relay_refused`, or a route that turned ineligible before a transport took it), or its **deadline passed** with no device answer. Then a re-delivery is harmless: the target's replay guard answers the stored result, `duplicate` or the current state.
- **While a delivery is open no other route is tried.** That is the "no silent re-send while uncertain" rule; the request waits as `delivery_open`.
- **Deadlines** are a fixture parameter: 60 seconds for `direct` and `reader_bridge`, and 120 seconds for `lora_relay`, since the first answer after a boot is slow.
- **The answer settles the attempt.** A device answer from any route settles the open delivery as `device_answered` and is applied as section 3 says. A later answer to the same bytes from another route is the device's stored result, applied as an ordinary later answer.
- **A user's retry is still a new job,** with a new job number and a new signature.

An answer that proves nothing ran (`refused`, `invalid`, `unknown-op`, `unsupported-version`, a `replay`, and `busy` with `job-open`) ends the attempt as `nothing_ran` on every route, as on the target's own link; an answer with a final state ends it as `device_final`. A plain `busy`, an open state, `duplicate` and `unknown-job` leave it standing, and the job lifecycle decides what follows. **A new attempt after `nothing_ran` is a new attempt, not a re-delivery:** a `replay` answered with its `mark` (as after a reboot, when the first signed job is refused) is followed, when the job lifecycle allows one, by an attempt signed above the mark, with new bytes and its own route choice by section 7.4, so it may go over the same relay route that carried the refused one.

### 7.7 Duty cycle

- `wait_s` is honoured: the same gateway is not asked again before it ends.
- Every `lora_relay` delivery counts against its gateway's hourly budget, which the fixture states. A delivery that would exceed it is not sent through that gateway; the next eligible route is used, or the delivery waits.
- No bulk and no flood: one `rf.request` per delivery, point to point.

### 7.8 Facts kept per delivery

`schemas/delivery.schema.json`: the delivery's `id`; its `route` (`kind` and `via`, null except for `lora_relay`); `at`; `relay`, the relay answer with its `wait_s` or `code`, or null; the `transport_accepted` time; the `deadline`; and `settled`, how it was settled (`device_answered`, `relay_busy`, `relay_refused`, `ineligible` or `deadline_passed`), or null while it is open. The attempt's dispositions stay as section 2 has them, one set per attempt: its `transport_accepted` is set by the first delivery a transport took.

A fixture of kind `route` replays runs of steps: `create` (a job with one signed attempt, optionally naming `via`; `by` is `backend` for the Backend's own reads and cancels, and a `job.get` carries the job number of the job it reads), `deliver`, `transport_accept` (for `direct` and `reader_bridge`), `relay_answer`, `result`, `world` (a device or a Reader session changes) and `tick`. Each step's output is the response (`created`; `sent`; `refused` with `not_relayable`, `ineligible` or a section 1 reason; `waiting` with `no_route` or `delivery_open`), the handover to a transport, the ignored result count and every job with its attempt and deliveries.

### 7.9 Open points

Not decided by this draft:
- whether a Repeater may relay: the firmware allows it since v0.4.12 (an enrolled Repeater, for a signed request, point to point only), and the catalogue's `relay_roles` still lists the Companion alone;
- the deadlines and the hourly budget, to be measured on the slowest radio preset;
- the relay answers of section 7.5 are read from the firmware contract's answers to `rf.request`; no fixture here replays the wire form.

## 8. The fixtures' rules

The validator checks:
- **Catalogue:** every op once, with a valid closed args schema, roles, `changes_state`, `internal` and `relay`, and named in this README; no radio send of its own is relayable; `relay_roles` lists device roles.
- **I:** the replay equals `expect` at every step; every `dispositions` document fits its schema; broker acceptance never changes the device answer; a set disposition never changes; `acked` exists only for a direct message; a radio disposition exists only for a radio op; nothing is accepted by a transport before it is signed.
- **J:** every case's verdict equals the replay, and every catalogue op is accepted by at least one case and every refusal reason is shown by one.
- **I and the un-numbered op:** an attempt has a job number exactly when its op is numbered; every result fits `schemas/result.schema.json` unless its step says `ill_formed`, and then it does not; the fixture shows the answer matched by request id and op, a result of another op under the same id, one with a job number and one of another device ignored, and the same answer twice recorded once.
- **K:** each case fails its schema.
- **L:** each run's replay equals `expect`; origins never repeat and one round adds at most one; a further origin comes only after the previous one ended without transmitting, or when the window or the Companion's 120 seconds had run out; nothing is scheduled after the scheduling closed; a native ACK closes only a direct message and cancels only Repeater origins that had not transmitted, never the Companion; a cancel is given up only 300 seconds after the ACK; every origin result appears.
- **M:** each run's replay equals `expect`, and, as properties of every step apart from the replay: the deadlines are 60, 60 and 120 seconds and the order lists every device; every delivery fits its schema, its deadline is its route's, `via` goes with `lora_relay` only, and a delivery's route, time and deadline never change, nor its relay answer, `transport_accepted` or `settled` once set; the request id, job number and bytes of an attempt never change, and every handover carries them; a delivery goes out only on a `deliver` step and only when no other delivery of the attempt is open, and `delivery_open` is reported exactly then; the route is the first eligible one (`direct` only while the target's link is up, `reader_bridge` only while it is down and a Reader session of the owner or assigned user holds a link that proved the target's node key, `lora_relay` only when neither is eligible, for a relayable op, through an active, online gateway of the target's fleet and of a relay role, the named one when one is named, else the first of the order); no gateway is asked within its relay wait, beyond its hourly budget or after it refused the attempt; `not_relayable`, `ineligible` and `no_route` are given exactly when their conditions hold; a delivery is settled `deadline_passed` only at or after its deadline and is never open past it, `ineligible` only on a change of the world before a transport took it, `relay_busy` and `relay_refused` only on that relay answer; a relay answer never moves `device_answered` or the attempt's end; `device_answered` and the end move only on a result signed by the target that names its request id and job number, and any other result is ignored and counted; `nothing_ran` only after an answer that proves it; the attempt's `transport_accepted` is its first delivery's.
- **Coverage:** every fixture file is referenced here and valid; every catalogue op, every step kind of kinds `dispatch`, `origin` and `route`, every refusal reason, every origin result, every route kind, relay answer, relay refusal code, settle reason, route refusal, route wait and attempt end is covered by at least one fixture.

A Backend replaying these fixtures drives its own transport and clock. Output is compared exactly, in the order the fixtures use.
