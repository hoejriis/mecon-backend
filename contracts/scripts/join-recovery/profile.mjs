// Generates profile.json: the contract's data, with the numbers taken from the reference. Run by gen-join-recovery.mjs.
import { emit } from './common.mjs';
import { CONTRACT_VERSION, PARAMS, CODE_ALPHABET, CODE_PATTERN, FULL_KINDS, ACTIONS, REFUSALS, MOVES } from '../../join-recovery-reference.mjs';

const P = PARAMS;
const rules = [
  // the pairing code
  ['jr-code-format', `A pairing code is 12 characters of Crockford's base32 (the digits and the letters but I, L, O and U), written in three groups of four with hyphens: 60 bits. It is entered without regard to case, spaces or hyphens. Anything that after that is not 12 characters of the alphabet is refused bad_code_format and is not counted as a guess. The code carries no Deployment id, no address and no key.`],
  ['jr-code-once', 'The code is shown to the administrator once, when the invitation is made. The inviting peer keeps only a digest of it with the invitation id; a list of invitations never shows it. The code is a secret that is never federated: it is in no event, snapshot, backup or log.'],
  ['jr-code-ttl', `An invitation lives at most ${P.code_ttl_s} seconds from the moment it is made; a longer lifetime is refused ttl_too_long. It is valid through the last second before its end and refused code_expired at its end.`],
  ['jr-code-single-use', 'An invitation is spent by the first presentation that passes every check of the code, the kind and the new peer\'s proof, even if the join is then rejected or never approved. A second presentation is refused code_used. A new join needs a new invitation.'],
  ['jr-code-attempts', `A presentation with a wrong code counts as an attempt and answers wrong_code with the attempts left. After ${P.code_attempts} attempts the invitation is locked (code_locked) and refuses even the right code. A presentation refused for another reason (a bad proof, a taken id) is not a guess and is not counted.`],
  ['jr-code-binding', 'An invitation binds the Deployment, the inviting instance, the kind of instance it admits (cloud or local) and the lowest catalogue version the new peer will accept. A presentation naming another Deployment is refused foreign_deployment; one naming another inviting instance wrong_inviting_instance; one for another kind kind_mismatch; one for an invitation id the peer did not make unknown_code. Once presented, the invitation also binds the new peer\'s instance id and public key.'],
  ['jr-invite-admin', 'Only a user who is an instance administrator and is authorized at that peer (the federation rule: the user is held, not deleted, with no unlifted revocation) makes, lists or cancels an invitation; anyone else is refused not_admin. A kind other than cloud or local is bad_kind. A cancelled invitation is refused code_revoked.'],
  ['jr-invite-isolated', 'A peer whose authorization age is more than 3600 seconds makes no invitation, takes no presentation and approves nothing: it answers authorization_stale. At exactly 3600 it still does. A peer cannot admit a new instance on an administrator it may not know has been disabled.'],
  // what each side proves
  ['jr-prove-first', 'The new peer sends nothing secret before the other side has proved itself. It first asks for the catalogue with a nonce and verifies the answer; only then does it send the code. Until it has verified, a presentation is not sent (verify_first), and a peer that fails verification is never sent the code.'],
  ['jr-prove-catalogue', 'The new peer holds only the Deployment id of the invitation. It accepts the catalogue the other side answers with only by the checks of endpoint discovery: the document names that id; the id is the first 32 hex digits of the SHA-256 of the genesis public key in it; the chain leads from the genesis key to the root key that signed it; the signature verifies; the document is not expired; a version below the invitation\'s lowest is refused catalogue_stale. A document that fails is refused catalogue_rejected with the reason. A peer of another Deployment answers a request naming the invitation\'s Deployment foreign_deployment and says nothing else.'],
  ['jr-prove-inviter', 'The other side also proves it is the inviting instance: the catalogue lists that instance and its key, and the answer to the new peer\'s nonce is signed by that key (identity_unproven otherwise, with reason not_listed or bad_answer). Contacting any other instance for this invitation is refused wrong_inviting_instance.'],
  ['jr-prove-possession', 'The new peer proves it holds the private key of the public key it asks to be listed under: the presentation is signed by that key over the Deployment, the invitation id, the inviting instance, its instance id, its kind, its key and the other side\'s challenge. A signature that does not verify is refused bad_possession_proof and the key is not kept.'],
  ['jr-prove-challenge', `A challenge answers one presentation: it is made for one answer to a hello, is used once, and is good for ${P.challenge_ttl_s} seconds. A presentation with a used, unknown or older challenge is refused stale_challenge, so a copied presentation cannot be replayed. A peer that cannot be reached is unreachable.`],
  ['jr-id-form', 'An instance id is lowercase letters, digits and hyphens, 1 to 60 characters, the first not a hyphen (bad_instance_id otherwise), so that the endpoint id ep- and the id fits the catalogue. It is refused instance_id_taken when the catalogue lists it, a pending join names it or the catalogue has ever revoked it: an instance id is never used again. A key that is already listed is refused key_in_use.'],
  // approval
  ['jr-approve-required', 'A presented join is pending. A pending join has no key in the catalogue, no registry entry and no standing: the new peer cannot read federation, receives no catalogue and is told approval_required when it asks. Only an approval changes that.'],
  ['jr-approve-admin', 'A join is approved or rejected by an authorized instance administrator at a peer that holds the root key (root_not_held otherwise). The approval is recorded in the registry event of the new peer: who (`by`), when (`at`), the action `approve_join`, the join and whether the peer is a signer. A user who is not an administrator, is unknown or is disabled is refused not_admin; a join that is not pending is refused join_not_pending.'],
  ['jr-approve-window', `A join not decided within ${P.approval_window_s} seconds of its presentation is refused approval_expired; one decided at exactly ${P.approval_window_s} seconds is not. An expired join is not revived: it needs a new invitation.`],
  ['jr-approve-reject', 'A rejection ends the join for good. The key is never listed, the new peer is told join_rejected, and the invitation stays spent.'],
  ['jr-package', `A continuity package is a carrier, not an authority. A Companion that holds one lets a new peer find and verify the Deployment without an invitation code: the package is sealed with a passphrase (package_passphrase when wrong), is refused package_tampered when any field changed and package_expired after ${P.package_ttl_s} seconds, and holds only the Deployment id, the public genesis and root keys with the chain, a catalogue version and up to two addresses to find the Deployment. It holds no private key, no database and no credential of any Backend. A join made from it has no code and is pending until an administrator approves it, by the same rules; a peer holds at most ${P.max_pending} undecided ones (too_many_pending).`],
  // catalogue, registry, first catch-up
  ['jr-catalogue-bump', `Approval admits the new instance by the next catalogue version, signed by the root key the peer holds, with the same Deployment id, genesis key and chain, and an expiry at most ${P.catalogue_validity_s} seconds after it is issued. More than ${P.max_endpoints} endpoints is refused too_many_endpoints and nothing is made. A Proxy address is listed the same way.`],
  ['jr-catalogue-refresh', 'A peer takes in a catalogue another peer holds only if it verifies against the root and the version it holds: a root it does not hold is followed only through links signed by the key before, a version below its own is rollback, and another document of its own version is version_conflict. Until a peer has taken in the version that lists a new peer it refuses that peer (unknown_instance). Two documents of one version made at once are not merged: each peer keeps the one it holds.'],
  ['jr-registry-active', 'The approving peer makes the `peer` event of the new instance in the state `active`, carrying the approval record. A federation peer relays it like any event, so every peer learns who approved whom.'],
  ['jr-initial-sync', 'The new peer is given nothing but the catalogue, the registry and, by federation, the events. It reads the approving peer\'s snapshot and then its events, as the federation contract states, and later any peer\'s. No database file, table, key or session is copied.'],
  ['jr-serve-after-converge', 'Until the new peer has read a peer\'s log to its end once, it serves nothing: a sign-in is refused not_converged, it makes no event, it invites and approves nobody, and it takes no presentation.'],
  ['jr-root-delivery', 'The root private key is held only by a peer an administrator names a signer at approval, and none is a signer unless named. A signer gives the root to a listed full peer only after that peer\'s signed report shows it holds every sequence of every origin the signer holds (not_converged otherwise), within 300 seconds of the report (report_stale), by a report signed with the key the catalogue lists for it (bad_report), sealed to that key. A peer that is not a signer, or whose root is no longer the catalogue\'s, cannot approve a join, list a Proxy address or sign a catalogue (root_not_held); it can still make an invitation, which waits for a signer.'],
  ['jr-no-secrets-carried', 'A join carries the Deployment\'s public identity, the catalogue, the registry, events by federation and, to a signer, the sealed root key, and nothing else. The new peer makes its own instance key. No instance key, device key, session, credential value or backend password moves between instances, and none is in a federated event or a backup.'],
  ['jr-proxy', 'A Proxy is not an instance and does not join. Its public address is listed in the catalogue as an endpoint of kind proxy that names a Local Backend\'s instance id and key and differs only in origin. An administrator at a signer lists it (only for a local instance the catalogue lists: not_listed and proxy_needs_local otherwise) and removes it by a version bump; no key is revoked, no peer is retired and the root is not rotated. Replacing a Proxy replaces an address; the Deployment, the instance and its key stay. Registering the Proxy tunnel with a scoped pairing credential is the Proxy contract\'s.'],
  // continuity
  ['jr-move-identity', 'A change of profile never makes a new Deployment: it adds instances by join, adds or removes Proxy addresses, and retires instances. The Deployment id, the genesis key, the users, fleets, settings and every other federated entity are the same before and after, and the profile at any moment is read from the catalogue (between two profiles it is in transition).'],
  ['jr-move-order', 'A move adds the new place first, lets it converge, hands it the root if it is to sign, and only then retires the old one. The old peer is retired by a remaining peer under the federation rules, wiped when it has learned it, and removed from the catalogue.'],
  ['jr-move-last-peer', 'The last peer cannot be retired: a retirement that would leave no remaining active peer is refused no_remaining_peer. A peer already retiring is not a peer that remains.'],
  ['jr-last-signer', 'A signer cannot be retired while no other remaining peer holds the root key: the retirement is refused last_signer, so a move hands the root over first.'],
  ['jr-root-rotate', `The root key changes by one link signed by the root before it, to a key made by the peer that rotates it, and a catalogue version signed by the new root. A peer or client that holds the old root follows the chain from it; one that has none verifies it from the genesis key. A catalogue signed by a root the holder has replaced, and not reached by a link from the root it holds, is refused unknown_root. The other signers cannot sign until the new root is delivered to them. The chain holds at most ${P.max_chain} links; a rotation past that is refused chain_full.`],
  // retirement
  ['jr-retire-federation', 'Retirement is the federation contract\'s, unchanged: an administrator\'s confirmation in the retiring event (confirmation_required without it), the final sequence, completion by a remaining peer that holds every event up to it, and a wipe only by the retired peer once it holds the record that retires it and has made nothing past the final sequence. This contract adds the catalogue side and the report.'],
  ['jr-retire-wipe-report', 'A retired peer that wipes first signs a report of its instance id, its final sequence and the time, with its instance key, and then wipes: its log, state, cursors, catalogue, invitations, pending joins, sessions and the root key are gone and it serves nothing. The report is the peer\'s own statement; it is not evidence that the disk is clean.'],
  ['jr-retire-remove', 'A retired instance is taken out of the catalogue and its id put in `revoked_instances` by one catalogue version, signed by a signer, only when its registry state is retired (retire_not_complete otherwise) and either its signed wipe report with the same final sequence is shown (report_missing, bad_report) or the owner revokes it outright. Between retired and removed its key does exactly one thing: read its own retirement. After removal what it signs is refused instance_revoked, and the id is never admitted again.'],
  ['jr-retire-rotate', 'Every removal of a full peer is a root rotation: the catalogue that revokes the instance is signed by a new root, linked from the old, so that a copy of the root key on a retired or lost peer signs nothing that a peer that holds the new catalogue accepts. Peers that have not yet taken in the new catalogue accept the old root until they do.'],
  ['jr-retire-unreachable', 'A peer retired while it could not be reached is told its retirement when it returns, if its key is still listed. If it holds no events nobody else has, it wipes. If it holds events the remaining peers do not (the owner\'s decision of 3 December 2026), it does not wipe and keeps its data; the remaining peers never receive those events through this contract, and what the owner does with them is decided case by case.'],
  ['jr-retire-owner-revoke', 'The owner may revoke a retired peer\'s key without its report, for a peer that cannot be reached or may be compromised: an authorized administrator and the action `revoke_retired_key` (not_admin, confirmation_required otherwise). Revoking does not wipe and does not delete anything: a revoked peer that returns is refused instance_revoked and keeps whatever it holds.'],
  // cold recovery
  ['jr-recovery-key', 'The Deployment\'s recovery key is its genesis private key. Creating a Deployment exports it once, wrapped by a passphrase of the owner\'s choosing, to the owner, and removes it from the instance: no peer ever holds it. It is the only key that can start a new chain for the same Deployment id, and it is never in a document, an event, a backup or a package. Without it no recovery is possible (recovery_key_required), and a key that does not hash to the Deployment id is refused recovery_key_wrong.'],
  ['jr-recovery-matrix', 'What a recovery rebuilds depends on what the owner holds. The recovery key and a backup: the identity, a catalogue, and the state of the backup. The recovery key alone: the identity and a catalogue, and an empty Deployment with no users and no state. A backup alone, or nothing: no recovery and no claim on the Deployment id; what the owner does with a backup alone is a new Deployment and not this contract.'],
  ['jr-recovery-guard', 'A recovery on a new host is refused unless every check passes, in this order: the recovery key is given and hashes to the Deployment id; the backup, if any, names the same Deployment (recovery_backup_foreign) and its digest holds (backup_tampered); no instance the backup\'s catalogue or the owner names answers (recovery_not_needed, because a surviving trusted peer means join, and two roots must never exist); the confirmations suffice; and the new instance id has not been used (instance_id_taken).'],
  ['jr-recovery-confirmations', `A recovery needs ${P.recovery_confirmations} distinct holders to confirm it: names that differ, counted once each. Fewer is refused recovery_confirmations_short. Who may be a holder and how a confirmation is given in an interface are not defined here.`],
  ['jr-recovery-fresh', 'A recovery makes one new instance with a new key, a new root key and a one-link chain from the genesis key, and a catalogue of the same Deployment id that lists that instance alone, one version above the backup\'s (version 1 without a backup), with every instance the backup or the owner names in `revoked_instances`. It does not continue the old chain: a peer or client pinned to the old root refuses it (unknown_root) and enrols again.'],
  ['jr-recovery-state', 'From a backup the recovery restores the events of its snapshot, by the federation rules. It then, in the new peer\'s own events: retires each old instance at the sequence the backup holds of it, with the recovering holders\' confirmation and itself as the acknowledging peer; revokes every ingestion credential the backup shows active, so that every source is issued a new one; and records itself as active. Consent records and everything else stay. What happened after the backup is not recovered.'],
  ['jr-recovery-void', 'After a recovery nothing the old instances issued stands. Sessions belong to an instance and are not federated, so the new peer knows none (unknown_session). Grants and anything signed by an instance the recovery revoked are refused instance_revoked, and by one it was not told of unknown_instance. An old peer that returns cannot read the new peer (instance_revoked), cannot follow its catalogue (unknown_root) and never learns its retirement, so it does not wipe, and keeps what it holds, including events after the backup.'],
  ['jr-recovery-reenrol', 'After a recovery a new peer enrols from the Deployment id alone and verifies the chain from the genesis key, as in a join; an administrator restored from the backup invites it. An invitation names the lowest catalogue version it accepts, so an older catalogue is refused catalogue_stale.'],
  ['jr-backup', 'A backup is an export of one peer\'s federation snapshot (the compacted log and its per-origin vector), the catalogue it holds and the time and peer it was taken from, with a digest, sealed at rest with a passphrase and kept apart from the recovery key. It holds no instance key, root key, session or credential value, and no field of a secret\'s name. It is what the peers held when it was taken and nothing later.'],
].map(([id, text]) => ({ id, text }));

