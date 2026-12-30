// Generates README.md from profile.json and the case files. Run by gen-join-recovery.mjs.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DIR, emit, readJson } from './common.mjs';

const P = readJson('profile.json');
const counts = Object.fromEntries(readdirSync(join(DIR, 'cases')).filter((f) => f.endsWith('.json') && !f.includes('schema')).map((f) => [f, readJson(`cases/${f}`).cases.length]));
const total = Object.values(counts).reduce((a, b) => a + b, 0);
const ex = readJson('fixtures/examples.json');
const nGolden = Object.keys(ex.golden).length;
const nInvalid = Object.keys(ex.invalid).length;
const rules = P.rules.map((r) => `- \`${r.id}\`: ${r.text}`).join('\n');
const decisions = P.decisions.map((d) => `- \`${d.id}\` (${d.by}). ${d.decision} Rules: ${d.rules.map((r) => `\`${r}\``).join(', ')}.`).join('\n');
const risks = P.residual_risks.map((r) => `- ${r}`).join('\n');
const needs = P.needs_from_other_contracts.map((n) => `- **${n.contract}:** ${n.need}`).join('\n');
const notEst = P.not_established.map((n) => `- ${n}`).join('\n');
const unchanged = Object.entries(P.unchanged).map(([k, v]) => `- **${k.replaceAll('_', ' ')}:** ${v}`).join('\n');
const refusals = P.refusals.map((r) => `\`${r}\``).join(', ');
const decided = P.decided.map((d) => `- **${d.question}** ${d.by === 'coder' ? 'The coder decided' : 'The owner answered'} on ${d.date}: "${d.answer}".${d.rule.includes('confirmed this answer directly') ? ' He confirmed it directly after it came through the runner.' : ''} Rule: ${d.rule} Rules: ${d.rules.map((r) => `\`${r}\``).join(', ')}.`).join('\n');
const open = P.open_choices.map((c, i) => `${i + 1}. **${c.question}** (\`${c.id}\`; rules ${c.rules.map((r) => `\`${r}\``).join(', ')})\n${c.options.map((o) => `   - ${o}`).join('\n')}\n   ${c.recommendation === c.drafted_as ? `Recommendation, and the option the contract is drafted to: ${c.recommendation}.` : `Recommendation: ${c.recommendation}. The contract is drafted to: ${c.drafted_as}.`}`).join('\n');
const routeRows = P.routes.map((r) => `| \`${r.method} ${r.path}\` | ${r.auth} | ${r.note} |`).join('\n');
const proofRows = P.proofs.map((p) => `| ${p.side} | ${p.proves} | ${p.how} |`).join('\n');
const moveRows = P.moves.map((m) => `| ${m.from_to.replaceAll('_', ' ')} | ${m.join.join(', ') || 'none'} | ${m.proxy} | ${m.retire.join(', ') || 'none'} | ${m.note} |`).join('\n');
const holdRows = P.owner_holds.map((h) => `| ${h.item} | ${h.what} | ${h.why} | ${h.kept} |`).join('\n');
const matrixRows = P.recovery_matrix.map((m) => `| ${m.held} | ${m.possible} | ${m.not_possible} |`).join('\n');
const before = P.before_recovery.map((b) => `- ${b}`).join('\n');
const can = P.recoverable.can.map((c) => `- ${c}`).join('\n');
const cannot = P.recoverable.cannot.map((c) => `- ${c}`).join('\n');
const caseRows = [
  ['invitation.json', 'the code (its form, shown once, lifetime at its edge, single use, wrong guesses and the lock, what it binds), who may make, list and cancel one, an isolated peer'],
  ['proof.json', 'the new peer verifying before it sends the code, a peer or catalogue of another Deployment, six forged catalogues, the inviting instance\'s proof, the new peer\'s proof of its key, a taken id or key, a challenge used twice or too late'],
  ['approval.json', 'a leaked code presented first and the fingerprint that refuses it, a package join bound to the key, the limit on hellos, a join then converge, an unapproved join and the window at its edge, who may approve, rejection, the catalogue version and its refresh, rollback and conflict, a ninth endpoint, the root key and its delivery, a Proxy address, a continuity package and the limit on undecided ones'],
  ['continuity.json', 'a move from Cloud Only to Local Only keeping the Deployment id, to Local + Proxy, to many peers and a Proxy, and to Local Only; root key rotation, the chain\'s limit, a Proxy replaced, the last peer'],
  ['retire.json', 'retirement in order, a peer retired while unreachable that returns with and without events nobody else has, removal from the catalogue, the signed report, the owner\'s revocation, the root rotated'],
  ['devices.json', 'the root key as the devices\' authority: the set at creation and at a join, a device provisioned by cable and updated, a removal revoking a manager with a rotation statement, the window of eight statements, the limit of sixteen revoked ids, a colliding manager id, the root sealed in every backup, and a recovery moving the devices or, from the key alone, not'],
  ['recovery.json', 'recovery from the key and a backup, from the key alone, refused without the key, with a wrong key, a foreign or altered backup, a wrong passphrase, beside a live peer, one holder being enough; what the old peers can no longer do; the version and marker of the recovered catalogue, a rival chain and a marker that does not verify; enrolling after a recovery'],
].map(([f, t]) => `| \`cases/${f}\` | ${counts[f]} cases: ${t}. |`).join('\n');

