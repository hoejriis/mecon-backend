# Join and recovery contract v1 (draft)

How a new instance joins a Deployment (an invitation with a pairing code, or the continuity package of a Companion; what each side proves; the approval; the catalogue version that admits it; the first catch-up through federation), how a Deployment changes profile and keeps its identity (add the new place, converge, retire the old; the root key rotates), how a peer is retired and removed from the catalogue, and how a Deployment is rebuilt from its recovery key and a backup when no trusted Backend survives, with what that can and cannot give back. Version `1.0.0-draft.1`.

**Draft, interface only; target, not built.** No Backend implements any of it. The cases are synthetic and run against a fake world of peers, a clock the cases move and federation links that are up or cut, never a real Backend, network, key or code. The ids, hosts and codes in the fixtures are made up and use reserved example domains. Six choices are open and queued for the owner ([open choices](#open-choices-for-the-owner)); until they are answered the contract is written to the first, most conservative, option of each.

It builds on four contracts and changes none of them: the [federation contract](../../federation/v1/README.md) (the registry, the final sequence, the owner confirmation and the wipe rule of retirement, the signed requests, the catch-up this contract's join ends in), [endpoint discovery](../../endpoint-discovery/v1/README.md) (the Deployment id derived from the genesis key, the signed catalogue, the root chain, the instance keys and the identity proof), [cross-peer sends](../../cross-peer-sends/v1/README.md) and [coverage ingestion](../../coverage-ingestion/v1/README.md) (whose credentials are restored, and revoked, by a recovery). Where this contract says what the federation contract left out (`fd-retire-scope`), it adds to it and does not restate its rules.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `profile.json` | The contract as data: the parameters, the code, the routes, what each side proves, the moves between profiles, what the owner must hold, what a recovery can give back, the refusals, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established, the open choices and the decided ones. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/invitation.schema.json` | The invitation shown beside the pairing code. The code is not a field of it. |
| `schemas/join.schema.json` | The answer to a hello, the presentation, the inviting peer's record of it, the approval recorded in the registry, and a peer's signed report of what it holds. |
| `schemas/package.schema.json` | The continuity package of a Companion: sealed, public data only. |
| `schemas/retirement.schema.json` | The signed report of a wipe and the owner's revocation of a retired peer's key. |
| `schemas/recovery.schema.json` | A backup and a recovery request. The recovery key is not a field of either. |
| `fixtures/examples.json` | A golden document of each kind (12) and 32 documents the schemas must refuse. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/invitation.json` | 8 cases: the code (its form, shown once, lifetime at its edge, single use, wrong guesses and the lock, what it binds), who may make, list and cancel one, an isolated peer. |
| `cases/proof.json` | 6 cases: the new peer verifying before it sends the code, a peer or catalogue of another Deployment, six forged catalogues, the inviting instance's proof, the new peer's proof of its key, a taken id or key, a challenge used twice or too late. |
| `cases/approval.json` | 14 cases: a leaked code presented first and the fingerprint that refuses it, a package join bound to the key, the limit on hellos, a join then converge, an unapproved join and the window at its edge, who may approve, rejection, the catalogue version and its refresh, rollback and conflict, a ninth endpoint, the root key and its delivery, a Proxy address, a continuity package and the limit on undecided ones. |
| `cases/continuity.json` | 8 cases: a move from Cloud Only to Local Only keeping the Deployment id, to Local + Proxy, to many peers and a Proxy, and to Local Only; root key rotation, the chain's limit, a Proxy replaced, the last peer. |
| `cases/retire.json` | 5 cases: retirement in order, a peer retired while unreachable that returns with and without events nobody else has, removal from the catalogue, the signed report, the owner's revocation, the root rotated. |
| `cases/recovery.json` | 13 cases: recovery from the key and a backup, from the key alone, refused without the key, with a wrong key, a foreign or altered backup, too few holders, beside a live peer; what the old peers can no longer do; the version and marker of the recovered catalogue, a rival chain and a marker that does not verify; enrolling after a recovery. |

54 cases in all, in 6 files. `npm test` in `contracts/` replays every one. `node scripts/gen-join-recovery.mjs --check` fails when the generated files differ from what the sources produce.

## Terms

- **Instance, peer:** a full Backend of one Deployment, cloud or local, with its own database and an instance id of lowercase letters, digits and hyphens. A **Proxy** is not an instance: its public address is an endpoint of kind proxy in the catalogue, for a Local Backend (`jr-proxy`).
- **Genesis key, root key, instance key:** the genesis key's hash is the Deployment id and signs only the first link of the chain; the root key signs the catalogue; an instance key signs an instance's answers and requests. All three are Ed25519 keys as endpoint discovery states them. The **recovery key** is the genesis private key (`jr-recovery-key`).
- **Signer:** a peer that holds the root private key. None is a signer unless an administrator names it at approval (`jr-root-delivery`).
- **Invitation, code:** an invitation names who may take a presentation; the code is the secret that shows the presenter was given it (`jr-code-format`). **Presentation:** what a new peer sends once it has verified the other side. **Join, pending join:** the inviting peer's record of a presentation, until it is approved, rejected or expires.
- **Continuity package:** the sealed public data a Companion carries so that a new peer can find and verify a Deployment (`jr-package`).
- **Backup:** a sealed export of one peer's federation snapshot (`jr-backup`). **Cold recovery:** rebuilding a Deployment on a new host with the recovery key when no trusted peer survives.

## Messages

Every route is a target interface. The catalogue is endpoint discovery's own well-known document; the routes below carry the new peer's side of a join.

| Route | Authentication | What it does |
| --- | --- | --- |
| `POST /api/join/v1/hello` | none; the body names the Deployment and carries a nonce | Answers the catalogue in its full form for an invitation, the inviting instance's signature over the nonce and a challenge. A body naming another Deployment is 403 foreign_deployment and nothing else. |
| `POST /api/join/v1/requests` | the signature of the key the body asks to be listed under | The presentation of `schemas/join.schema.json`. 202 and a pending join, or a refusal. |
| `GET /api/join/v1/requests/{instance_id}` | none; answers only the catalogue that already lists the asker, or the state of its join | 202 approval_required, 403 join_rejected, 410 approval_expired, or 200 with the catalogue that lists the asker. |
| `GET /api/join/v1/report` | a signed request of a peer, as in federation | The peer's signed vector report. |
| `POST /api/join/v1/root` | a signed request of a signer, as in federation | The sealed root key, to a peer whose report passed. Never through a Proxy. |

Approval, rejection, the naming of a signer, the confirmation of a retirement, the owner's revocation and a recovery are acts of an administrator or of the owner at an interface this contract does not define; the cases call them by name.

## What each side proves

| Side | Proves | How |
| --- | --- | --- |
| the new peer | that it holds the private key of the public key it asks to be listed under | a signature over the presentation, bound to the invitation and a one-use challenge (`jr-prove-possession`, `jr-prove-challenge`) |
| the new peer | that it was given the invitation | the code, which is checked against a digest, is counted, and is single use (`jr-code-attempts`, `jr-code-single-use`). It proves nothing about who holds the key: only the approval does. |
| the existing peer | that it belongs to the Deployment the invitation names | a catalogue whose id is the hash of its genesis key and whose chain and signature verify (`jr-prove-catalogue`) |
| the existing peer | that it is the instance that made the invitation | the signature of the key the catalogue lists for that instance over the new peer's nonce (`jr-prove-inviter`) |
| an administrator | that the Deployment wants this peer | the approval, recorded in the registry with who and when (`jr-approve-admin`) |

A join goes in this order (`jr-prove-first`, `dc-verify-before-code`):

1. An administrator at an existing peer makes an invitation (`jr-invite-admin`) and shows the code to the person who will type it, once (`jr-code-once`). The invitation names the Deployment id, the inviting instance, the kind, the lowest catalogue version and the origin to ask.
2. The new peer asks the origin for the catalogue with a nonce. It accepts the answer only if the Deployment id is the hash of the genesis key in it, the chain and the signature verify, the version is not below the invitation's and the inviting instance signed its nonce (`jr-prove-catalogue`, `jr-prove-inviter`). It has no trust on first use: nothing but the id of the invitation is taken on faith, and the address is the invitation's.
3. Only then does it present the code with its instance id, kind and key, signed by that key, bound to the other side's one-use challenge (`jr-prove-possession`, `jr-prove-challenge`, `jr-id-form`). The code is counted, locked after 5 wrong attempts, and spent once it passes (`jr-code-attempts`, `jr-code-single-use`). The join is **pending** (`jr-approve-required`): the new peer has no key in the catalogue and no standing.
4. An administrator approves within 3600 seconds at a peer that holds the root key (`jr-approve-admin`, `jr-approve-window`), or rejects (`jr-approve-reject`). The new peer shows the **fingerprint** of its key on its own screen (the first 64 bits of the SHA-256 of the key's 32 raw bytes, sixteen hex digits in four groups), the inviting peer shows the fingerprint of the key that presented the code, and the approval must carry the one the administrator read from the new peer. A mismatch is refused and cancels the join (`jr-approve-fingerprint`), so a leaked code that someone else presents first buys that person nothing. The approving peer makes the `peer` event of the new instance, active, carrying who approved and when (`jr-registry-active`), and the next catalogue version, signed by the root and listing the new peer (`jr-catalogue-bump`).
5. The new peer asks for the decision, verifies the catalogue that lists it, and starts as a peer that has not converged. It reads the approving peer's snapshot and events through federation (`jr-initial-sync`) and serves nothing until it has (`jr-serve-after-converge`). Other peers take in the new catalogue version by refreshing it from any peer, checking it against the root and version they hold (`jr-catalogue-refresh`); until they do, they refuse the new peer.
6. If the administrator named it a signer, a signer gives it the root key, sealed to its listed key, once its signed report shows it holds everything the signer holds (`jr-root-delivery`).

The pairing code authorizes nothing by itself (`dc-code-is-not-authority`): a leaked code costs one pending request. A join made from a continuity package has no code at all and is pending in the same way (`jr-package`). A join carries nothing secret (`jr-no-secrets-carried`): the new peer makes its own instance key, and no database, session or credential moves.

## Changing profile without changing the Deployment

A move never makes a new Deployment (`jr-move-identity`): it adds the new place by the join above, lets it converge, and retires the old one (`jr-move-order`). The profile at any moment is read from the catalogue; between two profiles it is in transition.

| Move | Join | Proxy address | Retire | What it is |
| --- | --- | --- | --- | --- |
| cloud only to local proxy | local | register | cloud | Join a local peer as a signer, register a Proxy endpoint for it, converge, hand the root to the local peer, retire the cloud peer. |
| cloud only to local only | local | none | cloud | Join a local peer as a signer, converge, hand it the root, retire the cloud peer. |
| local proxy to cloud only | cloud | remove | local | Join a cloud peer as a signer, converge, hand it the root, retire the local peer and remove the Proxy endpoint. |
| local only to local proxy | none | register | none | Register a Proxy endpoint for the local peer; no peer is added or retired. |
| local proxy to many local cloud proxy | cloud, local | keep | none | Join a cloud peer and further local peers; the Proxy endpoint stays. |
| local proxy to local only | none | remove | none | Remove the Proxy endpoint from the catalogue; remote access ends. |
| many local cloud proxy to local only | none | remove | cloud, local | Retire the cloud peer and all but one local peer, and remove the Proxy endpoints. |

The root key follows the move. A signer is retired only after another peer holds the root (`jr-last-signer`), and the last peer is never retired (`jr-move-last-peer`). The root key is replaced by one chain link signed by the old root and a catalogue signed by the new (`jr-root-rotate`): a peer holding the old root follows the chain, a new peer verifies it from the genesis key, a catalogue signed by a replaced root is refused, and the chain holds 16 links. Every removal of a full peer rotates it (`jr-retire-rotate`).

## Retiring a peer

The federation contract states the retirement: the owner's confirmation, the final sequence, the acknowledgement of a remaining peer, and the wipe (`jr-retire-federation`, `dc-wipe-after-convergence`). This contract adds:

1. **The report** (`jr-retire-wipe-report`). A retired peer signs a report of its final sequence just before it wipes, and then wipes everything, the root key included.
2. **Removal from the catalogue** (`jr-retire-remove`). Only once the registry shows the peer retired, and either its report is shown or the owner revokes the key outright (`jr-retire-owner-revoke`), a signer makes a catalogue version without the instance and with its id revoked. After it, what the instance signs is refused and its id is never admitted again. Between retired and removed its key can only read its own retirement (`dc-key-listed-until-wiped`).
3. **The root rotates** (`jr-retire-rotate`), so a root key left on the retired peer signs nothing that a peer holding the new catalogue accepts.
4. **A peer that was unreachable** (`jr-retire-unreachable`, `dc-keep-unseen-data`) is told its retirement when it returns. If it holds events nobody else has it is **not wiped**: it keeps its data, the remaining peers never receive those events through this contract, and the owner decides case by case. The owner may revoke its key; revoking deletes nothing.

## Cold recovery

When no trusted Backend survives, a join is impossible: there is no peer to prove the Deployment or to approve. A cold recovery is a separate act on a new host (`jr-recovery-guard`, `dc-no-recovery-beside-a-peer`), and it is possible only because the owner holds something.

### What the owner must hold

| Item | What | Why | Kept |
| --- | --- | --- | --- |
| the recovery key | the genesis private key, wrapped by a passphrase | It is the only way to rebuild the Deployment's identity when no trusted peer survives. Without it there is no recovery, and nobody else can make one. | offline, apart from every backup, and by no instance |
| its passphrase | the secret that unwraps the recovery key | A copy of the recovery file without its passphrase is useless, and the reverse. | apart from the recovery file |
| a backup | a sealed export of a peer's snapshot, made regularly | It is the only source of users, fleets, settings and history after every peer is lost. It is as old as the last export. | apart from the recovery key, with its own passphrase |
| the Deployment id | the 32 hex digits that hash the genesis public key | A new peer enrols from nothing else, and a recovery key is checked against it. | public; anywhere |

The recovery key is the Deployment's genesis private key (`jr-recovery-key`, `dc-genesis-is-recovery`). It is made when the Deployment is created, exported once to the owner and removed from the instance, so that no peer, backup, package or log ever holds it. It is the one key that can start a chain for the Deployment id again, and so the one to protect most and the one whose theft is worst (see the residual risks).

### What is possible from what is held

| Held | Possible | Not possible |
| --- | --- | --- |
| the recovery key and a backup | the same Deployment id; a new instance, root and catalogue; the users, fleets, settings, messages and every other federated entity the backup holds; the old instances retired at the sequences the backup holds; ingestion credentials revoked for re-issue | anything after the backup; sessions; the old instances' keys; the coverage database, which is not federated state |
| the recovery key only | the same Deployment id; a new instance, root and catalogue; a Deployment that new peers and clients can join and verify | every user, fleet, setting, message and credential: the Deployment starts empty and its first administrator is made as at creation, which this contract does not specify |
| a backup only | nothing under this contract: the owner can read the data, and a new Deployment with a new id can be made by other means | the Deployment id, its catalogue and anything that trusts it: no peer, client or device can be made to accept a new chain |
| neither | nothing | everything: the Deployment cannot be recovered or proved |

### What a recovery does

A recovery on a new host (`jr-recovery-guard` lists the checks, in order, and `jr-recovery-confirmations` the holders it needs) makes:

- one **new instance** with a new key, a **new root** and a one-link chain from the genesis key, and a catalogue of the same Deployment id that lists that instance alone, one version above the backup's, with every old instance revoked (`jr-recovery-fresh`, `dc-recovery-forks-the-chain`);
- from a backup, the **events of its snapshot**, applied by the federation rules, then, as its own events: every old instance **retired** at the sequence the backup holds of it, every ingestion credential the backup shows active **revoked** for re-issue, and itself recorded as active (`jr-recovery-state`, `dc-recovery-revokes-credentials`, `dc-backup-is-a-snapshot`).

**Recovered and not recovered:**

- the Deployment id and the proof that a new peer belongs to it
- federated entities as of the backup: users and their roles, memberships, assignments, settings, revocations, credential and consent records, messages, attempt records, the registry
- the ability to join further peers at once

Not recovered:

- events made after the backup, at any peer
- sessions, which belong to an instance
- any instance key, device key or root key of the old Deployment
- the standing of grants and credentials the old instances issued: all void or revoked
- the coverage database, which is not federated state
- a peer's unseen data, which stays on that peer

**Old peers, sessions and grants are void** (`jr-recovery-void`). Sessions belong to an instance and are not federated, so the new peer knows none. What an old instance signed is refused as revoked, or as unknown if the owner did not name it. An old peer that returns cannot read the new peer, cannot follow its catalogue because it holds a root the new chain does not continue, and is never told it is retired, so it does not wipe and keeps what it holds, events after the backup included. Every peer and client that pinned the old root enrols again from the Deployment id alone (`jr-recovery-reenrol`).

### Before recovering

The guard of a recovery is a test of reachability from the new host, and it cannot show that an old peer is gone (`jr-recovery-guard`). Before recovering, the owner checks:

- Every host of the old Deployment is switched off, destroyed or cut from its network by something the owner controls (a provider console, a power switch), and not only unreachable from the new host.
- No scheduled job, renewal or deployment can start an old peer again, and no administrator is still using one.
- The owner states the highest catalogue version known to have been signed, from any old peer, a client or a note, as the floor.
- The backup is the newest one the owner has, and its digest is the one the owner recorded.
- Two holders are present to confirm, and each can say what the recovery will revoke and what it will not give back.

### The recovered catalogue

Its version is the larger of the backup's plus 1048576 (2^20) and a floor the owner states (`jr-recovery-version`), and it carries a recovery marker signed by the genesis key (`jr-recovery-marker`). A client that holds no root and has seen the marker prefers it over any catalogue without one, whatever the version; endpoint discovery must read the marker, which is listed under the needs.

### Limits

A recovery cannot give back anything made after the last backup, and a Deployment is only as recoverable as the owner's last backup and the recovery key and passphrase the owner can still produce. A catalogue signed by a retired root still verifies from the genesis key for a client that holds no root; the invitation's lowest version and its origin over TLS are the only defence (see the needs from endpoint discovery). The residual risks below are not exhaustive.

## What stays unchanged

- **federation:** Unchanged. The event, the conflict rules, catch-up, signed requests and the retirement and wipe rules are as it states them; this contract adds who may be a peer, how it becomes one, and what happens to the catalogue and the root key around a retirement.
- **endpoint discovery:** Unchanged. The catalogue schema, the identity proof, the root chain and the checks a client makes are as it states them; this contract says when a new version is made and who may sign it, and does not add a field. A recovery marker in the catalogue is listed as needed from it.
- **cross peer sends:** Unchanged. No attempt record is made, moved or read by a join or a recovery.
- **coverage ingestion:** Unchanged. Its credential and consent records are federated entities and are restored with the rest; a recovery revokes the credentials it restores.
- **reader api:** Unchanged. No join route is a Reader route.
- **proxy:** Unchanged. A Proxy tunnel registers with a scoped pairing credential as it states; this contract only lists the Proxy's address in the catalogue.

## Needs from other contracts

- **endpoint-discovery/v1:** The catalogue schema must allow the optional `recovery` marker (`at` and a `record` with `root_key`, `version` and a genesis-signed `signature`), and a client must read it: verify the record under the genesis key, drop a catalogue whose marker does not verify, and prefer a genesis-signed recovery over any version from before it, whatever the number, so that root-less clients do not split between the old chain and the recovered one. After two recoveries, the catalogue with the later recovery marker wins (and among catalogues with equal markers, the highest version), as the reference does. Until it does, the invitation's lowest version and the origin it names over TLS are the only defence.
- **endpoint-discovery/v1 and the Proxy:** A per-source rate limit on the unauthenticated hello (20 in 60 seconds here), as for endpoint discovery's identity route, and a way for the Proxy to forward the source it saw.
- **federation/v1:** Nothing new: a join is a `peer` event in the state active, and a recovery makes retirements and revocations as any peer may. Its retirement text points here for the join and for cold recovery.
- **proxy/v1:** How a scoped pairing credential is issued and delivered to register the tunnel of a listed Proxy address. This contract does not define it.
- **an administrator interface (not yet written):** Where an administrator creates, cancels and approves an invitation, confirms a retirement, names a signer and revokes a retired key; and where holders confirm a recovery.

## Rules

- `jr-code-format`: A pairing code is 12 characters of Crockford's base32 (the digits and the letters but I, L, O and U), written in three groups of four with hyphens: 60 bits. It is entered without regard to case, spaces or hyphens. Anything that after that is not 12 characters of the alphabet is refused bad_code_format and is not counted as a guess. The code carries no Deployment id, no address and no key.
- `jr-code-once`: The code is shown to the administrator once, when the invitation is made. The inviting peer keeps only a digest of it with the invitation id; a list of invitations never shows it. The code is a secret that is never federated: it is in no event, snapshot, backup or log.
- `jr-code-ttl`: An invitation lives at most 900 seconds from the moment it is made; a longer lifetime is refused ttl_too_long. It is valid through the last second before its end and refused code_expired at its end.
- `jr-code-single-use`: An invitation is spent by the first presentation that passes every check of the code, the kind and the new peer's proof, even if the join is then rejected or never approved. A second presentation is refused code_used. A new join needs a new invitation.
- `jr-code-attempts`: A presentation with a wrong code counts as an attempt and answers wrong_code with the attempts left. After 5 attempts the invitation is locked (code_locked) and refuses even the right code. A presentation refused for another reason (a bad proof, a taken id) is not a guess and is not counted. The lock is also a cheap denial: anyone who knows the invitation id can spend the five attempts, and a new invitation is the remedy.
- `jr-code-binding`: An invitation binds the Deployment, the inviting instance, the kind of instance it admits (cloud or local) and the lowest catalogue version the new peer will accept. A presentation naming another Deployment is refused foreign_deployment; one naming another inviting instance wrong_inviting_instance; one for another kind kind_mismatch; one for an invitation id the peer did not make unknown_code. Once presented, the invitation also binds the new peer's instance id and public key.
- `jr-invite-admin`: Only a user who is an instance administrator and is authorized at that peer (the federation rule: the user is held, not deleted, with no unlifted revocation) makes, lists or cancels an invitation; anyone else is refused not_admin. A kind other than cloud or local is bad_kind. A cancelled invitation is refused code_revoked.
- `jr-invite-isolated`: A peer whose authorization age is more than 3600 seconds makes no invitation, takes no presentation and approves nothing: it answers authorization_stale. At exactly 3600 it still does. A peer cannot admit a new instance on an administrator it may not know has been disabled.
- `jr-prove-first`: The new peer sends nothing secret before the other side has proved itself. It first asks for the catalogue with a nonce and verifies the answer; only then does it send the code. Until it has verified, a presentation is not sent (verify_first), and a peer that fails verification is never sent the code.
- `jr-prove-catalogue`: The new peer holds only the Deployment id of the invitation. It accepts the catalogue the other side answers with only by the checks of endpoint discovery: the document names that id; the id is the first 32 hex digits of the SHA-256 of the genesis public key in it; the chain leads from the genesis key to the root key that signed it; the signature verifies; the document is not expired; a version below the invitation's lowest is refused catalogue_stale. A document that fails is refused catalogue_rejected with the reason. A peer of another Deployment answers a request naming the invitation's Deployment foreign_deployment and says nothing else.
- `jr-hello-rate`: A hello is unauthenticated and makes a challenge, so a peer answers one source at most 20 hellos in any 60 seconds and then 429 rate_limited, until the oldest is a minute old. How a source is told apart (an address, a prefix, a token a Proxy forwards) is the deployment's.
- `jr-prove-inviter`: The other side also proves it is the inviting instance: the catalogue lists that instance and its key, and the answer to the new peer's nonce is signed by that key (identity_unproven otherwise, with reason not_listed or bad_answer). Contacting any other instance for this invitation is refused wrong_inviting_instance.
- `jr-prove-possession`: The new peer proves it holds the private key of the public key it asks to be listed under: the presentation is signed by that key over the Deployment, the invitation id, the inviting instance, its instance id, its kind, its key and the other side's challenge. A signature that does not verify is refused bad_possession_proof and the key is not kept.
- `jr-prove-challenge`: A challenge answers one presentation: it is made for one answer to a hello, is used once, and is good for 120 seconds. A presentation with a used, unknown or older challenge is refused stale_challenge, so a copied presentation cannot be replayed. A peer that cannot be reached is unreachable.
- `jr-id-form`: An instance id is lowercase letters, digits and hyphens, 1 to 60 characters, the first not a hyphen (bad_instance_id otherwise), so that the endpoint id ep- and the id fits the catalogue. It is refused instance_id_taken when the catalogue lists it, a pending join names it or the catalogue has ever revoked it: an instance id is never used again. A key that is already listed is refused key_in_use.
- `jr-approve-required`: A presented join is pending. A pending join has no key in the catalogue, no registry entry and no standing: the new peer cannot read federation, receives no catalogue and is told approval_required when it asks. Only an approval changes that.
- `jr-approve-fingerprint`: Approval binds the key, not only the join. The new peer shows, on its own screen, the fingerprint of the instance public key it asks to be listed under: the first 64 bits of the SHA-256 of the key's 32 raw bytes, as 16 upper-case hex digits in four groups of four. The inviting peer shows the administrator the same fingerprint of the key that presented the code. An approval must carry the fingerprint the administrator read from the new peer (case, spaces and hyphens ignored): none is refused fingerprint_required, and one that is not the presenter's is refused fingerprint_mismatch, which cancels the join. Whoever presents a leaked code first spends it, but cannot be approved as the real peer: the real peer is told code_used and the administrator, reading the real peer's fingerprint, refuses the other. The same holds for a join from a package, which has no code at all.
- `jr-approve-admin`: A join is approved or rejected by an authorized instance administrator at a peer that holds the root key (root_not_held otherwise), with the fingerprint of `jr-approve-fingerprint`. The approval is recorded in the registry event of the new peer: who (`by`), when (`at`), the action `approve_join`, the join and whether the peer is a signer. A user who is not an administrator, is unknown or is disabled is refused not_admin; a join that is not pending is refused join_not_pending.
- `jr-approve-window`: A join not decided within 3600 seconds of its presentation is refused approval_expired; one decided at exactly 3600 seconds is not. An expired join is not revived: it needs a new invitation.
- `jr-approve-reject`: A rejection ends the join for good. The key is never listed, the new peer is told join_rejected, and the invitation stays spent.
- `jr-package`: A continuity package is a carrier, not an authority. A Companion that holds one lets a new peer find and verify the Deployment without an invitation code: the package is sealed with a passphrase (package_passphrase when wrong), is refused package_tampered when any field changed and package_expired after 86400 seconds, and holds only the Deployment id, the public genesis and root keys with the chain, a catalogue version and up to two addresses to find the Deployment. It holds no private key, no database and no credential of any Backend. A join made from it has no code and is pending until an administrator approves it, by the same rules; a peer holds at most 5 undecided ones (too_many_pending).
- `jr-catalogue-bump`: Approval admits the new instance by the next catalogue version, signed by the root key the peer holds, with the same Deployment id, genesis key and chain, and an expiry at most 2592000 seconds after it is issued. More than 8 endpoints is refused too_many_endpoints and nothing is made. A Proxy address is listed the same way.
- `jr-catalogue-refresh`: A peer takes in a catalogue another peer holds only if it verifies against the root and the version it holds: a root it does not hold is followed only through links signed by the key before, a version below its own is rollback, and another document of its own version is version_conflict. Until a peer has taken in the version that lists a new peer it refuses that peer (unknown_instance). Two documents of one version made at once are not merged: each peer keeps the one it holds.
- `jr-registry-active`: The approving peer makes the `peer` event of the new instance in the state `active`, carrying the approval record. A federation peer relays it like any event, so every peer learns who approved whom.
- `jr-initial-sync`: The new peer is given nothing but the catalogue, the registry and, by federation, the events. It reads the approving peer's snapshot and then its events, as the federation contract states, and later any peer's. No database file, table, key or session is copied.
- `jr-serve-after-converge`: Until the new peer has read a peer's log to its end once, it serves nothing: a sign-in is refused not_converged, it makes no event, it invites and approves nobody, and it takes no presentation.
- `jr-root-delivery`: The root private key is held only by a peer an administrator names a signer at approval, and none is a signer unless named. A signer gives the root to a listed full peer only after that peer's signed report shows it holds every sequence of every origin the signer holds (not_converged otherwise), within 300 seconds of the report (report_stale), by a report signed with the key the catalogue lists for it (bad_report), sealed to that key. A peer that is not a signer, or whose root is no longer the catalogue's, cannot approve a join, list a Proxy address or sign a catalogue (root_not_held); it can still make an invitation, which waits for a signer.
- `jr-no-secrets-carried`: A join carries the Deployment's public identity, the catalogue, the registry, events by federation and, to a signer, the sealed root key, and nothing else. The new peer makes its own instance key. No instance key, device key, session, credential value or backend password moves between instances, and none is in a federated event or a backup.
- `jr-proxy`: A Proxy is not an instance and does not join. Its public address is listed in the catalogue as an endpoint of kind proxy that names a Local Backend's instance id and key and differs only in origin. An administrator at a signer lists it (only for a local instance the catalogue lists: not_listed and proxy_needs_local otherwise) and removes it by a version bump; no key is revoked, no peer is retired and the root is not rotated. Replacing a Proxy replaces an address; the Deployment, the instance and its key stay. Registering the Proxy tunnel with a scoped pairing credential is the Proxy contract's.
- `jr-move-identity`: A change of profile never makes a new Deployment: it adds instances by join, adds or removes Proxy addresses, and retires instances. The Deployment id, the genesis key, the users, fleets, settings and every other federated entity are the same before and after, and the profile at any moment is read from the catalogue (between two profiles it is in transition).
- `jr-move-order`: A move adds the new place first, lets it converge, hands it the root if it is to sign, and only then retires the old one. The old peer is retired by a remaining peer under the federation rules, wiped when it has learned it, and removed from the catalogue.
- `jr-move-last-peer`: The last peer cannot be retired: a retirement that would leave no remaining active peer is refused no_remaining_peer. A peer already retiring is not a peer that remains.
- `jr-last-signer`: A signer cannot be retired while no other remaining peer holds the root key: the retirement is refused last_signer, so a move hands the root over first.
- `jr-root-rotate`: The root key changes by one link signed by the root before it, to a key made by the peer that rotates it, and a catalogue version signed by the new root. A peer or client that holds the old root follows the chain from it; one that has none verifies it from the genesis key. A catalogue signed by a root the holder has replaced, and not reached by a link from the root it holds, is refused unknown_root. The other signers cannot sign until the new root is delivered to them. The chain holds at most 16 links; a rotation past that is refused chain_full.
- `jr-retire-federation`: Retirement is the federation contract's, unchanged: an administrator's confirmation in the retiring event (confirmation_required without it), the final sequence, completion by a remaining peer that holds every event up to it, and a wipe only by the retired peer once it holds the record that retires it and has made nothing past the final sequence. This contract adds the catalogue side and the report.
- `jr-retire-wipe-report`: A retired peer that wipes first signs a report of its instance id, its final sequence and the time, with its instance key, and then wipes: its log, state, cursors, catalogue, invitations, pending joins, sessions and the root key are gone and it serves nothing. The report is the peer's own statement; it is not evidence that the disk is clean.
- `jr-retire-remove`: A retired instance is taken out of the catalogue and its id put in `revoked_instances` by one catalogue version, signed by a signer, only when its registry state is retired (retire_not_complete otherwise) and either its signed wipe report with the same final sequence is shown (report_missing, bad_report) or the owner revokes it outright. Between retired and removed its key does exactly one thing: read its own retirement. After removal what it signs is refused instance_revoked, and the id is never admitted again.
- `jr-retire-rotate`: Every removal of a full peer is a root rotation: the catalogue that revokes the instance is signed by a new root, linked from the old, so that a copy of the root key on a retired or lost peer signs nothing that a peer that holds the new catalogue accepts. Peers that have not yet taken in the new catalogue accept the old root until they do.
- `jr-retire-unreachable`: A peer retired while it could not be reached is told its retirement when it returns, if its key is still listed. If it holds no events nobody else has, it wipes. If it holds events the remaining peers do not (the owner's decision of 3 December 2026), it does not wipe and keeps its data; the remaining peers never receive those events through this contract, and what the owner does with them is decided case by case.
- `jr-retire-owner-revoke`: The owner may revoke a retired peer's key without its report, for a peer that cannot be reached or may be compromised: an authorized administrator and the action `revoke_retired_key` (not_admin, confirmation_required otherwise). Revoking does not wipe and does not delete anything: a revoked peer that returns is refused instance_revoked and keeps whatever it holds.
- `jr-recovery-key`: The Deployment's recovery key is its genesis private key. Creating a Deployment exports it once, wrapped by a passphrase of the owner's choosing, to the owner, and removes it from the instance: no peer ever holds it. It is the only key that can start a new chain for the same Deployment id, and it is never in a document, an event, a backup or a package. Without it no recovery is possible (recovery_key_required), and a key that does not hash to the Deployment id is refused recovery_key_wrong.
- `jr-recovery-matrix`: What a recovery rebuilds depends on what the owner holds. The recovery key and a backup: the identity, a catalogue, and the state of the backup. The recovery key alone: the identity and a catalogue, and an empty Deployment with no users and no state. A backup alone, or nothing: no recovery and no claim on the Deployment id; what the owner does with a backup alone is a new Deployment and not this contract.
- `jr-recovery-guard`: A recovery on a new host is refused unless every check passes, in this order: the recovery key is given and hashes to the Deployment id; the backup, if any, names the same Deployment (recovery_backup_foreign) and its digest holds (backup_tampered); no instance the backup's catalogue or the owner names answers from the new host (recovery_not_needed, because a surviving trusted peer means join, and two roots must never exist: this is a test of reachability from the new host and cannot show that a peer is gone, so the owner makes the checks of `before_recovery` first); the confirmations suffice; and the new instance id has not been used (instance_id_taken).
- `jr-recovery-confirmations`: A recovery needs 2 distinct holders to confirm it: names that differ, counted once each. Fewer is refused recovery_confirmations_short. Who may be a holder and how a confirmation is given in an interface are not defined here.
- `jr-recovery-fresh`: A recovery makes one new instance with a new key, a new root key and a one-link chain from the genesis key, and a catalogue of the same Deployment id that lists that instance alone, numbered by `jr-recovery-version`, with every instance the backup or the owner names in `revoked_instances`. It does not continue the old chain: a peer or client pinned to the old root refuses it (unknown_root) and enrols again.
- `jr-recovery-version`: The recovered catalogue's version is the larger of the backup's version plus 1048576 (2^20; 1048576 alone without a backup) and a floor the owner states, normally the highest catalogue version the owner knows of. The old chain has very likely signed versions newer than the backup, and a step this large makes it very unlikely that any of them is above the recovered one.
- `jr-recovery-marker`: The recovered catalogue carries a `recovery` marker: the time of the recovery and a recovery record signed by the genesis key over the Deployment id, the new root key, the version and the time. The record must name the root the chain's first link leads to, and the version it names may not be above the catalogue's; a marker that does not verify makes the catalogue refused (catalogue_rejected, bad_recovery_marker). The marker stays in every later version. A client that holds no root and has seen a verified marker prefers the catalogue that carries one (the latest) over any catalogue without one, whatever the version; a client that has seen only the old chain has nothing to prefer. This needs endpoint discovery to read the marker (see the needs).
- `jr-recovery-state`: From a backup the recovery restores the events of its snapshot, by the federation rules. It then, in the new peer's own events: retires each old instance at the sequence the backup holds of it, with the recovering holders' confirmation and itself as the acknowledging peer; revokes every ingestion credential the backup shows active, so that every source is issued a new one; and records itself as active. Consent records and everything else stay. What happened after the backup is not recovered.
- `jr-recovery-void`: After a recovery nothing the old instances issued stands. Sessions belong to an instance and are not federated, so the new peer knows none (unknown_session). Grants and anything signed by an instance the recovery revoked are refused instance_revoked, and by one it was not told of unknown_instance. An old peer that returns cannot read the new peer (instance_revoked), cannot follow its catalogue (unknown_root) and never learns its retirement, so it does not wipe, and keeps what it holds, including events after the backup.
- `jr-recovery-reenrol`: After a recovery a new peer enrols from the Deployment id alone and verifies the chain from the genesis key, as in a join; an administrator restored from the backup invites it. An invitation names the lowest catalogue version it accepts, so an older catalogue is refused catalogue_stale.
- `jr-backup`: A backup is an export of one peer's federation snapshot (the compacted log and its per-origin vector), the catalogue it holds and the time and peer it was taken from, with a digest, sealed at rest with a passphrase and kept apart from the recovery key. It holds no instance key, root key, session or credential value, and no field of a secret's name. It is what the peers held when it was taken and nothing later.

## Decisions

- `dc-genesis-is-recovery` (contract author, following endpoint discovery). The genesis key is the recovery key. The Deployment id already proves it, no key but it can start a chain that clients holding no root will verify, and it needs no new primitive. It is held offline by the owner and by no instance. Rules: `jr-recovery-key`, `jr-recovery-fresh`.
- `dc-code-is-not-authority` (contract author). A code proves that the person who made the invitation shared it; it authorizes nothing. Every join waits for an administrator, so a leaked code costs one pending request, not a peer. Rules: `jr-approve-required`, `jr-code-single-use`, `jr-code-attempts`.
- `dc-approval-binds-the-key` (contract author, after a peer review). The administrator approves a key, not a join id: the new peer shows its key's fingerprint on its own screen and the approval must carry it. A leaked code then buys an attacker nothing, because the one who presents first is told apart from the real peer by a value only the real peer's screen shows. The fingerprint is 64 bits, enough against a person guessing and not against an attacker who can grind a key to match one fingerprint, which the residual risks say. Rules: `jr-approve-fingerprint`, `jr-code-single-use`.
- `dc-verify-before-code` (contract author). The new peer verifies the Deployment before it sends the code, so a wrong address or a look-alike cannot collect codes; the catalogue answer is public in form and proves the Deployment from the id alone, without a trust on first use. Rules: `jr-prove-first`, `jr-prove-catalogue`, `jr-prove-inviter`.
- `dc-key-by-possession` (contract author). The key a new peer asks to be listed under is proved by signing the presentation with it, and is bound to the invitation, the peer it was made at and a one-use challenge, so neither a copied presentation nor another party's key can be listed. Rules: `jr-prove-possession`, `jr-prove-challenge`.
- `dc-signers-only` (contract author, drafted to the most conservative choice (see the open choices)). The root private key is held only by peers an administrator names signers, none by default, and moves only sealed to a converged peer. A compromised peer that is not a signer cannot sign a catalogue. Rules: `jr-root-delivery`, `jr-last-signer`.
- `dc-rotate-on-removal` (contract author). Every removal of a full peer rotates the root. The cost is one chain link, of sixteen; the gain is that a root key left on a retired peer, which may never be reached, stops mattering as soon as the others hold the new catalogue. Rules: `jr-retire-rotate`, `jr-root-rotate`.
- `dc-key-listed-until-wiped` (contract author, following the federation contract). A retired peer's key stays listed until it reports a wipe or the owner revokes it, because the federation contract serves a retired peer only its own retirement and it can read it only if it can still authenticate. Revoking at the moment of retirement would mean no unreachable peer could ever learn to wipe. Rules: `jr-retire-remove`, `jr-retire-unreachable`, `jr-retire-owner-revoke`.
- `dc-wipe-after-convergence` (owner, 2 December 2026: "Wipe after convergence"). A retired peer's local data is wiped once its state has converged on the remaining peers, with an owner confirmation at retirement. The confirmation and the moment of the wipe are the federation contract's; this contract adds the report and the catalogue removal. Rules: `jr-retire-federation`, `jr-retire-wipe-report`.
- `dc-keep-unseen-data` (owner, 3 December 2026: "No, keep its data"). A peer retired while unreachable that returns holding events no remaining peer has is not wiped, and the owner decides what happens to it case by case. This contract does not define a way to take those events in. Rules: `jr-retire-unreachable`.
- `dc-recovery-forks-the-chain` (contract author). A recovery starts a one-link chain from the genesis key instead of continuing the old chain, because the old root is lost or not trusted and only the genesis key can sign for it. The price is that every peer and client that pinned the old root enrols again, which is also what voids old sessions. Rules: `jr-recovery-fresh`, `jr-recovery-void`, `jr-recovery-reenrol`.
- `dc-recovery-revokes-credentials` (contract author, drafted to the most conservative choice (see the open choices)). Every ingestion credential the backup shows active is revoked by the recovery and must be issued again, because the reason for a cold recovery may be a compromise and a credential cannot be told from a stolen one. Rules: `jr-recovery-state`.
- `dc-two-holders` (contract author, drafted to the most conservative choice (see the open choices)). A recovery needs two distinct holders to confirm it, because it can start a rival chain for the Deployment id and nothing else a Backend does is so hard to undo. Rules: `jr-recovery-confirmations`.
- `dc-recovery-version-jump` (contract author, after a peer review). The recovered catalogue is numbered 2^20 above the backup's, or at the owner's floor, and carries a genesis-signed marker. A root-less client compares versions across two chains from one genesis key, and "one above the backup" would equal or lose to versions the old chain already signed; a jump and a marker make the recovery win without trusting that the old chain stopped. Rules: `jr-recovery-version`, `jr-recovery-marker`.
- `dc-no-recovery-beside-a-peer` (contract author). A recovery is refused while any listed peer answers from the new host: a surviving trusted peer means join, and a recovery beside a live peer makes two roots for one Deployment. The test is reachability from the new host only, and the owner's checks before recovering cover what it cannot. Rules: `jr-recovery-guard`.
- `dc-backup-is-a-snapshot` (contract author). A backup is the snapshot the federation contract already defines, sealed, and not a new format of the database, so that recovery is applying events by the rules every peer already follows and not copying a database. Rules: `jr-backup`, `jr-recovery-state`.
- `dc-proxy-is-an-address` (contract author, following endpoint discovery). A Proxy is listed as an address of a Local Backend, as endpoint discovery already says, so replacing one needs no new instance, key or identity. Rules: `jr-proxy`.

## Refusals

`unreachable`, `foreign_deployment`, `bad_kind`, `ttl_too_long`, `not_admin`, `authorization_stale`, `not_converged`, `unknown_code`, `wrong_code`, `bad_code_format`, `code_expired`, `code_used`, `code_locked`, `code_revoked`, `wrong_inviting_instance`, `kind_mismatch`, `stale_challenge`, `catalogue_rejected`, `catalogue_stale`, `identity_unproven`, `verify_first`, `bad_instance_id`, `instance_id_taken`, `key_in_use`, `fingerprint_required`, `fingerprint_mismatch`, `rate_limited`, `bad_recovery_marker`, `proxy_needs_local`, `bad_possession_proof`, `too_many_pending`, `approval_required`, `approval_expired`, `join_rejected`, `join_not_pending`, `root_not_held`, `too_many_endpoints`, `not_listed`, `report_stale`, `package_passphrase`, `package_tampered`, `package_expired`, `no_remaining_peer`, `last_signer`, `retire_not_complete`, `report_missing`, `bad_report`, `chain_full`, `recovery_key_required`, `recovery_key_wrong`, `recovery_backup_foreign`, `backup_tampered`, `recovery_confirmations_short`, `recovery_not_needed`, `instance_revoked`, `unknown_root`, `unknown_session`, `confirmation_required`, `unreplicated_events`, `unknown_instance`.

## Residual risks

- A stolen root key is the Deployment's identity, short of the genesis key: whoever holds it can sign a catalogue that lists their own peer, and can rotate to a root only they hold. Peers that follow the chain accept it. The remedy is a cold recovery, which needs the recovery key and ends every session.
- The recovery key is also the one key that can start a rival chain for the Deployment id. Whoever steals it and its passphrase can build a second Deployment under the same id; peers and clients that already pinned the real root refuse it, new ones cannot tell. Losing it means no recovery. Wrapping and two holders reduce both and remove neither.
- A catalogue signed by a retired root still verifies from the genesis key for a client that holds no root. An invitation names the lowest version it accepts and the origin to ask over TLS, which defeat a stale document and a stranger, not an attacker who controls the named origin and holds an old root. The recovery marker settles this only for a client that has seen the recovery and only once endpoint discovery reads it.
- The recovery guard is reachability from the new host. It cannot tell a peer that is gone from one that is down for an hour, behind a closed network or cut off, so a recovery can fork the chain beside a live peer: a rival chain that goes on until it is revoked, and which a client that has seen only that chain still believes. The owner must check, before recovering, what `before_recovery` lists.
- A leaked code costs, at worst, a pending request that the administrator's fingerprint check refuses, and the real peer must be given a new invitation. The 64-bit fingerprint does not stop an attacker who can grind a key whose fingerprint matches one the administrator is about to read, which needs about 2^64 work per target; a longer fingerprint is a cheap change in a later draft.
- The 5-attempt lock is a cheap denial of a join: anyone who knows an invitation id, or the first part of the code, can spend the attempts, and the remedy is a new invitation. It costs nothing else.
- Between a rotation and the moment a peer takes in the new catalogue, that peer accepts a catalogue signed by the old root, which a retired peer may still hold.
- A signer that is compromised exposes the root key. Having few signers limits this and also limits who can approve a join when one is down.
- Approval is by one administrator. A compromised administrator session can admit a peer; the contract does not require a second approver.
- A peer retired while unreachable stays listed, with a key that reads only its own retirement, until it reports a wipe or the owner revokes it, so a peer that never returns is a standing entry until the owner acts.
- The wipe report is the retired peer's own statement. A peer that lies about wiping is not detected, and a disk wipe is not proved.
- Events held only by a returning retired peer are kept there and never merged by this contract; the owner decides case by case and no way to take them in is defined.
- Everything after the last backup is lost in a cold recovery. How often a backup is taken, and by whom, is not defined, and a backup is as strong as its passphrase.
- The chain holds sixteen links and each removal of a full peer uses one. After fifteen rotations only a cold recovery, which needs the recovery key, starts a chain again.
- Two administrators who each admit a different peer at the same moment make two catalogue documents of one version. Neither is merged; one administrator repeats the admission.
- Whether devices and Companions that trusted the Deployment keep trusting it after a cold recovery is not established.

## Not established

- Anything about a real Backend, a real network or a real clock: the cases run against a fake world in one process, with a clock the cases move.
- The signature scheme and the sealing: the reference uses stand-ins, so no real key, signature or encryption is exercised, and no passphrase is stretched.
- The format of the recovery file, of a backup on disk and of a Companion's continuity package beyond the fields named.
- How the first administrator of a new Deployment is made, in any profile; a recovery from the key alone leaves the Deployment with none.
- How a catalogue is renewed before it expires; the cases check the lifetime, not the schedule.
- How an administrator confirms a retirement, approves a join or confirms a recovery in an interface, and who may be a holder.
- How many peers a real Deployment can hold: a catalogue lists at most eight endpoints.
- That a retired peer's disk is clean after a wipe, and that a restored backup is the state the peers held.
- Behaviour of devices, Readers and Companions during or after a move or a recovery.
- The cases replay the same reference on every peer; they do not run two different implementations against each other.

## Open choices for the owner

These 6 choices are queued for the owner. Each has options, a recommendation and the option the contract is drafted to meanwhile; nothing here is decided until the owner answers. The contract is written to the first option of each, the most conservative.

1. **Who must hold the recovery key, and how many copies exist?** (`ch-recovery-holders`; rules `jr-recovery-key`, `jr-recovery-confirmations`)
   - The owner holds it wrapped by a passphrase kept apart, and one second named holder keeps a sealed copy of the wrapped file
   - The owner holds it alone, wrapped by a passphrase kept apart
   - The owner splits it so that any two of three named holders can rebuild it
   Recommendation, and the option the contract is drafted to: The owner holds it wrapped by a passphrase kept apart, and one second named holder keeps a sealed copy of the wrapped file.
2. **Does a cold recovery need two distinct people to confirm it?** (`ch-recovery-two-people`; rules `jr-recovery-confirmations`, `jr-recovery-guard`)
   - Yes: two distinct holders confirm
   - No: one holder is enough
   Recommendation, and the option the contract is drafted to: Yes: two distinct holders confirm.
3. **Which peers may hold the Deployment's root signing key?** (`ch-signers`; rules `jr-root-delivery`, `jr-last-signer`, `jr-approve-admin`)
   - Only peers an administrator names a signer at approval, and none by default
   - Every full peer
   - One peer at a time, moved by rotation
   Recommendation, and the option the contract is drafted to: Only peers an administrator names a signer at approval, and none by default.
4. **After a cold recovery from a backup, are the ingestion credentials the backup shows active revoked?** (`ch-recovery-credentials`; rules `jr-recovery-state`)
   - Yes: every one is revoked and the sources are issued new ones
   - No: they are kept unless an administrator revokes them
   Recommendation, and the option the contract is drafted to: Yes: every one is revoked and the sources are issued new ones.
5. **When the owner decides to keep the events of a retired peer that returned holding events nobody else has, how do they reach the Deployment?** (`ch-unseen-events`; rules `jr-retire-unreachable`, `jr-retire-owner-revoke`)
   - They do not: the data stays on that peer and the owner exports it by hand outside this contract
   - A fresh instance imports a sealed export of them through a contract still to be written
   Recommendation, and the option the contract is drafted to: They do not: the data stays on that peer and the owner exports it by hand outside this contract.
6. **How long does a pairing code live?** (`ch-code-lifetime`; rules `jr-code-ttl`)
   - 900 seconds
   - 3600 seconds
   - 86400 seconds
   Recommendation, and the option the contract is drafted to: 900 seconds.

## Decided

- **What becomes of a retired peer's local data?** The owner answered on 2026-12-02: "Wipe after convergence". Rule: A retired peer's local data is wiped once its state has converged on the remaining peers, with an owner confirmation at retirement. Rules: `jr-retire-federation`, `jr-retire-wipe-report`.
- **When a peer was retired while it could not be reached and later returns holding events no remaining peer has seen, may anyone wipe it anyway?** The owner answered on 2026-12-03: "No, keep its data". Rule: Such a peer never wipes: it keeps its data, and the owner decides case by case what becomes of it. Rules: `jr-retire-unreachable`, `jr-retire-owner-revoke`.
- **Should a peer that has been isolated from every other peer for more than 3600 seconds also refuse ingestion credentials and consent records, as it refuses grants and exchanged-session sends?** The owner answered on 2026-12-03: "No, keep accepting". Rule: An isolated peer keeps honouring ingestion credentials and consent records. This contract applies the 3600-second bound to inviting, presenting and approving, which are decisions about who is trusted, and to nothing the federation contract left outside the bound. Rules: `jr-invite-isolated`.

## How an implementation replays the cases

`join-recovery-reference.mjs` is the fake world: peers that reuse the federation reference's logs, catalogues, clock and links, a signed catalogue as endpoint discovery's checks read it, invitations, challenges, pending joins, the root key and its sealing, the owner's recovery key and backups, and a new host for a recovery. `validate-join-recovery.mjs` replays every case against it. A future implementation replays the same case files through an adapter for the verbs a case uses: `invite`, `list_invites` and `cancel_invite`; `joiner`, `hello`, `present`, `complete` and `pull` (the new peer); `approve`, `reject`, `refresh`, `deliver_root`, `rotate`, `register_proxy` and `remove_proxy` (the existing peers); `retire`, `finish`, `wipe` and `remove`; `backup`, `forge_backup` and `recover`; `package`, `tamper_package` and `open_package`; and the harness verbs (`advance`, `cut`, `heal`, `down`, `up`, `forge`, `unforge`, `sync`, `emit`, `state`, `holds`, `registry`, `agree`, `catalogue`, `owner`, `session`, `check_session`, `grant`, `accept_grant`, `sign_in`, `plan`). A step that carries `expect` is replayed and compared as a subset; a step that carries none does something and asserts nothing, and a case may not end on one.

Three things are checked after every step: a pairing code is in no peer's log, no peer's catalogue lists a Proxy address for an instance that is not a Local Backend, and a wiped peer holds nothing. Every rule is cited by a case and every refusal is asserted by one. `node scripts/mutation-join-recovery.mjs` breaks the reference and the checks one rule at a time and requires a test to fail for each.
