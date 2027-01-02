# Identity custody contract v1 (draft)

How a full Backend comes to hold a delegated copy of a Device User's MeshCore identity key, what it may use that copy for, how the copy is kept at rest and shared with the other full peers of the same Deployment, and how it ends. Version `1.0.0-draft.1`.

**Draft, implemented in part, not deployed.** With `[custody]` the public core accepts an export, keeps the copy sealed, uses it and ends it ([identity custody](../../../core/README.md#identity-custody)); sharing a copy between peers is a target, not built. It publishes the contract text, the schemas of its documents, golden and refused examples, a profile, and cases replayed against a reference model of the rules, all checked by `npm test`. The reference model is a test oracle written from this text, not an implementation: it seals by bookkeeping, not cryptography. The examples are synthetic: no key, signature, ciphertext, device id, host or user in them is real, and the hosts use reserved example domains.

**Why it exists.** Online messaging goes through the Backend: most Device Users do not carry a powered Companion, and use one directly only in contingency mode (owner, 2026-12-07). The Backend therefore decrypts what is received for a user and builds what that user sends, with a copy of the user's identity key. The decision register (ADR-006) already allows "an explicitly authorized Backend" to hold delegated key material; this contract fixes how.

It builds on five contracts and changes none of them. Where one of them must change, the change is listed under [needs from other contracts](#needs-from-other-contracts):

- [device management](../../device-management/v1/README.md): enrolment, the node key, assignment and its identity job, unassignment, removal, revocation and loss.
- [device dispatch](../../device-dispatch/v1/README.md): signed requests to one device.
- [federation](../../federation/v1/README.md): events between full peers and their revocation bound.
- [endpoint discovery](../../endpoint-discovery/v1/README.md): instance keys and the catalogue.
- [join and recovery](../../join-recovery/v1/README.md): a new peer's convergence, retirement and its wipe, backups and cold recovery.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `schemas/export.schema.json` | The Companion's export of a new identity: signed by its node key, sealed to one instance key. |
| `schemas/custody.schema.json` | The custody record a peer keeps, the status view a Fleet Owner or the assigned user reads, and a refusal. None of them has a field that can carry key material. |
| `schemas/sealed-copy.schema.json` | The sealed copy one full peer gives another. |
| `schemas/audit.schema.json` | An audit entry of custody. |
| `fixtures/examples.json` | A golden document of each kind and documents the schemas must refuse. |
| `profile.json`, `profile.schema.json` | The contract's facts in one document: suite, states, uses, ends, both refusal orders, who holds a copy, where the KEK lives, who reads the status view. |
| `cases/*.json`, `cases/cases.schema.json` | Replayable cases, grouped as export, federate, use, end, KEK and recover. |
| `../../identity-custody-reference.mjs` | The reference model the cases run against. |

## Cases and profile

A case is a list of steps against a fresh world of full peers, devices and a clock: `assign`, `export` (with `tamper` or `mutate` to break it), `deliver` (optionally `via` a carrier), `sync`, `cut`, `heal`, `tick`, `join`, `retire`, `revoke_device`, `use`, `send`, `transmit`, `counts`, `status`, `end`, `kek_lost`, `rotate`, `keks`, `backup`, `age_out`, `recover`, `confirm` and `audit`. A step may store its answer with `as`; a later step names it `$name` or `$name.field`. Each case cites the rules it exercises.

`npm test` replays every case against the reference model and requires:

- every step that answers has an `expect`, and the answer contains it (a subset, at any depth);
- a case stops at its first error;
- every audit entry fits `schemas/audit.schema.json`, checked after every step, including what peers replaced by a cold recovery wrote; every status view fits its schema;
- an export refused by a check before `seal_failed` was refused without opening the seal;
- a carrier (broker, Connector, Reader or Proxy) can neither open an export it carries nor change its bytes in transit; that a Backend refuses a changed export is the `tamper` and `mutate` cases' part;
- after every step, no private key material is visible in any answer, log, audit entry, record, status view, use count or backup, and no nonce or sealed value outside the federated events;
- coverage: every rule of [Rules](#rules) is cited by a case and every citation names a rule; the cases reach every export and use refusal, every state, every way custody ends (including the two of cold recovery) and every carrier.

The profile must match the reference model, the order of [Refusals](#refusals) and the custody schema's states. Each check has a test in `contracts/identity-custody-check.test.mjs` that breaks it and requires a failure.

## Terms

- **Identity:** a MeshCore identity: an Ed25519 key pair whose public key names the identity on the mesh. Its **private key** is the material this contract is about.
- **Canonical holder:** the Companion that made the identity. It keeps its own copy for direct use (ADR-006).
- **Custody copy:** the Backend's delegated copy of the private key.
- **Custodian:** a full peer that holds a custody copy. Under this contract every active full peer of the Deployment is one (`ic-federate`).
- **Assignment, stamp:** a device's assignment to one Device User, as device management records it. Every assignment and unassignment is one federated `assignment` put with a **stamp**, and a later stamp overtakes an earlier one.
- **Node key:** the device's own Ed25519 signing key, bound at enrolment. It is not the identity key: it signs what the device says, and never decrypts a message.
- **Instance key:** a full peer's Ed25519 key, listed in the Deployment's catalogue (endpoint discovery). A peer's **sealing key** is the X25519 key derived from it (`ic-seal`).
- **Key-encryption key (KEK):** the secret under which a peer wraps every custody copy it stores. It lives outside the database (`ic-at-rest`).

## The decisions this contract carries

| Question | Answer | By |
| --- | --- | --- |
| Where is an identity key made? | **On the Companion.** The Backend receives an exported copy. | the owner, 2026-12-07 |
| Which Backends of a Deployment may hold a copy? | **Every active full peer**, each copy sealed to that peer's own key. | the owner, 2026-12-07 |
| How is a copy protected at rest? | **Wrapped under a key-encryption key kept outside the database**, in a separate file or the OS keystore, so an unattended restart works and a database copy alone reveals nothing. | the owner, 2026-12-07 |
| May a Device User withdraw the Backend's copy while assigned? | **No.** Custody follows the assignment, and only the Fleet Owner, or the system at an account disable, ends an assignment. A Device User's privacy covers their position and their private messages, which no other role reads. | the owner, 2026-12-07 |
| How does the Companion learn which key to seal to? | From the identity job, a signed request it already authenticates (`ic-recipient-from-job`). | the coder, following device dispatch |
| What happens to custody after a cold recovery? | Every copy is suspended until its device confirms the assignment again (`ic-restore-suspend`). | the coder, following join and recovery's revocation of restored credentials |

## How a copy comes to exist

1. **Assignment.** A Fleet Owner assigns a Companion to a Device User (device management, `dm-assign`). The assignment is in force in the Backend at once. Custody of the new identity is `pending` (`ic-pending`).
2. **The identity job.** The peer that holds the device's connection makes the identity job, as device management already says. Under this contract the job asks the Companion to **make a new identity** for the assignment, rather than giving it one (`ic-origin`). The job names the assignment's stamp and one **recipient**: the instance id and instance key of the peer that made the job (`ic-recipient-from-job`). It is signed as every device dispatch request is. A Companion that cannot authenticate the request makes nothing.
3. **The export.** The Companion makes the key pair and keeps the private key as its canonical copy. It then answers with an **export** (`schemas/export.schema.json`), carrying:
   - the Deployment id, the device id, the assignment's stamp and the identity's public key;
   - the recipient's instance id and the SHA-256 fingerprint of the recipient's instance key;
   - the private key sealed to that recipient (`ic-seal`);
   - the job id, a nonce and the time.

   The whole export is signed by the device's node key (`ic-export-signed`).
4. **Transport.** The export travels as the job's answer by whatever path the job took: the broker, a Connector's hold, or the Reader over a USB cable during an enrolment. Every carrier relays it byte for byte, and none of them can open it, because only the recipient's key opens the seal (`ic-carriers-blind`).
5. **Acceptance.** The recipient accepts the export only if every check of `ic-export-accept` passes. It then opens the seal, checks that the private key derives the stated public key (`ic-key-matches`), wraps the key under its KEK (`ic-at-rest`), and marks custody `held`. Each refusal is one code of [refusals](#refusals); nothing is stored, and the refusal is audited without the export's sealed part.
6. **Federation.** The recipient seals the key to every other active full peer in its current catalogue, and gives each the copy as a federated `custody` event (`ic-federate`, `schemas/sealed-copy.schema.json`). A peer that joins later gets its copy from any custodian once it has converged.

A **re-delivery** of the same export (the same job, stamp and nonce) is answered as the first time and stores nothing new (`ic-export-replay`). A different export for an assignment that already holds a copy is refused `custody_exists`: a new key is a new assignment (`ic-one-key-per-assignment`).

## What a copy may be used for

Only two uses, both for the assigned user, while custody is `held` (`ic-use`):

| Use | What it is |
| --- | --- |
| `decrypt` | Decrypting a received packet addressed to the identity, or a message of a private channel the identity holds, into the assigned user's history. |
| `send` | Building and signing a packet of the assigned user's own send attempt. Only for an identity whose record says `may_send` (`ic-send-as`). |

Nothing else may use a copy (`ic-no-other-use`):
- no answer of the Reader API, the Admin API, device management or settings, to anyone, the assigned user included;
- no log, metric, trace, crash report, export, backup outside the KEK's wrap, fixture or test;
- no observation read; observations never confer decryption rights (decision register);
- no other user's request.

An Instance Admin or a Fleet Owner reads the **status view** only (`ic-status-view`): the state, the identity's public key and its fingerprint, the device, the assigned user's account id, how many peers hold a copy, and when the state last changed. They never read a key, and owning or administering a device never grants access to its user's messages (ADR-005).

**Receive-only identities.** A delegated receive identity (ADR-007) has `may_send` false. The Backend never builds a send for it, and the check is the Backend's own, not the Reader's (`ic-send-as`).

**Uses are counted, not logged per message** (`ic-use-count`): each custodian keeps, per identity and per day, a count of `decrypt` and of `send` uses. No content, no packet and no peer address goes with the count.

## At rest

- **Wrapped** (`ic-at-rest`): a custodian stores a copy only wrapped under its KEK, with an authenticated cipher bound to the identity id and the instance id. The KEK is in a file outside the database, or in the OS keystore, readable only by the Backend's process. A copy of the database, of a backup or of a federation log alone reveals no key.
- **Unattended restart:** a restart reads the KEK and needs no person. A missing or wrong KEK stops custody on that peer: every copy there is `unavailable` and no use happens. The rest of the Backend keeps running (`ic-kek-missing`).
- **Generations:** every KEK has a generation id, such as `kek-3`, which is not secret, and every wrap names the generation it was made under.
- **Rotation** (`ic-kek-rotate`): a new KEK generation re-wraps every live copy in one transaction. The old generation is then **retired**: it wraps nothing new and opens nothing live. It is kept apart from every backup until the last retained backup wrapped under it has aged out, and only then destroyed. The rotation is audited with both generation ids and never a key.
- **Backups** (`ic-backup`): a backup (join and recovery) carries wrapped copies only, and names the KEK generation each copy needs. It never carries a KEK. A restore of a backup whose generation was destroyed restores every copy of that generation `unavailable`: custody of those assignments has ended in effect, and each assignment needs a new identity (unassign, then assign). An operator who wants a restore that keeps custody keeps a copy of the KEK apart from every backup, as the owner keeps the recovery key apart from them.

## How custody ends

Custody follows the assignment (`ic-follows-assignment`). It ends at once, on every custodian that hears of it, when the assignment ends:
- by the Fleet Owner's unassignment, removal, revocation or report of loss (device management);
- by the system's unassignment when an Instance Admin disables the account (`dm-system-unassign`).

A Device User cannot end it while assigned (owner, 2026-12-07; `ic-no-user-withdrawal`).

At the end (`ic-end`):
1. The custodian destroys its copy, and its wrap, in the same transaction that records the end. From then on, no use of that identity happens on that peer.
2. The end travels as a federated tombstone of the `custody` event, so every other custodian destroys its copy when it receives the tombstone.
3. A send attempt for that identity that has not yet been transmitted is refused with nothing sent (`identity_ended`). One already transmitted keeps the outcome it has. An uncertain one stays `unknown` and is never resent by another route (send safety).
4. The identity job's retirement (device management, `identity.retire`) asks the Companion to retire its own copy. That step may be late, as device management says. The Backend's custody does not wait for it.

**What an end cannot undo** (`ic-end-limits`):
- what was already decrypted into the user's history: it is the user's, and stays theirs;
- the Companion's own copy, until its retirement job is delivered, or forever on a lost device;
- a copy a custodian's operator took out of the process, which no protocol can recall;
- a custodian cut off from federation keeps its copy until it hears of the end. That gap is bounded only by federation's revocation bound.

**Rotation** (`ic-rotate`): an identity is never re-keyed in place. A new key is a new assignment: unassign, then assign (device management, `dc-unassign-first`). The old identity's custody ends; the new one starts `pending`.

## Cold recovery and restored backups

A backup restored by a cold recovery holds custody records and wrapped copies as they were when it was taken. It cannot know about an assignment that ended after it. So after a cold recovery, every restored copy is **suspended** (`ic-restore-suspend`):
- no use of it happens;
- the status view says `suspended`;
- it becomes `held` again only when its device answers a new identity-confirm request, signed by its node key, naming the current stamp of its assignment;
- a device whose assignment the restored state does not hold, or whose node key is revoked, has its copy destroyed.

A device that never comes back online keeps its user's copy `suspended` for good, and online messaging stays stopped for that user until the Fleet Owner reassigns the device or gives the user another. That is the rule working as intended, not a fault.

A recovery does not restore KEKs. With no KEK copy, every restored copy is `unavailable`, and each assignment needs a new identity: unassign, then assign.

## Peers joining and leaving

- **A peer that joins** gets its copies only after it has converged (join and recovery, `jr-serve-after-converge`), sealed to its listed instance key by any custodian that holds one (`ic-federate`).
- **A peer that is retired** wipes its copies with everything else when it wipes (`jr-retire-wipe-report`). Until it is removed from the catalogue, no custodian seals a new copy to it (`ic-no-seal-to-retiring`).
- **A Proxy, a broker, a Connector and a Reader** are never custodians, and never receive a copy or an export in any form they can open (`ic-carriers-blind`).

## Refusals

An export is refused, with nothing stored, by the first failing check of `ic-export-accept`, in this order. Every check that needs no private material comes first. Then comes whether this peer can keep a key at all. Only then is the seal opened, so a peer never holds a plaintext key it could not store:

| Code | When |
| --- | --- |
| `malformed` | The export does not fit its schema. |
| `foreign_deployment` | It names another Deployment. |
| `wrong_recipient` | It names another recipient, or a key fingerprint other than the recipient's own. |
| `unknown_device` | The device is not enrolled in this Deployment. |
| `device_revoked` | The device's node key is revoked. |
| `bad_signature` | The node key's signature does not verify. |
| `unknown_job` | No identity job of this device has that job id. |
| `stale_assignment` | The stamp is not the device's current assignment, or a later one overtook it. |
| `replayed_nonce` | The nonce was used by another export of this device. |
| `custody_unavailable` | This peer has no usable KEK (`ic-kek-missing`). |
| `seal_failed` | The sealed part does not open with the recipient's key. |
| `key_mismatch` | The opened private key does not derive the stated public key. |
| `custody_exists` | The assignment already has a copy of another key. |

A use of a copy is refused, with nothing decrypted and nothing sent, as follows:

| Code | When |
| --- | --- |
| `identity_ended` | Custody has ended (`ic-end`). |
| `custody_suspended` | A cold recovery restored the copy and its device has not confirmed it yet (`ic-restore-suspend`). |
| `send_not_allowed` | A send for an identity whose record does not say `may_send` (`ic-send-as`). |
| `not_assigned_user` | Anything but the assigned user's own messaging (`ic-use`). |

`custody_unavailable` also refuses a use on a peer with no usable KEK.

## Sealing

`ic-seal`: a copy, or an export's private key, is sealed with HPKE (RFC 9180), base mode:
- KEM: DHKEM(X25519, HKDF-SHA256);
- KDF: HKDF-SHA256;
- AEAD: ChaCha20-Poly1305;
- recipient key: the X25519 key derived from the recipient's Ed25519 instance key, as RFC 7748 and libsodium's conversion define it;
- info: the string `mecon-identity-custody/1`, the Deployment id, the identity's public key and the recipient's instance id, in that order, each separated from the next by one `|` (U+007C); no part may contain `|`. This binds the seal so a sealed key cannot be replayed to another identity, peer or Deployment.

The sealed value is the encapsulated key and the ciphertext, each base64url without padding. Opening the seal gives exactly 64 bytes, and only this layout (`ic-plaintext`):

| Bytes | What |
| --- | --- |
| 0 to 31 | The clamped Ed25519 secret scalar, little-endian: bits 0, 1 and 2 of byte 0 are clear, bit 7 of byte 31 is clear, and bit 6 of byte 31 is set. |
| 32 to 63 | The prefix: the second half of the SHA-512 of the seed, used for deterministic signing nonces. |

This is the expanded form MeshCore keeps, not a 32-byte seed. The seed is not carried, and is not needed to decrypt or to sign. The ciphertext of a well-formed seal is therefore 80 bytes: 64 of plaintext and a 16-byte tag. The export schema accepts a ciphertext of 16 to 128 bytes (22 to 171 base64url characters), so that a seal of a plaintext of another length is still a well-formed export: the recipient opens it and refuses it `key_mismatch`, as below, rather than `malformed` before the key check.

`ic-key-matches` derives the public key as the scalar times the Ed25519 base point, encoded as RFC 8032 encodes a point. It does not hash a seed. A plaintext of another length, or a scalar that is not clamped as above, is `key_mismatch`.

**Why the assignment's stamp is not in `info`:** the `info` string binds the Deployment, the identity's public key and the recipient. That is enough, because a key is never reused across assignments (`ic-one-key-per-assignment`): a new assignment always has a new public key, so a sealed key cannot be replayed into another assignment either.

This draft fixes the construction; it has not run against the firmware. Whether the Companion's firmware can seal with HPKE, or needs another construction, is in [needs from other contracts](#needs-from-other-contracts).

## Audit

Every custody event is audited by ids (`ic-audit`). An entry names:
- the kind: `export_accepted`, `export_refused`, `custody_held`, `copy_sealed`, `copy_received`, `custody_ended`, `custody_suspended`, `custody_restored`, `custody_unavailable`, `kek_rotated` or `use_counted`;
- the identity id and its public key's fingerprint, the device id, the assignment stamp, the instance id, the refusal code where there is one, and the actor (an account id or `system`); for `kek_rotated`, the new and the retired KEK generation ids;
- the time.

No entry carries a private key, a sealed value, a KEK, a nonce or any message content. The audit schema has no field that could (`ic-audit-no-material`).

## Rules

- `ic-origin`: The Companion makes the identity's key pair, on the identity job of an assignment. No Backend makes one.
- `ic-pending`: An assignment's custody is `pending` from the assignment until an export is accepted.
- `ic-recipient-from-job`: The Companion seals only to the recipient the signed identity job names. It never seals to a key it was not given in an authenticated request.
- `ic-export-signed`: An export is signed by the device's node key over every field but the signature.
- `ic-carriers-blind`: The broker, a Connector, a Reader and a Proxy relay an export or a copy byte for byte and cannot open it.
- `ic-export-accept`: A recipient accepts an export only after every check of [refusals](#refusals) passes, in that order: the checks that need no private material, then a usable KEK, and only then opening the seal. No peer opens a seal it could not store.
- `ic-key-matches`: The opened private key must derive the export's public key, as the scalar times the base point.
- `ic-plaintext`: The sealed plaintext is the 64-byte expanded key of [sealing](#sealing): a clamped scalar, then the prefix.
- `ic-export-replay`: The same export delivered again is answered as the first time and changes nothing.
- `ic-one-key-per-assignment`: An assignment has at most one identity key. A new key needs a new assignment.
- `ic-at-rest`: A custodian stores a copy only wrapped under its KEK, which is outside the database.
- `ic-kek-missing`: Without a usable KEK, custody on that peer is `unavailable` and no use happens; the rest of the Backend runs.
- `ic-kek-rotate`: A KEK rotation re-wraps every live copy in one transaction under a new generation. The old generation is kept, apart from the backups, until no retained backup needs it, and is then destroyed.
- `ic-backup`: A backup carries wrapped copies with the KEK generation each needs, and never a KEK.
- `ic-federate`: Every active full peer of the catalogue holds a copy, sealed to its own instance key and given as a federated `custody` event; a joining peer gets one after it converges.
- `ic-no-seal-to-retiring`: No copy is sealed to a peer that is retiring, retired or removed.
- `ic-use`: A copy is used only to decrypt for, and send as, the assigned user, while custody is `held`.
- `ic-send-as`: A send is built only for an identity whose record says `may_send`.
- `ic-no-other-use`: No answer, log, metric, trace, export, observation read or other user's request ever uses or carries a copy.
- `ic-status-view`: Fleet Owners, Instance Admins and the assigned user read the status view only.
- `ic-use-count`: Uses are counted per identity, per day and per use, with no content.
- `ic-follows-assignment`: Custody ends exactly when the assignment ends, by whichever operation ends it.
- `ic-no-user-withdrawal`: A Device User cannot end custody while assigned.
- `ic-end`: At the end, every custodian destroys its copy when it hears of it, and a send not yet transmitted is refused with nothing sent.
- `ic-end-limits`: The status view and the documents say what an end cannot undo.
- `ic-rotate`: A key is never replaced in place; a new key is a new assignment.
- `ic-restore-suspend`: After a cold recovery, every restored copy is suspended until its device confirms the current assignment.
- `ic-audit`: Every custody event is audited by ids.
- `ic-audit-no-material`: No audit entry, event or answer carries a private key, a sealed value, a KEK or a nonce.
- `ic-seal`: Sealing is HPKE base mode with the suite and info above.

## Needs from other contracts

- **device management and device dispatch:**
  - The identity job asks the Companion to **make** an identity, not to take one. It needs an `identity.assign` op that carries the assignment's stamp and the recipient, and whose answer is an export.
  - It needs an `identity.confirm` op for `ic-restore-suspend`.
  - The device view's `identity_sync` gains the custody state, or a link to the status view.
- **federation:** a `custody` kind whose data carries only the sealed copies of `schemas/sealed-copy.schema.json`, each to one named instance key. Today `fd-not-federated` refuses delegated key material outright. This is the one sealed exception the owner decided, and the federation contract must name it. Its tombstone ends custody on every peer.
- **join and recovery:** a restored peer marks every custody copy `suspended` (`ic-restore-suspend`), and a backup never carries a KEK (`ic-backup`).
- **the firmware:**
  - making a key pair on the identity job;
  - sealing to the named recipient with the construction of `ic-seal`, or stating another;
  - signing the export with the node key;
  - answering `identity.confirm`.

  None of this has run on a device.
- **Reader API and reader-core:** nothing new. The Reader never reads custody beyond what the identity list already says.

## Residual risks

- A Backend's operator can read every key that Backend holds while it runs. Custody is protected by the application's rules and by sealing in transit and at rest, not against the operator. ADR-006 says so; the documents shown to users must say it too.
- Sealing uses the X25519 conversion of each peer's Ed25519 instance key, so one secret serves both signing and sealing, and rotating one rotates the other. This draft keeps the conversion because the catalogue lists one key per instance today, and the conversion is sound and widely used. A separate X25519 sealing key beside the instance key would decouple them; it would be a change to endpoint discovery.
- Every full peer holds every copy (owner, 2026-12-07). One compromised peer exposes every identity of the Deployment, where a single custodian would have exposed only its own.
- A peer cut off from federation keeps using a copy whose assignment has ended, until it hears of the end.
- A lost Companion keeps its own copy and can decrypt what it hears over the radio. No Backend action changes that.

## Not established

- The sealing construction has not run on the firmware.
- No Backend implements custody. The cases have run only against the reference model.
- The cost of decrypting every packet for every held identity on a small host is not measured.