const decisions = [
  ['dc-genesis-is-recovery', 'contract author, following endpoint discovery', 'The genesis key is the recovery key. The Deployment id already proves it, no key but it can start a chain that clients holding no root will verify, and it needs no new primitive. It is held offline by the owner and by no instance.', ['jr-recovery-key', 'jr-recovery-fresh']],
  ['dc-code-is-not-authority', 'contract author', 'A code proves that the person who made the invitation shared it; it authorizes nothing. Every join waits for an administrator, so a leaked code costs one pending request, not a peer.', ['jr-approve-required', 'jr-code-single-use', 'jr-code-attempts']],
  ['dc-verify-before-code', 'contract author', 'The new peer verifies the Deployment before it sends the code, so a wrong address or a look-alike cannot collect codes; the catalogue answer is public in form and proves the Deployment from the id alone, without a trust on first use.', ['jr-prove-first', 'jr-prove-catalogue', 'jr-prove-inviter']],
  ['dc-key-by-possession', 'contract author', 'The key a new peer asks to be listed under is proved by signing the presentation with it, and is bound to the invitation, the peer it was made at and a one-use challenge, so neither a copied presentation nor another party\'s key can be listed.', ['jr-prove-possession', 'jr-prove-challenge']],
  ['dc-signers-only', 'contract author, drafted to the most conservative choice (see the open choices)', 'The root private key is held only by peers an administrator names signers, none by default, and moves only sealed to a converged peer. A compromised peer that is not a signer cannot sign a catalogue.', ['jr-root-delivery', 'jr-last-signer']],
  ['dc-rotate-on-removal', 'contract author', 'Every removal of a full peer rotates the root. The cost is one chain link, of sixteen; the gain is that a root key left on a retired peer, which may never be reached, stops mattering as soon as the others hold the new catalogue.', ['jr-retire-rotate', 'jr-root-rotate']],
  ['dc-key-listed-until-wiped', 'contract author, following the federation contract', 'A retired peer\'s key stays listed until it reports a wipe or the owner revokes it, because the federation contract serves a retired peer only its own retirement and it can read it only if it can still authenticate. Revoking at the moment of retirement would mean no unreachable peer could ever learn to wipe.', ['jr-retire-remove', 'jr-retire-unreachable', 'jr-retire-owner-revoke']],
  ['dc-wipe-after-convergence', 'owner, 2 December 2026: "Wipe after convergence"', 'A retired peer\'s local data is wiped once its state has converged on the remaining peers, with an owner confirmation at retirement. The confirmation and the moment of the wipe are the federation contract\'s; this contract adds the report and the catalogue removal.', ['jr-retire-federation', 'jr-retire-wipe-report']],
  ['dc-keep-unseen-data', 'owner, 3 December 2026: "No, keep its data"', 'A peer retired while unreachable that returns holding events no remaining peer has is not wiped, and the owner decides what happens to it case by case. This contract does not define a way to take those events in.', ['jr-retire-unreachable']],
  ['dc-recovery-forks-the-chain', 'contract author', 'A recovery starts a one-link chain from the genesis key instead of continuing the old chain, because the old root is lost or not trusted and only the genesis key can sign for it. The price is that every peer and client that pinned the old root enrols again, which is also what voids old sessions.', ['jr-recovery-fresh', 'jr-recovery-void', 'jr-recovery-reenrol']],
  ['dc-recovery-revokes-credentials', 'contract author, drafted to the most conservative choice (see the open choices)', 'Every ingestion credential the backup shows active is revoked by the recovery and must be issued again, because the reason for a cold recovery may be a compromise and a credential cannot be told from a stolen one.', ['jr-recovery-state']],
  ['dc-two-holders', 'contract author, drafted to the most conservative choice (see the open choices)', 'A recovery needs two distinct holders to confirm it, because it can start a rival chain for the Deployment id and nothing else a Backend does is so hard to undo.', ['jr-recovery-confirmations']],
  ['dc-no-recovery-beside-a-peer', 'contract author', 'A recovery is refused while any listed peer answers: a surviving trusted peer means join, and a recovery beside a live peer makes two roots for one Deployment.', ['jr-recovery-guard']],
  ['dc-backup-is-a-snapshot', 'contract author', 'A backup is the snapshot the federation contract already defines, sealed, and not a new format of the database, so that recovery is applying events by the rules every peer already follows and not copying a database.', ['jr-backup', 'jr-recovery-state']],
  ['dc-proxy-is-an-address', 'contract author, following endpoint discovery', 'A Proxy is listed as an address of a Local Backend, as endpoint discovery already says, so replacing one needs no new instance, key or identity.', ['jr-proxy']],
].map(([id, by, decision, r]) => ({ id, by, decision, rules: r }));