const md = `# Join and recovery contract v1 (draft)

How a new instance joins a Deployment (an invitation with a pairing code, or the continuity package of a Companion; what each side proves; the approval; the catalogue version that admits it; the first catch-up through federation), how a Deployment changes profile and keeps its identity (add the new place, converge, retire the old; the root key rotates), how a peer is retired and removed from the catalogue, how the root key is also the devices' authority (the firmware's Deployment authority key: who signs the authority set, when it changes, how devices follow a rotation), and how a Deployment is rebuilt from its recovery key and a backup when no trusted Backend survives, with what that can and cannot give back, devices included. Version \`${P.version}\`.

**Draft, implemented only in part, not deployed.** The public core in \`core/\` implements the authority half for a single peer: creating a Deployment with its recovery file, the signed authority set, revoking a manager, rotating the root with the old root's statement, and the root sealed to the recovery key in a backup. The join, the pairing code, approval, continuity, retirement and the recovery itself are not built, and the import of a sealed root on a new peer is not merged. The cases are synthetic and run against a fake world of peers, a clock the cases move and federation links that are up or cut, never a real Backend, network, key or code. The ids, hosts and codes in the fixtures are made up and use reserved example domains. No choice is open ([open choices](#open-choices-for-the-owner)). The owner has decided the custody of the recovery key, that one holder is enough for a recovery, what becomes of a returning retired peer's data, and that the root key doubles as the devices' authority key, and the coder settled the root key holders, the revocation of restored credentials and the life of a pairing code as technical security design ([decided](#decided)).

It builds on four contracts and changes none of them: the [federation contract](../../federation/v1/README.md) (the registry, the final sequence, the owner confirmation and the wipe rule of retirement, the signed requests, the catch-up this contract's join ends in), [endpoint discovery](../../endpoint-discovery/v1/README.md) (the Deployment id derived from the genesis key, the signed catalogue, the root chain, the instance keys and the identity proof), [cross-peer sends](../../cross-peer-sends/v1/README.md) and [coverage ingestion](../../coverage-ingestion/v1/README.md) (whose credentials are restored, and revoked, by a recovery). Where this contract says what the federation contract left out (\`fd-retire-scope\`), it adds to it and does not restate its rules. It also uses the firmware's management authority contract, version 1, as it is: its authority set, its rotation statement, their signature domains, its limits and a device's checks; this contract says who signs them, when, and how its ids map onto the firmware's ([the devices' authority](#the-devices-authority)).

| File | What it is |
| --- | --- |
| \`README.md\` | This contract. |
| \`profile.json\` | The contract as data: the parameters, the code, the routes, what each side proves, the moves between profiles, what the owner must hold, what a recovery can give back, the refusals, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks, what is not established, the open choices and the decided ones. |
| \`profile.schema.json\` | JSON Schema for \`profile.json\`. |
| \`schemas/invitation.schema.json\` | The invitation shown beside the pairing code. The code is not a field of it. |
| \`schemas/join.schema.json\` | The answer to a hello, the presentation, the inviting peer's record of it, the approval recorded in the registry, and a peer's signed report of what it holds. |
| \`schemas/package.schema.json\` | The continuity package of a Companion: sealed, public data only. |
| \`schemas/retirement.schema.json\` | The signed report of a wipe and the owner's revocation of a retired peer's key. |
| \`schemas/recovery.schema.json\` | A backup and a recovery request. The recovery key is not a field of either; a backup carries the root key only sealed to it. |
| \`schemas/device-authority.schema.json\` | The device authority a peer holds (the firmware's authority set and rotation statements as signed, and the revocation register) and the root key sealed to the recovery key. |
| \`fixtures/examples.json\` | A golden document of each kind (${nGolden}) and ${nInvalid} documents the schemas must refuse. |
| \`cases/cases.schema.json\` | JSON Schema for the case files. |
${caseRows}

${total} cases in all, in ${Object.keys(counts).length} files. \`npm test\` in \`contracts/\` replays every one. \`node scripts/gen-join-recovery.mjs --check\` fails when the generated files differ from what the sources produce.

## Terms

- **Instance, peer:** a full Backend of one Deployment, cloud or local, with its own database and an instance id of lowercase letters, digits and hyphens. A **Proxy** is not an instance: its public address is an endpoint of kind proxy in the catalogue, for a Local Backend (\`jr-proxy\`).
- **Genesis key, root key, instance key:** the genesis key's hash is the Deployment id and signs only the first link of the chain; the root key signs the catalogue; an instance key signs an instance's answers and requests. All three are Ed25519 keys as endpoint discovery states them. The **recovery key** is the genesis private key (\`jr-recovery-key\`).
- **Signer:** a peer that holds the root private key. None is a signer unless an administrator names it at approval (\`jr-root-delivery\`).
- **Invitation, code:** an invitation names who may take a presentation; the code is the secret that shows the presenter was given it (\`jr-code-format\`). **Presentation:** what a new peer sends once it has verified the other side. **Join, pending join:** the inviting peer's record of a presentation, until it is approved, rejected or expires.
- **Continuity package:** the sealed public data a Companion carries so that a new peer can find and verify a Deployment (\`jr-package\`).
- **DAK, manager, authority set:** the firmware's Deployment authority key is the root key (\`jr-dak-is-root\`). A manager is what signs requests to devices: a peer, by its instance key. The authority set is the list of managers the root signs for the devices, with an epoch that counts the roots and a revision that only rises; a rotation statement is the old root's signature on the new one (\`jr-authset-sign\`, \`jr-dak-rotate\`).
- **Backup:** a sealed export of one signer's federation snapshot, with the root key sealed to the recovery key (\`jr-backup\`, \`jr-backup-root-seal\`). **Cold recovery:** rebuilding a Deployment on a new host with the recovery key when no trusted peer survives.

## Messages

Every route is a target interface. The catalogue is endpoint discovery's own well-known document; the routes below carry the new peer's side of a join.

| Route | Authentication | What it does |
| --- | --- | --- |
${routeRows}

Approval, rejection, the naming of a signer, the confirmation of a retirement, the owner's revocation and a recovery are acts of an administrator or of the owner at an interface this contract does not define; the cases call them by name.

## What each side proves

| Side | Proves | How |
| --- | --- | --- |
${proofRows}

A join goes in this order (\`jr-prove-first\`, \`dc-verify-before-code\`):

1. An administrator at an existing peer makes an invitation (\`jr-invite-admin\`) and shows the code to the person who will type it, once (\`jr-code-once\`). The invitation names the Deployment id, the inviting instance, the kind, the lowest catalogue version and the origin to ask.
2. The new peer asks the origin for the catalogue with a nonce. It accepts the answer only if the Deployment id is the hash of the genesis key in it, the chain and the signature verify, the version is not below the invitation's and the inviting instance signed its nonce (\`jr-prove-catalogue\`, \`jr-prove-inviter\`). It has no trust on first use: nothing but the id of the invitation is taken on faith, and the address is the invitation's.
3. Only then does it present the code with its instance id, kind and key, signed by that key, bound to the other side's one-use challenge (\`jr-prove-possession\`, \`jr-prove-challenge\`, \`jr-id-form\`). The code is counted, locked after ${P.parameters.code_attempts} wrong attempts, and spent once it passes (\`jr-code-attempts\`, \`jr-code-single-use\`). The join is **pending** (\`jr-approve-required\`): the new peer has no key in the catalogue and no standing.
4. An administrator approves within ${P.parameters.approval_window_s} seconds at a peer that holds the root key (\`jr-approve-admin\`, \`jr-approve-window\`), or rejects (\`jr-approve-reject\`). The new peer shows the **fingerprint** of its key on its own screen (the first 64 bits of the SHA-256 of the key's 32 raw bytes, sixteen hex digits in four groups), the inviting peer shows the fingerprint of the key that presented the code, and the approval must carry the one the administrator read from the new peer. A mismatch is refused and cancels the join (\`jr-approve-fingerprint\`), so a leaked code that someone else presents first buys that person nothing. The approving peer makes the \`peer\` event of the new instance, active, carrying who approved and when (\`jr-registry-active\`), and the next catalogue version, signed by the root and listing the new peer (\`jr-catalogue-bump\`).
5. The new peer asks for the decision, verifies the catalogue that lists it, and starts as a peer that has not converged. It reads the approving peer's snapshot and events through federation (\`jr-initial-sync\`) and serves nothing until it has (\`jr-serve-after-converge\`). Other peers take in the new catalogue version by refreshing it from any peer, checking it against the root and version they hold (\`jr-catalogue-refresh\`); until they do, they refuse the new peer.
6. If the administrator named it a signer, a signer gives it the root key, sealed to its listed key, once its signed report shows it holds everything the signer holds (\`jr-root-delivery\`).

The pairing code authorizes nothing by itself (\`dc-code-is-not-authority\`): a leaked code costs one pending request. A join made from a continuity package has no code at all and is pending in the same way (\`jr-package\`). A join carries nothing secret (\`jr-no-secrets-carried\`): the new peer makes its own instance key, and no database, session or credential moves.

## Changing profile without changing the Deployment

A move never makes a new Deployment (\`jr-move-identity\`): it adds the new place by the join above, lets it converge, and retires the old one (\`jr-move-order\`). The profile at any moment is read from the catalogue; between two profiles it is in transition.

| Move | Join | Proxy address | Retire | What it is |
| --- | --- | --- | --- | --- |
${moveRows}

The root key follows the move. A signer is retired only after another peer holds the root (\`jr-last-signer\`), and the last peer is never retired (\`jr-move-last-peer\`). The root key is replaced by one chain link signed by the old root and a catalogue signed by the new (\`jr-root-rotate\`): a peer holding the old root follows the chain, a new peer verifies it from the genesis key, a catalogue signed by a replaced root is refused, and the chain holds ${P.parameters.max_chain} links. Every removal of a full peer rotates it (\`jr-retire-rotate\`).

## Retiring a peer

The federation contract states the retirement: the owner's confirmation, the final sequence, the acknowledgement of a remaining peer, and the wipe (\`jr-retire-federation\`, \`dc-wipe-after-convergence\`). This contract adds:

1. **The report** (\`jr-retire-wipe-report\`). A retired peer signs a report of its final sequence just before it wipes, and then wipes everything, the root key included.
2. **Removal from the catalogue** (\`jr-retire-remove\`). Only once the registry shows the peer retired, and either its report is shown or the owner revokes the key outright (\`jr-retire-owner-revoke\`), a signer makes a catalogue version without the instance and with its id revoked. After it, what the instance signs is refused and its id is never admitted again. Between retired and removed its key can only read its own retirement (\`dc-key-listed-until-wiped\`).
3. **The root rotates** (\`jr-retire-rotate\`), so a root key left on the retired peer signs nothing that a peer holding the new catalogue accepts.
4. **A peer that was unreachable** (\`jr-retire-unreachable\`, \`dc-keep-unseen-data\`) is told its retirement when it returns. If it holds events nobody else has it is **not wiped**: it keeps its data, the remaining peers never receive those events through this contract, and the owner decides case by case. The owner may revoke its key; revoking deletes nothing.

## The devices' authority

The owner decided on 12 December 2026 that the root key doubles as the devices' authority (\`dc-root-doubles\`): the catalogue's root key is the firmware's Deployment authority key, held by the signers already named at approval, with no new role (\`jr-dak-is-root\`). What changes for the devices follows from what changes in the catalogue:

| Event | Catalogue | Authority set | Rotation statement |
| --- | --- | --- | --- |
| creation | version 1, chain of one link | epoch 1, revision 1, every full peer a member | none |
| a join is approved | the next version lists the new peer | the next set admits its manager at that revision (\`jr-authset-join\`) | none |
| a Proxy address is listed or removed | the next version | unchanged | none |
| the root rotates | a link from the old root, the next version | the new root signs a set at the next epoch (\`jr-dak-rotate\`) | old root to new, \`to_epoch\` = \`from_epoch\` + 1 |
| a peer is removed | the next version, the instance revoked, the root rotated | the manager revoked, at the next epoch (\`jr-authset-retire\`) | old root to new |
| a cold recovery from a backup | a new chain of one link from the genesis key, 2^20 above the backup | the recovered peer alone, at the backup's epoch + 1 (\`jr-recovery-devices\`) | the backup's root, opened once, to the recovered root |
| a cold recovery from the key alone | a new chain of one link | epoch 1, which no enrolled device takes | none: every device needs the cable |

- **Mapping** (\`jr-dak-mapping\`). The firmware's \`deployment_id\` is the Deployment id's own 32 hex digits, the first 16 bytes of the SHA-256 of the genesis public key; a firmware public key is the same 32 bytes in hex; a manager's \`instance_id\` is the first 16 bytes of the SHA-256 of its instance key, whose first 8 are the fingerprint the administrator read; the set's revision is the catalogue version that made it (\`dc-revision-is-version\`).
- **Managers are the peers' instance keys** (\`dc-manager-is-instance-key\`), so admitting a peer admits its manager and removing it revokes both. A manager id whose first 6 bytes are a member's is refused (\`manager_id_collision\`).
- **Domains** (\`jr-dak-domains\`). Everything the root, genesis and instance keys sign under this contract, endpoint discovery and federation is a JSON object, whose first byte is "{"; the firmware's \`MECON-AUTHSET-v1\`, \`MECON-DAKROT-v1\` and \`MECON-DEVMSG-v1\` each begin with "M", so no signature crosses from one use to another.
- **Revoked ids** (\`jr-authset-revoked-limit\`). The set carries the newest ${P.parameters.authority_max_revoked} of a revocation register every peer keeps whole; an older id leaves the set, its key is never admitted again, and a device refuses it as unknown instead of revoked.
- **Delivery** (\`jr-device-provision\`, \`jr-device-update\`). A device is added by a first provisioning over the cable with the set a peer holds: no new signature, any peer. An enrolled device takes an update from any peer, over any transport: the statements from its epoch, then the set. A peer keeps the newest ${P.parameters.authority_window} statements (\`jr-dak-window\`), as many as a device applies at once; a device further behind, or one whose root the statements do not continue, is refused \`device_needs_cable\` and is factory reset and provisioned again.
- **Epochs against the chain** (\`jr-dak-window\`). Within one chain the epoch is the chain's length plus an offset: 0 from creation, the epoch before a recovery after it. A chain holds ${P.parameters.max_chain} links, so one chain moves the epoch at most 15 times.
- **Backups carry the root** (\`jr-backup-root-seal\`, \`dc-seal-to-genesis\`), sealed to the recovery key by X25519 from the genesis key, HKDF-SHA256 and ChaCha20-Poly1305, so a cold recovery can move the devices (\`dc-devices-follow-the-old-root\`). This amends \`jr-no-secrets-carried\`: a backup carries that one secret, which only the recovery key with its passphrase opens.

## Cold recovery

When no trusted Backend survives, a join is impossible: there is no peer to prove the Deployment or to approve. A cold recovery is a separate act on a new host (\`jr-recovery-guard\`, \`dc-no-recovery-beside-a-peer\`), and it is possible only because the owner holds something.

### What the owner must hold

| Item | What | Why | Kept |
| --- | --- | --- | --- |
${holdRows}

The recovery key is the Deployment's genesis private key (\`jr-recovery-key\`, \`dc-genesis-is-recovery\`). The refusal \`recovery_passphrase_wrong\` means that the wrapped key would not open with the given passphrase: no Backend or tool stores the passphrase or a check value derived from it, and the reference's string comparison is only a stand-in for unwrapping the key. It is made when the Deployment is created, exported once to the owner and removed from the instance, so that no peer, backup, package or log ever holds it. It is the one key that can start a chain for the Deployment id again, and so the one to protect most and the one whose theft is worst (see the residual risks).

### What is possible from what is held

| Held | Possible | Not possible |
| --- | --- | --- |
${matrixRows}

### What a recovery does

A recovery on a new host (\`jr-recovery-guard\` lists the checks, in order, and \`jr-recovery-single-holder\`: one holder, with the key and its passphrase) makes:

- one **new instance** with a new key, a **new root** and a one-link chain from the genesis key, and a catalogue of the same Deployment id that lists that instance alone, one version above the backup's, with every old instance revoked (\`jr-recovery-fresh\`, \`dc-recovery-forks-the-chain\`);
- from a backup, the **events of its snapshot**, applied by the federation rules, then, as its own events: every old instance **retired** at the sequence the backup holds of it, every ingestion credential the backup shows active **revoked** for re-issue, and itself recorded as active (\`jr-recovery-state\`, \`dc-recovery-revokes-credentials\`, \`dc-backup-is-a-snapshot\`);
- from a backup, the **devices' move**: the backup's sealed root, opened with the recovery key, signs one rotation statement to the recovered root and is dropped; the recovered set lists the new instance alone and revokes every old manager, so a device that takes the update obeys the new peer and refuses the old ones. A device that took a rotation after the backup, and every device after a recovery from the key alone, is factory reset and provisioned again by cable (\`jr-recovery-devices\`).

**Recovered and not recovered:**

${can}

Not recovered:

${cannot}

**Old peers, sessions and grants are void** (\`jr-recovery-void\`). Sessions belong to an instance and are not federated, so the new peer knows none. What an old instance signed is refused as revoked, or as unknown if the owner did not name it. An old peer that returns cannot read the new peer, cannot follow its catalogue because it holds a root the new chain does not continue, and is never told it is retired, so it does not wipe and keeps what it holds, events after the backup included. Every peer and client that pinned the old root enrols again from the Deployment id alone (\`jr-recovery-reenrol\`).

### Before recovering

The guard of a recovery is a test of reachability from the new host, and it cannot show that an old peer is gone (\`jr-recovery-guard\`). Before recovering, the owner checks:

${before}

### The recovered catalogue

Its version is the larger of the backup's plus ${P.parameters.recovery_version_step} (2^20) and a floor the owner states (\`jr-recovery-version\`), and it carries a recovery marker signed by the genesis key (\`jr-recovery-marker\`). A client that holds no root and has seen the marker prefers it over any catalogue without one, whatever the version; endpoint discovery must read the marker, which is listed under the needs.

### Limits

A recovery cannot give back anything made after the last backup, and a Deployment is only as recoverable as the owner's last backup and the recovery key and passphrase the owner can still produce. A catalogue signed by a retired root still verifies from the genesis key for a client that holds no root; the invitation's lowest version and its origin over TLS are the only defence (see the needs from endpoint discovery). The residual risks below are not exhaustive.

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

${P.open_choices.length ? `These ${P.open_choices.length} choices are queued for the owner. Each has options, a recommendation and the option the contract is drafted to meanwhile; nothing here is decided until the owner answers. The contract is written to the first option of each, the most conservative.\n\n${open}` : 'None. The seven choices this contract raised are decided: four by the owner (three on 3 December 2026, one on 12 December 2026) and three by the coder as technical security design, all below.'}

## Decided

${decided}

## How an implementation replays the cases

\`join-recovery-reference.mjs\` is the fake world: peers that reuse the federation reference's logs, catalogues, clock and links, a signed catalogue as endpoint discovery's checks read it, invitations, challenges, pending joins, the root key and its sealing, the owner's recovery key and backups, and a new host for a recovery. \`validate-join-recovery.mjs\` replays every case against it. A future implementation replays the same case files through an adapter for the verbs a case uses: \`invite\`, \`list_invites\` and \`cancel_invite\`; \`joiner\`, \`hello\`, \`present\`, \`complete\` and \`pull\` (the new peer); \`authority\`, \`provision\` and \`update_device\` (a peer's device authority) and \`device\`, \`device_state\`, \`device_command\` and \`factory_reset\` (a fake device that applies the firmware's checks); \`approve\`, \`reject\`, \`refresh\`, \`deliver_root\`, \`rotate\`, \`register_proxy\` and \`remove_proxy\` (the existing peers); \`retire\`, \`finish\`, \`wipe\` and \`remove\`; \`backup\`, \`forge_backup\` and \`recover\`; \`package\`, \`tamper_package\` and \`open_package\`; and the harness verbs (\`advance\`, \`cut\`, \`heal\`, \`down\`, \`up\`, \`forge\`, \`unforge\`, \`sync\`, \`emit\`, \`state\`, \`holds\`, \`registry\`, \`agree\`, \`catalogue\`, \`owner\`, \`session\`, \`check_session\`, \`grant\`, \`accept_grant\`, \`sign_in\`, \`plan\`, \`grind\`). A step that carries \`expect\` is replayed and compared as a subset; a step that carries none does something and asserts nothing, and a case may not end on one.

Four things are checked after every step: a pairing code is in no peer's log, no peer's catalogue lists a Proxy address for an instance that is not a Local Backend, a wiped peer holds nothing, and every authority set a peer holds is signed by the root its catalogue names and lists exactly the full instances that catalogue lists. Every rule is cited by a case and every refusal is asserted by one. \`python3 ../scripts/mutation_run.py contracts\` breaks the guarded rules of the reference one at a time and requires a test to fail for each.
`;
emit('README.md', md);