const routes = [
  { id: 'hello', method: 'POST', path: '/api/join/v1/hello', auth: 'none; the body names the Deployment and carries a nonce', note: 'Answers the catalogue in its full form for an invitation, the inviting instance\'s signature over the nonce and a challenge. A body naming another Deployment is 403 foreign_deployment and nothing else.' },
  { id: 'present', method: 'POST', path: '/api/join/v1/requests', auth: 'the signature of the key the body asks to be listed under', note: 'The presentation of `schemas/join.schema.json`. 202 and a pending join, or a refusal.' },
  { id: 'status', method: 'GET', path: '/api/join/v1/requests/{instance_id}', auth: 'none; answers only the catalogue that already lists the asker, or the state of its join', note: '202 approval_required, 403 join_rejected, 410 approval_expired, or 200 with the catalogue that lists the asker.' },
  { id: 'report', method: 'GET', path: '/api/join/v1/report', auth: 'a signed request of a peer, as in federation', note: 'The peer\'s signed vector report.' },
  { id: 'root', method: 'POST', path: '/api/join/v1/root', auth: 'a signed request of a signer, as in federation', note: 'The sealed root key, to a peer whose report passed. Never through a Proxy.' },
];
const proofs = [
  { side: 'the new peer', proves: 'that it holds the private key of the public key it asks to be listed under', how: 'a signature over the presentation, bound to the invitation and a one-use challenge (`jr-prove-possession`, `jr-prove-challenge`)' },
  { side: 'the new peer', proves: 'that it was given the invitation', how: 'the code, which is checked against a digest, is counted, and is single use (`jr-code-attempts`, `jr-code-single-use`). It proves nothing about who holds the key: only the approval does.' },
  { side: 'the existing peer', proves: 'that it belongs to the Deployment the invitation names', how: 'a catalogue whose id is the hash of its genesis key and whose chain and signature verify (`jr-prove-catalogue`)' },
  { side: 'the existing peer', proves: 'that it is the instance that made the invitation', how: 'the signature of the key the catalogue lists for that instance over the new peer\'s nonce (`jr-prove-inviter`)' },
  { side: 'an administrator', proves: 'that the Deployment wants this peer', how: 'the approval, recorded in the registry with who and when (`jr-approve-admin`)' },
];
const ownerHolds = [
  { item: 'the recovery key', what: 'the genesis private key, wrapped by a passphrase', why: 'It is the only way to rebuild the Deployment\'s identity when no trusted peer survives. Without it there is no recovery, and nobody else can make one.', kept: 'offline, apart from every backup, and by no instance' },
  { item: 'its passphrase', what: 'the secret that unwraps the recovery key', why: 'A copy of the recovery file without its passphrase is useless, and the reverse.', kept: 'apart from the recovery file' },
  { item: 'a backup', what: 'a sealed export of a peer\'s snapshot, made regularly', why: 'It is the only source of users, fleets, settings and history after every peer is lost. It is as old as the last export.', kept: 'apart from the recovery key, with its own passphrase' },
  { item: 'the Deployment id', what: 'the 32 hex digits that hash the genesis public key', why: 'A new peer enrols from nothing else, and a recovery key is checked against it.', kept: 'public; anywhere' },
];
const recoveryMatrix = [
  { held: 'the recovery key and a backup', possible: 'the same Deployment id; a new instance, root and catalogue; the users, fleets, settings, messages and every other federated entity the backup holds; the old instances retired at the sequences the backup holds; ingestion credentials revoked for re-issue', not_possible: 'anything after the backup; sessions; the old instances\' keys; the coverage database, which is not federated state' },
  { held: 'the recovery key only', possible: 'the same Deployment id; a new instance, root and catalogue; a Deployment that new peers and clients can join and verify', not_possible: 'every user, fleet, setting, message and credential: the Deployment starts empty and its first administrator is made as at creation, which this contract does not specify' },
  { held: 'a backup only', possible: 'nothing under this contract: the owner can read the data, and a new Deployment with a new id can be made by other means', not_possible: 'the Deployment id, its catalogue and anything that trusts it: no peer, client or device can be made to accept a new chain' },
  { held: 'neither', possible: 'nothing', not_possible: 'everything: the Deployment cannot be recovered or proved' },
];
const recoverable = {
  can: ['the Deployment id and the proof that a new peer belongs to it', 'federated entities as of the backup: users and their roles, memberships, assignments, settings, revocations, credential and consent records, messages, attempt records, the registry', 'the ability to join further peers at once'],
  cannot: ['events made after the backup, at any peer', 'sessions, which belong to an instance', 'any instance key, device key or root key of the old Deployment', 'the standing of grants and credentials the old instances issued: all void or revoked', 'the coverage database, which is not federated state', 'a peer\'s unseen data, which stays on that peer'],
};

const profile = {
  contract: 'mecon-join-recovery',
  version: CONTRACT_VERSION,
  status: 'Draft, interface only; target, not built. The cases are synthetic and run against a fake world of peers, a fake clock and federation links that are up or cut. The signature and the sealing are stand-ins with the interface of Ed25519 and of public-key encryption.',
  builds_on: { federation: 'federation/v1', endpoint_discovery: 'endpoint-discovery/v1', cross_peer_sends: 'cross-peer-sends/v1', coverage_ingestion: 'coverage-ingestion/v1' },
  parameters: P,
  code: { alphabet: CODE_ALPHABET, pattern: CODE_PATTERN.source, length: 12, grouping: '4-4-4', bits: 60, normalisation: 'upper case; spaces and hyphens ignored' },
  instance_kinds: FULL_KINDS,
  actions: ACTIONS,
  routes,
  proofs,
  moves: Object.entries(MOVES).map(([k, m]) => ({ from_to: k.replace('>', ' to '), join: m.join, proxy: m.proxy, retire: m.retire, note: m.note })),
  owner_holds: ownerHolds,
  recovery_matrix: recoveryMatrix,
  recoverable,
  refusals: REFUSALS,
  rules,
  decisions,
  unchanged: {
    federation: 'Unchanged. The event, the conflict rules, catch-up, signed requests and the retirement and wipe rules are as it states them; this contract adds who may be a peer, how it becomes one, and what happens to the catalogue and the root key around a retirement.',
    endpoint_discovery: 'Unchanged. The catalogue schema, the identity proof, the root chain and the checks a client makes are as it states them; this contract says when a new version is made and who may sign it, and does not add a field. A recovery marker in the catalogue is listed as needed from it.',
    cross_peer_sends: 'Unchanged. No attempt record is made, moved or read by a join or a recovery.',
    coverage_ingestion: 'Unchanged. Its credential and consent records are federated entities and are restored with the rest; a recovery revokes the credentials it restores.',
    reader_api: 'Unchanged. No join route is a Reader route.',
    proxy: 'Unchanged. A Proxy tunnel registers with a scoped pairing credential as it states; this contract only lists the Proxy\'s address in the catalogue.',
  },
  needs_from_other_contracts: [
    { contract: 'endpoint-discovery/v1', need: 'A way for a client that holds no root to refuse a catalogue signed by a root that a recovery retired: a recovery marker in the signed document, or a pinned lowest root. Today the invitation\'s lowest version and the origin it names over TLS are the only defence.' },
    { contract: 'federation/v1', need: 'Nothing new: a join is a `peer` event in the state active, and a recovery makes retirements and revocations as any peer may. Its retirement text points here for the join and for cold recovery.' },
    { contract: 'proxy/v1', need: 'How a scoped pairing credential is issued and delivered to register the tunnel of a listed Proxy address. This contract does not define it.' },
    { contract: 'an administrator interface (not yet written)', need: 'Where an administrator creates, cancels and approves an invitation, confirms a retirement, names a signer and revokes a retired key; and where holders confirm a recovery.' },
  ],
  residual_risks: [
    'A stolen root key is the Deployment\'s identity, short of the genesis key: whoever holds it can sign a catalogue that lists their own peer, and can rotate to a root only they hold. Peers that follow the chain accept it. The remedy is a cold recovery, which needs the recovery key and ends every session.',
    'The recovery key is also the one key that can start a rival chain for the Deployment id. Whoever steals it and its passphrase can build a second Deployment under the same id; peers and clients that already pinned the real root refuse it, new ones cannot tell. Losing it means no recovery. Wrapping and two holders reduce both and remove neither.',
    'A catalogue signed by a retired root still verifies from the genesis key for a client that holds no root. An invitation names the lowest version it accepts and the origin to ask over TLS, which defeat a stale document and a stranger, not an attacker who controls the named origin and holds an old root.',
    'Between a rotation and the moment a peer takes in the new catalogue, that peer accepts a catalogue signed by the old root, which a retired peer may still hold.',
    'A signer that is compromised exposes the root key. Having few signers limits this and also limits who can approve a join when one is down.',
    'Approval is by one administrator. A compromised administrator session can admit a peer; the contract does not require a second approver.',
    'A peer retired while unreachable stays listed, with a key that reads only its own retirement, until it reports a wipe or the owner revokes it, so a peer that never returns is a standing entry until the owner acts.',
    'The wipe report is the retired peer\'s own statement. A peer that lies about wiping is not detected, and a disk wipe is not proved.',
    'Events held only by a returning retired peer are kept there and never merged by this contract; the owner decides case by case and no way to take them in is defined.',
    'Everything after the last backup is lost in a cold recovery. How often a backup is taken, and by whom, is not defined, and a backup is as strong as its passphrase.',
    'The chain holds sixteen links and each removal of a full peer uses one. After fifteen rotations only a cold recovery, which needs the recovery key, starts a chain again.',
    'Two administrators who each admit a different peer at the same moment make two catalogue documents of one version. Neither is merged; one administrator repeats the admission.',
    'Whether devices and Companions that trusted the Deployment keep trusting it after a cold recovery is not established.',
  ],
  not_established: [
    'Anything about a real Backend, a real network or a real clock: the cases run against a fake world in one process, with a clock the cases move.',
    'The signature scheme and the sealing: the reference uses stand-ins, so no real key, signature or encryption is exercised, and no passphrase is stretched.',
    'The format of the recovery file, of a backup on disk and of a Companion\'s continuity package beyond the fields named.',
    'How the first administrator of a new Deployment is made, in any profile; a recovery from the key alone leaves the Deployment with none.',
    'How a catalogue is renewed before it expires; the cases check the lifetime, not the schedule.',
    'How an administrator confirms a retirement, approves a join or confirms a recovery in an interface, and who may be a holder.',
    'How many peers a real Deployment can hold: a catalogue lists at most eight endpoints.',
    'That a retired peer\'s disk is clean after a wipe, and that a restored backup is the state the peers held.',
    'Behaviour of devices, Readers and Companions during or after a move or a recovery.',
    'The cases replay the same reference on every peer; they do not run two different implementations against each other.',
  ],
  open_choices: [
    {
      id: 'ch-recovery-holders',
      question: 'Who must hold the recovery key, and how many copies exist?',
      options: [
        'The owner holds it wrapped by a passphrase kept apart, and one second named holder keeps a sealed copy of the wrapped file',
        'The owner holds it alone, wrapped by a passphrase kept apart',
        'The owner splits it so that any two of three named holders can rebuild it',
      ],
      recommendation: 'The owner holds it wrapped by a passphrase kept apart, and one second named holder keeps a sealed copy of the wrapped file',
      drafted_as: 'The owner holds it wrapped by a passphrase kept apart, and one second named holder keeps a sealed copy of the wrapped file',
      rules: ['jr-recovery-key', 'jr-recovery-confirmations'],
    },
    {
      id: 'ch-recovery-two-people',
      question: 'Does a cold recovery need two distinct people to confirm it?',
      options: [
        'Yes: two distinct holders confirm',
        'No: one holder is enough',
      ],
      recommendation: 'Yes: two distinct holders confirm',
      drafted_as: 'Yes: two distinct holders confirm',
      rules: ['jr-recovery-confirmations', 'jr-recovery-guard'],
    },
    {
      id: 'ch-signers',
      question: 'Which peers may hold the Deployment\'s root signing key?',
      options: [
        'Only peers an administrator names a signer at approval, and none by default',
        'Every full peer',
        'One peer at a time, moved by rotation',
      ],
      recommendation: 'Only peers an administrator names a signer at approval, and none by default',
      drafted_as: 'Only peers an administrator names a signer at approval, and none by default',
      rules: ['jr-root-delivery', 'jr-last-signer', 'jr-approve-admin'],
    },
    {
      id: 'ch-recovery-credentials',
      question: 'After a cold recovery from a backup, are the ingestion credentials the backup shows active revoked?',
      options: [
        'Yes: every one is revoked and the sources are issued new ones',
        'No: they are kept unless an administrator revokes them',
      ],
      recommendation: 'Yes: every one is revoked and the sources are issued new ones',
      drafted_as: 'Yes: every one is revoked and the sources are issued new ones',
      rules: ['jr-recovery-state'],
    },
    {
      id: 'ch-unseen-events',
      question: 'When the owner decides to keep the events of a retired peer that returned holding events nobody else has, how do they reach the Deployment?',
      options: [
        'They do not: the data stays on that peer and the owner exports it by hand outside this contract',
        'A fresh instance imports a sealed export of them through a contract still to be written',
      ],
      recommendation: 'They do not: the data stays on that peer and the owner exports it by hand outside this contract',
      drafted_as: 'They do not: the data stays on that peer and the owner exports it by hand outside this contract',
      rules: ['jr-retire-unreachable', 'jr-retire-owner-revoke'],
    },
    {
      id: 'ch-code-lifetime',
      question: 'How long does a pairing code live?',
      options: [
        '900 seconds',
        '3600 seconds',
        '86400 seconds',
      ],
      recommendation: '900 seconds',
      drafted_as: '900 seconds',
      rules: ['jr-code-ttl'],
    },
  ],
  decided: [
    {
      id: 'ch-wipe-after-convergence',
      date: '2026-12-02',
      question: 'What becomes of a retired peer\'s local data?',
      answer: 'Wipe after convergence',
      rule: 'A retired peer\'s local data is wiped once its state has converged on the remaining peers, with an owner confirmation at retirement.',
      rules: ['jr-retire-federation', 'jr-retire-wipe-report'],
    },
    {
      id: 'ch-unreplicated-wipe',
      date: '2026-12-03',
      question: 'When a peer was retired while it could not be reached and later returns holding events no remaining peer has seen, may anyone wipe it anyway?',
      answer: 'No, keep its data',
      rule: 'Such a peer never wipes: it keeps its data, and the owner decides case by case what becomes of it.',
      rules: ['jr-retire-unreachable', 'jr-retire-owner-revoke'],
    },
    {
      id: 'ch-isolation-scope',
      date: '2026-12-03',
      question: 'Should a peer that has been isolated from every other peer for more than 3600 seconds also refuse ingestion credentials and consent records, as it refuses grants and exchanged-session sends?',
      answer: 'No, keep accepting',
      rule: 'An isolated peer keeps honouring ingestion credentials and consent records. This contract applies the 3600-second bound to inviting, presenting and approving, which are decisions about who is trusted, and to nothing the federation contract left outside the bound.',
      rules: ['jr-invite-isolated'],
    },
  ],
};
emit('profile.json', JSON.stringify(profile, null, 1) + '\n');
