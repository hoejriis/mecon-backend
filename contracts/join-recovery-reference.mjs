// Reference model of the join and recovery contract (contracts/join-recovery/v1): how a new instance joins a Deployment (an
// invitation with a pairing code, or the continuity package of a Companion; what each side proves; the approval; the signed
// catalogue version that admits it; the first catch-up through federation), how a Deployment changes profile and keeps its
// identity (add, converge, retire; the root key rotates), how a peer is retired and removed from the catalogue, and how a
// Deployment is rebuilt from its recovery key and a backup when no trusted peer survives. The validator replays every case
// against it; a future implementation replays the same case files through its own adapter. Synthetic: no network, no clock,
// no cryptography. It reuses the fake peers and world of the federation reference and the catalogue checks of the endpoint
// discovery reference, so a join is shown to end in the state those contracts define. The signature is the stand-in of
// endpoint discovery (a key is a name, a public key is a hash of the name, a signature is a hash of the public key and the
// payload): it proves the checks run, not that the scheme is secure. "Sealing" to a key is a stand-in too: the sealed value
// can be opened only by the holder of the private key of the public key it names. The device authority (the root key doubles as
// the firmware's Deployment authority key) is modelled with the firmware's own texts: the authority set and the rotation
// statement are the exact JSON texts of the firmware's authority contract, signed by the stand-in over the domain, a 0x00 byte
// and the text; a fake device applies the firmware's checks to them. The copy of the root key a backup carries is sealed with a
// real X25519, HKDF-SHA256 and ChaCha20-Poly1305; only the step from an Ed25519 key to its X25519 form is a stand-in (a table
// the world publishes), and the plaintext is the label that stands for the root's private key, not a 32-byte seed.
import { createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, createCipheriv, createDecipheriv } from 'node:crypto';
import { canon, sha, pub, sign, verifySig, deploymentIdOf, checkCatalogue, digestOf as docDigest, CONTRACT_VERSION as ENDPOINT_DISCOVERY_VERSION } from './endpoint-discovery-reference.mjs';
import { World as FedWorld, Peer as FedPeer, CONFIRMATION_ACTION, isSecretName } from './federation-reference.mjs';

const hasSecretName = (v) => (v && typeof v === 'object' ? Object.entries(v).some(([k, c]) => isSecretName(k) || hasSecretName(c)) : false);

export { canon, pub, sign, verifySig, deploymentIdOf };
export const CONTRACT_VERSION = '1.0.0-draft.2';
export const contractOf = (v = CONTRACT_VERSION) => `mecon-join-recovery/${v}`;
export const PARAMS = {
  code_ttl_s: 900,
  code_attempts: 5,
  approval_window_s: 3600,
  challenge_ttl_s: 120,
  report_ttl_s: 300,
  package_ttl_s: 86400,
  catalogue_validity_s: 2592000,
  max_endpoints: 8,
  max_chain: 16,
  max_pending: 5,
  recovery_version_step: 1048576,
  hello_per_min: 20,
  authority_max_members: 8,
  authority_max_revoked: 16,
  authority_window: 8,
};
/** The code alphabet is Crockford's base32 (no I, L, O or U); a code is 12 characters, written 4-4-4, 60 bits. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
export const INSTANCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,59}$/;
/** The kinds of instance that join: a full peer, in the cloud or local. A Proxy is not an instance: it is an address of a Local Backend in the catalogue. */
export const FULL_KINDS = ['cloud', 'local'];
export const ACTIONS = { approve: 'approve_join', create: 'create', recover: 'cold_recovery', revoke: 'revoke_retired_key' };
/** Every refusal the contract names. A case asserts each. */
export const REFUSALS = [
  'unreachable', 'foreign_deployment', 'bad_kind', 'ttl_too_long', 'not_admin', 'authorization_stale', 'not_converged', 'unknown_code', 'wrong_code', 'bad_code_format', 'code_expired', 'code_used',
  'code_locked', 'code_revoked', 'wrong_inviting_instance', 'kind_mismatch', 'stale_challenge', 'catalogue_rejected', 'catalogue_stale', 'identity_unproven', 'verify_first', 'bad_instance_id',
  'instance_id_taken', 'key_in_use', 'fingerprint_required', 'fingerprint_mismatch', 'rate_limited', 'bad_recovery_marker', 'proxy_needs_local', 'bad_possession_proof', 'too_many_pending', 'approval_required', 'approval_expired', 'join_rejected', 'join_not_pending', 'root_not_held',
  'too_many_endpoints', 'not_listed', 'report_stale', 'package_passphrase', 'package_tampered', 'package_expired', 'no_remaining_peer', 'last_signer', 'retire_not_complete',
  'report_missing', 'bad_report', 'chain_full', 'recovery_key_required', 'recovery_key_wrong', 'recovery_backup_foreign', 'backup_tampered', 'recovery_passphrase_wrong',
  'recovery_not_needed', 'instance_revoked', 'unknown_root', 'unknown_session', 'confirmation_required', 'unreplicated_events', 'unknown_instance',
  'manager_id_collision', 'device_needs_cable', 'sealed_root_invalid',
];
/** The profile of a Deployment from the kinds its catalogue lists. Anything between two profiles is a move in progress. */
export function profileOf(doc) {
  const n = { cloud: 0, local: 0, proxy: 0 };
  for (const e of doc.endpoints) n[e.kind] += 1;
  if (n.cloud === 1 && !n.local && !n.proxy) return 'cloud_only';
  if (n.local === 1 && !n.cloud && !n.proxy) return 'local_only';
  if (n.local === 1 && !n.cloud && n.proxy === 1) return 'local_proxy';
  if (n.local >= 1 && n.cloud === 1 && n.proxy >= 1) return 'many_local_cloud_proxy';
  return 'in_transition';
}
/** What a change of profile does, as the join, Proxy and retirement steps this contract defines. The identity stays in every row. */
export const MOVES = {
  'cloud_only>local_proxy': { join: ['local'], proxy: 'register', retire: ['cloud'], note: 'Join a local peer as a signer, register a Proxy endpoint for it, converge, hand the root to the local peer, retire the cloud peer.' },
  'cloud_only>local_only': { join: ['local'], proxy: 'none', retire: ['cloud'], note: 'Join a local peer as a signer, converge, hand it the root, retire the cloud peer.' },
  'local_proxy>cloud_only': { join: ['cloud'], proxy: 'remove', retire: ['local'], note: 'Join a cloud peer as a signer, converge, hand it the root, retire the local peer and remove the Proxy endpoint.' },
  'local_only>local_proxy': { join: [], proxy: 'register', retire: [], note: 'Register a Proxy endpoint for the local peer; no peer is added or retired.' },
  'local_proxy>many_local_cloud_proxy': { join: ['cloud', 'local'], proxy: 'keep', retire: [], note: 'Join a cloud peer and further local peers; the Proxy endpoint stays.' },
  'local_proxy>local_only': { join: [], proxy: 'remove', retire: [], note: 'Remove the Proxy endpoint from the catalogue; remote access ends.' },
  'many_local_cloud_proxy>local_only': { join: [], proxy: 'remove', retire: ['cloud', 'local'], note: 'Retire the cloud peer and all but one local peer, and remove the Proxy endpoints.' },
};

/** The fingerprint of an instance public key: the first 64 bits of the SHA-256 of its 32 raw bytes, as 16 upper-case hex digits in four groups of four. */
export const fingerprintOf = (publicKey) => createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex').slice(0, 16).toUpperCase().replace(/(.{4})(?=.)/g, '$1-');
export const FINGERPRINT_PATTERN = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;
const normFingerprint = (f) => String(f ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/(.{4})(?=.)/g, '$1-');
/** Whether a catalogue's recovery marker is a recovery record signed by the genesis key for the root the chain starts with. A catalogue with no marker has none to check. */
export const recoveryMarkerOk = (doc) => {
  const m = doc.recovery;
  if (m === undefined) return true;
  return Boolean(m && Number.isInteger(m.at) && m.record && m.record.root_key === doc.root_chain[0]?.to && doc.version >= m.record.version
    && verifySig(doc.genesis_key, { deployment_id: doc.deployment_id, root_key: m.record.root_key, version: m.record.version, at: m.at }, m.record.signature));
};
/** What a client that holds no root does with catalogues it is shown: it drops one that fails the checks of endpoint discovery or whose recovery marker does not verify, prefers a recovery over everything from before it whatever the version, and otherwise takes the highest version. */
export function chooseCatalogue(candidates, ctx) {
  const dropped = [];
  const ok = [];
  for (const c of candidates) {
    const r = checkCatalogue(c.doc, { pinned: null, invitation: { deployment_id: ctx.deployment_id }, now: ctx.now });
    if (!r.ok) { dropped.push({ id: c.id, reason: r.reason }); continue; }
    if (!recoveryMarkerOk(c.doc)) { dropped.push({ id: c.id, reason: 'bad_recovery_marker' }); continue; }
    ok.push(c);
  }
  const marked = ok.filter((c) => c.doc.recovery !== undefined);
  const pool = marked.length ? marked : ok;
  const best = pool.reduce((a, b) => {
    if (!a) return b;
    const d = ((b.doc.recovery?.at ?? 0) - (a.doc.recovery?.at ?? 0)) || (b.doc.version - a.doc.version);
    return d > 0 ? b : a;
  }, null);
  return { chosen: best ? best.id : null, reason: !best ? 'none' : marked.length ? 'recovery_marker' : 'highest_version', dropped };
}
const clone = (v) => JSON.parse(JSON.stringify(v));
const strip = (doc) => { const { signature, ...rest } = doc; void signature; return rest; };
export const seal = (recipientKey, secret) => ({ sealed_to: recipientKey, check: sha(`${recipientKey}:${secret}`).slice(0, 16), secret_label: secret });
/** Opening a sealed value needs the private key of the public key it was sealed to. The reference lets the label stand for the private key. */
export const unseal = (ownLabel, env) => (env && pub(ownLabel) === env.sealed_to && env.check === sha(`${env.sealed_to}:${env.secret_label}`).slice(0, 16) ? env.secret_label : null);

/** Makes and signs a catalogue document, as the signer of a Deployment does. `chain` is the list of links already signed. */
export function buildCatalogue({ depId, genesisLabel, rootLabel, chain, version, now, endpoints, revoked = [], recovery }) {
  const body = {
    contract: `mecon-endpoint-discovery/${ENDPOINT_DISCOVERY_VERSION}`, deployment_id: depId, form: 'full', genesis_key: pub(genesisLabel), root_key: pub(rootLabel), root_chain: clone(chain), version,
    issued_at: now, expires_at: now + PARAMS.catalogue_validity_s,
    endpoints: endpoints.map((e) => ({ id: e.endpoint ?? `ep-${e.id}`, kind: e.kind, instance_id: e.id, instance_key: pub(`ik:${e.id}`), origin: e.origin ?? `https://${e.id}.example.org`, tls: { mode: 'public_ca' } })),
    revoked_instances: [...revoked],
    ...(recovery === undefined ? {} : { recovery }),
  };
  return { ...body, signature: sign(rootLabel, body) };
}
/** The endpoints of a catalogue as the records buildCatalogue takes, so that a new version keeps every address it had. */
export const recordsOf = (doc) => doc.endpoints.map((e) => ({ id: e.instance_id, kind: e.kind, endpoint: e.id, origin: e.origin }));
export const link = (fromLabel, toLabel) => ({ from: pub(fromLabel), to: pub(toLabel), signature: sign(fromLabel, { from: pub(fromLabel), to: pub(toLabel) }) });
/** The instances a catalogue lists, each once, with the kind of its own endpoint. */
const instancesOf = (doc) => [...new Map(doc.endpoints.filter((e) => e.kind !== 'proxy').map((e) => [e.instance_id, { id: e.instance_id, kind: e.kind }])).values()];

// ---- the device authority: the root key is also the firmware's Deployment authority key (DAK) ----
/** The signature domains. The firmware's three are fixed by its authority contract; the seal's is this contract's. None begins with "{", the first byte of every JSON object the root, genesis and instance keys sign elsewhere. */
export const DOMAINS = { authset: 'MECON-AUTHSET-v1', dakrot: 'MECON-DAKROT-v1', devmsg: 'MECON-DEVMSG-v1', rootseal: 'MECON-JR-ROOTSEAL-v1' };
/** A public key as the firmware writes it: the same 32 raw bytes, as 64 lowercase hex digits. */
export const hexOf = (k) => Buffer.from(k, 'base64url').toString('hex');
const b64Of = (hex) => Buffer.from(hex, 'hex').toString('base64url');
/** The firmware's 16-byte deployment_id: the Deployment id's own 32 hex digits, without dep_ (the first 16 bytes of the SHA-256 of the genesis public key). */
export const fwDeploymentId = (depId) => depId.slice(4);
/** A manager's 16-byte instance_id: the first 16 bytes of the SHA-256 of its instance public key's 32 raw bytes. Its first 8 bytes are the key's fingerprint. */
export const managerIdOf = (instanceKey) => createHash('sha256').update(Buffer.from(instanceKey, 'base64url')).digest('hex').slice(0, 32);
/** What a firmware signature covers: the domain, a 0x00 byte and the text. */
export const signedBytes = (domain, text) => `${domain}\u0000${text}`;
export const signDomain = (label, domain, text) => sign(label, signedBytes(domain, text));
export const verifyDomain = (publicKey, domain, text, sig) => verifySig(publicKey, signedBytes(domain, text), sig);
/** The authority set text, member for member in the firmware's order. */
export const setText = ({ deploymentId, epoch, revision, issuedAt, members, revoked }) => JSON.stringify({
  v: 1, deployment_id: deploymentId, authority_epoch: epoch, authority_revision: revision, issued_at: issuedAt,
  members: members.map((m) => ({ instance_id: m.instance_id, public_key: m.public_key, admitted_revision: m.admitted_revision })), revoked: [...revoked],
});
/** The rotation statement text: from one epoch to the next, naming the new DAK. */
export const rotationText = ({ deploymentId, fromEpoch, newKey, issuedAt }) => JSON.stringify({ v: 1, deployment_id: deploymentId, from_epoch: fromEpoch, to_epoch: fromEpoch + 1, new_public_key: hexOf(newKey), issued_at: issuedAt });
/** A rotation statement as a peer keeps it for delivery: the text, the old DAK's signature, and the old DAK (which the text does not carry). */
export const rotationOf = (fromLabel, toLabel, deploymentId, fromEpoch, now) => {
  const text = rotationText({ deploymentId, fromEpoch, newKey: pub(toLabel), issuedAt: now });
  return { rotation: text, sig: signDomain(fromLabel, DOMAINS.dakrot, text), from_key: hexOf(pub(fromLabel)) };
};
/** The members of the set for a catalogue: every full instance it lists, keyed by its instance key; one already a member keeps its admitted revision. */
const membersFor = (doc, prevMembers, idOf, revision) => [...new Map(doc.endpoints.filter((e) => e.kind !== 'proxy').map((e) => [e.instance_id, e.instance_key])).values()].map((key) => {
  const id = idOf(key);
  return { instance_id: id, public_key: hexOf(key), admitted_revision: prevMembers.find((m) => m.instance_id === id)?.admitted_revision ?? revision };
});
/** Signs an authority set as a peer holds it, with what it needs to deliver it. */
const signedAuthority = ({ signer, doc, epoch, members, register, statements, now }) => {
  const text = setText({ deploymentId: fwDeploymentId(doc.deployment_id), epoch, revision: doc.version, issuedAt: now, members, revoked: register.slice(-PARAMS.authority_max_revoked) });
  return { authority_set: text, authority_set_sig: signDomain(signer, DOMAINS.authset, text), authority_epoch: epoch, authority_revision: doc.version, statements: clone(statements), revocation_register: [...register] };
};

/**
 * The next authority a catalogue version makes: a rotation adds a statement signed by the old root and moves the epoch on; the
 * members follow the full instances the catalogue lists; a revoked instance's manager id joins the register, and the set carries
 * the newest 16 of it. When nothing of that changes, the set stays as it was, at its own revision.
 */
export function nextAuthority(world, prev, prevDoc, doc, { signer, rotatedFrom = null, revoke = [], now }) {
  const keyOf = new Map(prevDoc.endpoints.filter((e) => e.kind !== 'proxy').map((e) => [e.instance_id, e.instance_key]));
  const fresh = revoke.map((id) => keyOf.get(id)).filter(Boolean).map((k) => world.managerIdOf(k)).filter((m) => !prev.revocation_register.includes(m));
  const register = [...prev.revocation_register, ...fresh];
  const before = JSON.parse(prev.authority_set);
  let epoch = prev.authority_epoch;
  let statements = prev.statements;
  if (rotatedFrom) {
    statements = [...statements, rotationOf(rotatedFrom, signer, fwDeploymentId(doc.deployment_id), epoch, now)].slice(-PARAMS.authority_window);
    epoch += 1;
  }
  const members = membersFor(doc, before.members, (k) => world.managerIdOf(k), doc.version);
  const revoked = register.slice(-PARAMS.authority_max_revoked);
  if (!rotatedFrom && JSON.stringify(members) === JSON.stringify(before.members) && JSON.stringify(revoked) === JSON.stringify(before.revoked)) return { ...clone(prev), revocation_register: register };
  return signedAuthority({ signer, doc, epoch, members, register, statements, now });
}

// The seal of the root key to the recovery key (mecon-jr-root-seal-v1). Real X25519, HKDF-SHA256 and ChaCha20-Poly1305; the
// X25519 form of an Ed25519 key is a stand-in: a key pair derived from the label, whose public half the world publishes.
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const x25519Private = (label, salt = 'x25519') => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, createHash('sha256').update(`${salt}:${label}`).digest()]), format: 'der', type: 'pkcs8' });
const rawPublic = (privateKey) => Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
const publicFromRaw = (raw) => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' });
/** The X25519 public key of an Ed25519 key, by its label: in a real implementation the birational map of the public key, which needs no label. */
export const montgomeryOf = (label) => rawPublic(x25519Private(label)).toString('base64url');
const epochBytes = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const sealContext = (env) => Buffer.concat([Buffer.from(DOMAINS.rootseal), Buffer.from([0]), Buffer.from(fwDeploymentId(env.deployment_id), 'hex'), epochBytes(env.authority_epoch)]);
const sealKey = (shared, ephRaw, recipientRaw, env) => {
  if (shared.every((x) => x === 0)) throw new Error('all-zero shared secret');
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([ephRaw, recipientRaw]), sealContext(env), 32));
};
const sealAad = (env) => Buffer.concat([sealContext(env), Buffer.from(env.root_key, 'base64url')]);
/**
 * Seals the root's private key to the recovery key: a fresh X25519 key pair, the shared secret with the recovery key's X25519
 * public key, HKDF-SHA256 (salt: both public keys; info: the domain, 0x00, the 16-byte deployment id and the 4-byte epoch) to a
 * 32-byte key, and ChaCha20-Poly1305 with a zero nonce (the key is used once) over the root's private key, the domain, Deployment,
 * epoch and root public key as associated data. `nonceSource` stands for the fresh randomness of the ephemeral key.
 */
export function sealRoot({ deploymentId, epoch, rootLabel, recipient, nonceSource }) {
  const env = { scheme: 'mecon-jr-root-seal-v1', deployment_id: deploymentId, authority_epoch: epoch, root_key: pub(rootLabel) };
  const eph = x25519Private(nonceSource, 'ephemeral');
  const ephRaw = rawPublic(eph);
  const recipientRaw = Buffer.from(recipient, 'base64url');
  const key = sealKey(diffieHellman({ privateKey: eph, publicKey: publicFromRaw(recipientRaw) }), ephRaw, recipientRaw, env);
  const c = createCipheriv('chacha20-poly1305', key, Buffer.alloc(12), { authTagLength: 16 });
  const plain = Buffer.from(rootLabel, 'utf8');
  c.setAAD(sealAad(env), { plaintextLength: plain.length });
  const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { ...env, ephemeral_key: ephRaw.toString('base64url'), ciphertext: ct.toString('base64url') };
}
/** Opens a sealed root with the recovery key (its label stands for the unwrapped genesis private key). The label of the root, or null when it does not open or is not the root it names. */
export function openRoot(env, recoveryLabel) {
  try {
    const own = x25519Private(recoveryLabel);
    const ephRaw = Buffer.from(env.ephemeral_key, 'base64url');
    const key = sealKey(diffieHellman({ privateKey: own, publicKey: publicFromRaw(ephRaw) }), ephRaw, rawPublic(own), env);
    const ct = Buffer.from(env.ciphertext, 'base64url');
    const d = createDecipheriv('chacha20-poly1305', key, Buffer.alloc(12), { authTagLength: 16 });
    d.setAAD(sealAad(env), { plaintextLength: ct.length - 16 });
    d.setAuthTag(ct.subarray(ct.length - 16));
    const label = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString('utf8');
    return pub(label) === env.root_key ? label : null;
  } catch { return null; }
}

/**
 * A device as the firmware's authority contract has it, reduced to what this contract drives: a first provisioning by cable that
 * pins the DAK, an authority update that applies up to 8 rotation statements and then a set by the checks of its section 5, and
 * the check of a signed request's issuer. Nothing else of the firmware is modelled.
 */
export class Device {
  constructor(id) { this.id = id; this.record = null; }
  /** deployment.get, an open read: what the device holds of its Deployment. */
  get() { return this.record ? clone({ deployment_id: this.record.deployment_id, dak: this.record.dak, epoch: this.record.epoch, revision: this.record.revision }) : null; }
  provision(p, via = 'cable') {
    if (this.record || via !== 'cable') return { status: 'refused', error: 'unauthenticated' };
    const r = Device.accept({ deployment_id: p.deployment_id, dak: p.dak, epoch: p.authority_epoch, revision: 0, set: null, members: [], revoked: [] }, [], p.authority_set, p.authority_set_sig);
    if (r.error) return { status: 'refused', error: r.error };
    this.record = r.record;
    return { status: 'ok' };
  }
  authorityUpdate({ rotations = [], authority_set: text, authority_set_sig: sig }) {
    if (!this.record) return { status: 'refused', error: 'unauthenticated' };
    const r = Device.accept(this.record, rotations, text, sig);
    if (r.error) return { status: 'refused', error: r.error };
    if (r.duplicate) return { status: 'ok', duplicate: true };
    this.record = r.record;
    return { status: 'ok' };
  }
  /** Check 2 of a signed request: a current member, a revoked one, or one the device does not know. */
  check(managerId) { return !this.record ? 'unauthenticated' : this.record.members.some((m) => m.instance_id === managerId) ? 'accepted' : this.record.revoked.includes(managerId) ? 'issuer_revoked' : 'unknown_issuer'; }
  factoryReset() { this.record = null; }
  /** The firmware's section 5, in its order, after the rotations delivered with the set. */
  static accept(rec, rotations, text, sig) {
    let dak = rec.dak;
    let epoch = rec.epoch;
    if (rotations.length > PARAMS.authority_window) return { error: 'untrusted_authority_key' };
    for (const st of rotations) {
      let s;
      try { s = JSON.parse(st.rotation); } catch { return { error: 'untrusted_authority_key' }; }
      if (s.deployment_id !== rec.deployment_id) return { error: 'wrong_deployment' };
      if (s.from_epoch !== epoch || s.to_epoch !== epoch + 1 || !verifyDomain(b64Of(dak), DOMAINS.dakrot, st.rotation, st.sig)) return { error: 'untrusted_authority_key' };
      dak = s.new_public_key;
      epoch += 1;
    }
    if (!verifyDomain(b64Of(dak), DOMAINS.authset, text, sig)) return { error: 'bad_authority_signature' };
    let s;
    try { s = JSON.parse(text); } catch { return { error: 'bad_authority_set' }; }
    const hex = (x, n) => typeof x === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(x);
    const m = Array.isArray(s.members) ? s.members : null;
    const rv = Array.isArray(s.revoked) ? s.revoked : null;
    if (!m || !rv || m.length > PARAMS.authority_max_members || rv.length > PARAMS.authority_max_revoked || !Number.isInteger(s.authority_revision) || s.authority_revision < 1
      || !Number.isInteger(s.authority_epoch) || s.authority_epoch < 1 || s.authority_epoch > 2 ** 31
      || m.some((x) => !hex(x.instance_id, 32) || !hex(x.public_key, 64) || !Number.isInteger(x.admitted_revision) || x.admitted_revision > s.authority_revision || rv.includes(x.instance_id))
      || new Set(m.map((x) => x.instance_id.slice(0, 12))).size !== m.length || new Set(m.map((x) => x.public_key)).size !== m.length || rv.some((x) => !hex(x, 32))) return { error: 'bad_authority_set' };
    if (s.deployment_id !== rec.deployment_id) return { error: 'wrong_deployment' };
    if (s.authority_epoch !== epoch) return { error: 'untrusted_authority_key' };
    if (s.authority_revision < rec.revision) return { error: 'stale_revision' };
    if (s.authority_revision === rec.revision) return text === rec.set ? { duplicate: true } : { error: 'bad_authority_set' };
    for (const x of m) {
      const held = rec.members.find((y) => y.instance_id === x.instance_id);
      if (held ? x.admitted_revision < held.admitted_revision : x.admitted_revision <= rec.revision) return { error: 'bad_authority_set' };
    }
    return { record: { deployment_id: rec.deployment_id, dak, epoch, revision: s.authority_revision, set: text, members: clone(m), revoked: [...rv] } };
  }
}

class JFedWorld extends FedWorld {
  constructor(spec) { super(spec); this.downSet = new Set(); }
  linked(a, b) { return super.linked(a, b) && !this.downSet.has(a) && !this.downSet.has(b); }
}

export class JPeer {
  constructor(world, id, kind, opt = {}) {
    this.world = world;
    this.id = id;
    this.kind = kind;
    this.keyLabel = `ik:${id}`;
    this.fed = null;
    this.doc = null;
    this.rootLabel = null;
    this.serving = opt.serving ?? true;
    this.firstConverged = opt.serving ?? true;
    this.invites = new Map();
    this.pending = new Map();
    this.challenges = new Map();
    this.counters = { invite: 0, join: 0, challenge: 0 };
    this.codesSeen = [];
    this.helloLog = new Map();
    this.sessions = new Map();
    this.wiped = false;
    this.forged = null;
    this.report = null;
    /** The device authority this peer holds beside its catalogue: the set signed by the root, the statements kept for delivery and every manager id ever revoked. */
    this.auth = null;
  }
  get up() { return !this.world.fed.downSet.has(this.id) && !this.wiped; }
  now() { return this.world.fed.now; }
  /** The signer of the catalogue: holds the private key of the root the catalogue it holds names. */
  canSign() { return this.rootLabel !== null && this.doc !== null && pub(this.rootLabel) === this.doc.root_key; }
  isAdmin(user) { return this.fed !== null && this.fed.userAuthorized(user) && (this.fed.value('user', user)?.roles ?? []).includes('instance_admin'); }
  /** The check a peer makes before it invites, approves or recovers anything: serving, not isolated from every peer, and the actor an authorized administrator. */
  guard(admin) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (!this.serving) return { status: 503, code: 'not_converged' };
    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };
    if (!this.isAdmin(admin)) return { status: 403, code: 'not_admin' };
    return null;
  }

  // ---- inviting ----
  createInvitation({ admin, kind = 'local', ttl, signer = false }) {
    const g = this.guard(admin);
    if (g) return g;
    if (!FULL_KINDS.includes(kind)) return { status: 400, code: 'bad_kind' };
    const life = ttl ?? PARAMS.code_ttl_s;
    if (!Number.isInteger(life) || life < 1 || life > PARAMS.code_ttl_s) return { status: 400, code: 'ttl_too_long' };
    this.counters.invite += 1;
    const codeId = `inv-${this.id}-${this.counters.invite}`;
    const raw = sha(`code:${this.world.depId}:${codeId}`);
    let code = '';
    for (let i = 0; i < 12; i++) code += CODE_ALPHABET[parseInt(raw.slice(i * 2, i * 2 + 2), 16) % 32];
    code = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
    const rec = { code_id: codeId, digest: sha(`${codeId}:${code}`), kind, signer: signer === true, expires_at: this.now() + life, used: false, attempts: 0, cancelled: false, created_by: admin, min_catalogue_version: this.doc.version };
    this.invites.set(codeId, rec);
    return {
      status: 201, pairing_code: code,
      invitation: { contract: contractOf(), deployment_id: this.world.depId, code_id: codeId, inviting_instance: this.id, origin: `https://${this.id}.example.org`, kind, min_catalogue_version: rec.min_catalogue_version, expires_at: rec.expires_at },
    };
  }
  /** What an administrator sees of the invitations: never the code, which was shown once. */
  listInvitations(admin) {
    const g = this.guard(admin);
    if (g) return g;
    return { status: 200, shows_code: false, invitations: [...this.invites.values()].map((r) => ({ code_id: r.code_id, kind: r.kind, expires_at: r.expires_at, used: r.used, cancelled: r.cancelled, attempts: r.attempts, stores_code: 'code' in r })) };
  }
  cancelInvitation(codeId, admin) {
    const g = this.guard(admin);
    if (g) return g;
    const rec = this.invites.get(codeId);
    if (!rec) return { status: 404, code: 'unknown_code' };
    rec.cancelled = true;
    return { status: 200, cancelled: true };
  }

  // ---- what the existing peer proves ----
  /** Answers a new peer's hello with the catalogue and a signature of the instance key over the new peer's nonce. */
  serveHello(req) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    const seen = (this.helloLog.get(req.source ?? req.audience) ?? []).filter((t) => this.now() - t < 60);
    if (seen.length >= PARAMS.hello_per_min) { this.helloLog.set(req.source ?? req.audience, seen); return { status: 429, code: 'rate_limited' }; }
    this.helloLog.set(req.source ?? req.audience, [...seen, this.now()]);
    if (this.forged) return { status: 200, doc: clone(this.forged.doc), identity: { instance_id: this.id, signature: sign(this.forged.identity_label ?? this.keyLabel, { instance_id: this.id, audience: req.audience, nonce: req.nonce, deployment_id: req.deployment_id }) }, challenge: this.issueChallenge() };
    if (req.deployment_id !== this.world.depId) return { status: 403, code: 'foreign_deployment' };
    if (!this.doc) return { status: 0, code: 'unreachable' };
    return { status: 200, doc: clone(this.doc), identity: { instance_id: this.id, signature: sign(this.keyLabel, { instance_id: this.id, audience: req.audience, nonce: req.nonce, deployment_id: req.deployment_id }) }, challenge: this.issueChallenge() };
  }
  issueChallenge() {
    this.counters.challenge += 1;
    const c = `ch-${this.id}-${this.counters.challenge}`;
    this.challenges.set(c, { at: this.now(), used: false });
    return c;
  }

  // ---- what the new peer presents ----
  handlePresent(req) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (req.deployment_id !== this.world.depId) return { status: 403, code: 'foreign_deployment' };
    if (!this.serving) return { status: 503, code: 'not_converged' };
    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };
    const ch = this.challenges.get(req.challenge);
    if (!ch || ch.used || this.now() - ch.at > PARAMS.challenge_ttl_s) return { status: 401, code: 'stale_challenge' };
    ch.used = true;
    if (!FULL_KINDS.includes(req.kind)) return { status: 400, code: 'bad_kind' };
    let inv = null;
    if (req.via === 'package') {
      if ([...this.pending.values()].filter((p) => p.state === 'pending').length >= PARAMS.max_pending) return { status: 429, code: 'too_many_pending' };
    } else {
      if (req.inviting_instance !== this.id) return { status: 403, code: 'wrong_inviting_instance' };
      inv = this.invites.get(req.code_id);
      if (!inv) return { status: 404, code: 'unknown_code' };
      if (inv.cancelled) return { status: 410, code: 'code_revoked' };
      if (inv.used) return { status: 410, code: 'code_used' };
      if (inv.attempts >= PARAMS.code_attempts) return { status: 429, code: 'code_locked' };
      if (this.now() >= inv.expires_at) return { status: 410, code: 'code_expired' };
      const code = String(req.code ?? '').toUpperCase().replace(/[\s-]/g, '');
      if (!new RegExp(`^[${CODE_ALPHABET}]{12}$`).test(code)) return { status: 400, code: 'bad_code_format' };
      this.codesSeen.push(req.code);
      if (sha(`${inv.code_id}:${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`) !== inv.digest) {
        inv.attempts += 1;
        return { status: 403, code: 'wrong_code', attempts_left: Math.max(0, PARAMS.code_attempts - inv.attempts) };
      }
      if (inv.kind !== req.kind) return { status: 409, code: 'kind_mismatch' };
    }
    if (!INSTANCE_ID_PATTERN.test(String(req.instance_id ?? ''))) return { status: 400, code: 'bad_instance_id' };
    const known = new Set([...this.doc.endpoints.map((e) => e.instance_id), ...this.doc.revoked_instances, ...[...this.pending.values()].filter((p) => p.state === 'pending').map((p) => p.instance_id)]);
    if (known.has(req.instance_id)) return { status: 409, code: 'instance_id_taken' };
    if (this.doc.endpoints.some((e) => e.instance_key === req.instance_key)) return { status: 409, code: 'key_in_use' };
    if (this.auth.revocation_register.includes(this.world.managerIdOf(req.instance_key))) return { status: 409, code: 'key_in_use' };
    const { proof, code: _code, ...signed } = req;
    void _code;
    if (!verifySig(req.instance_key, signed, proof)) return { status: 401, code: 'bad_possession_proof' };
    if (inv) inv.used = true;
    this.counters.join += 1;
    const rec = { join_id: `join-${this.id}-${this.counters.join}`, instance_id: req.instance_id, kind: req.kind, instance_key: req.instance_key, code_id: inv?.code_id ?? null, via: req.via ?? 'code', signer: inv?.signer ?? false, presented_at: this.now(), fingerprint: fingerprintOf(req.instance_key), state: 'pending' };
    this.pending.set(rec.join_id, rec);
    return { status: 202, join_id: rec.join_id, state: 'pending', fingerprint: rec.fingerprint };
  }

  // ---- approving ----
  approve(joinId, admin, { signer, fingerprint } = {}) {
    const g = this.guard(admin);
    if (g) return g;
    const rec = this.pending.get(joinId);
    if (!rec || rec.state !== 'pending') return { status: 409, code: 'join_not_pending' };
    if (this.now() - rec.presented_at > PARAMS.approval_window_s) { rec.state = 'expired'; return { status: 410, code: 'approval_expired' }; }
    if (typeof fingerprint !== 'string' || fingerprint === '') return { status: 400, code: 'fingerprint_required' };
    if (normFingerprint(fingerprint) !== rec.fingerprint) { rec.state = 'rejected'; return { status: 403, code: 'fingerprint_mismatch' }; }
    if (!this.canSign()) return { status: 403, code: 'root_not_held' };
    if (this.doc.endpoints.length >= PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };
    const managerId = this.world.managerIdOf(rec.instance_key);
    if (JSON.parse(this.auth.authority_set).members.some((m) => m.instance_id.slice(0, 12) === managerId.slice(0, 12))) return { status: 409, code: 'manager_id_collision' };
    const isSigner = (signer ?? rec.signer) === true;
    const approval = { by: admin, at: this.now(), action: ACTIONS.approve, join_id: rec.join_id, signer: isSigner, fingerprint: rec.fingerprint };
    const r = this.fed.emit({ kind: 'peer', entity: rec.instance_id, data: { state: 'active', approval } });
    if (r.status !== 201) return r;
    rec.state = 'approved';
    rec.signer = isSigner;
    this.publish({ add: [{ id: rec.instance_id, kind: rec.kind }] });
    return { status: 200, catalogue_version: this.doc.version, signer: isSigner };
  }
  reject(joinId, admin) {
    const g = this.guard(admin);
    if (g) return g;
    const rec = this.pending.get(joinId);
    if (!rec || rec.state !== 'pending') return { status: 409, code: 'join_not_pending' };
    rec.state = 'rejected';
    return { status: 200, rejected: true };
  }
  /** Makes the next catalogue version: the endpoints with some added and some removed, the revoked list with some added, signed by the current root. */
  publish({ add = [], remove = [], removeEndpoints = [], revoke = [], rotate = null }) {
    const doc = this.doc;
    const before = this.rootLabel;
    let rootLabel = this.rootLabel;
    let chain = doc.root_chain;
    if (rotate) { chain = [...chain, link(this.rootLabel, rotate)]; rootLabel = rotate; }
    const keep = recordsOf(doc).filter((e) => !remove.includes(e.id) && !removeEndpoints.includes(e.endpoint));
    const next = buildCatalogue({ depId: doc.deployment_id, genesisLabel: this.world.genesisLabelOf(doc), rootLabel, chain, version: doc.version + 1, now: this.now(), endpoints: [...keep, ...add], revoked: [...doc.revoked_instances, ...revoke], recovery: doc.recovery });
    this.doc = next;
    if (rotate) this.rootLabel = rotate;
    this.auth = nextAuthority(this.world, this.auth, doc, next, { signer: rootLabel, rotatedFrom: rotate ? before : null, revoke, now: this.now() });
    this.applyDoc();
    return next;
  }
  applyDoc() {
    if (!this.fed) return;
    const add = {};
    for (const e of this.doc.endpoints) if (FULL_KINDS.includes(e.kind) && pub(`ik:${e.instance_id}`) === e.instance_key) add[e.instance_id] = `ik:${e.instance_id}`;
    const gone = Object.keys(this.fed.catalogue.keys).filter((k) => !(k in add) && !this.doc.revoked_instances.includes(k) && !this.fed.folded().peers.has(k));
    this.fed.setCatalogue({ version: this.doc.version, add, revoke: this.doc.revoked_instances, remove: gone });
  }
  /** Reads the catalogue another peer holds and takes it in only if it verifies against the root and version this peer holds. */
  refreshCatalogue(from) {
    const src = this.world.peers[from];
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (!src || !src.up || !this.world.fed.linked(this.id, from) || !src.doc) return { status: 0, code: 'unreachable' };
    const doc = clone(src.forged?.doc ?? src.doc);
    const before = this.doc.root_key;
    const ok = checkCatalogue(doc, { pinned: { deployment_id: this.world.depId, root_key: this.doc.root_key, version: this.doc.version, digests: { [this.doc.form]: docDigest(this.doc) } }, now: this.now() });
    if (!ok.ok) return { status: 409, code: 'catalogue_rejected', reason: ok.reason };
    this.doc = doc;
    // The set comes with the catalogue, from the same peer, and is taken only if the root of that catalogue signed it.
    if (src.auth && verifyDomain(doc.root_key, DOMAINS.authset, src.auth.authority_set, src.auth.authority_set_sig) && src.auth.authority_revision >= this.auth.authority_revision) this.auth = clone(src.auth);
    this.applyDoc();
    return { status: 200, version: doc.version, root_changed: doc.root_key !== before };
  }

  // ---- finishing a join, as the approving peer serves it ----
  serveJoin(instanceId) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    const rec = [...this.pending.values()].find((p) => p.instance_id === instanceId);
    if (!rec) return { status: 404, code: 'join_not_pending' };
    if (rec.state === 'pending') return this.now() - rec.presented_at > PARAMS.approval_window_s ? { status: 410, code: 'approval_expired' } : { status: 202, code: 'approval_required' };
    if (rec.state === 'rejected') return { status: 403, code: 'join_rejected' };
    if (rec.state === 'expired') return { status: 410, code: 'approval_expired' };
    return { status: 200, doc: clone(this.forged?.doc ?? this.doc), signer: rec.signer, auth: clone(this.auth) };
  }

  // ---- convergence and the root key ----
  pull(from) {
    if (!this.fed) return { status: 0, code: 'unreachable' };
    const r = this.fed.pull(from);
    if (r.status === 200 && r.converged && !this.firstConverged) { this.firstConverged = true; this.serving = true; }
    return r;
  }
  /** What this peer states about what it holds, signed by its instance key: the count it holds of each origin, with no gap below it. */
  vectorReport() {
    const origins = new Set([...Object.keys(this.fed.seen), ...Object.keys(this.fed.floor)]);
    const body = { instance_id: this.id, at: this.now(), vector: Object.fromEntries([...origins].sort().map((o) => [o, this.fed.have(o)])) };
    return { ...body, signature: sign(this.keyLabel, body) };
  }
  /** Gives the root private key, sealed to the instance key the catalogue lists, to a listed full peer that reports it holds everything this peer holds. */
  deliverRoot(toId, report) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (!this.canSign()) return { status: 403, code: 'root_not_held' };
    const ep = this.doc.endpoints.find((e) => e.instance_id === toId && FULL_KINDS.includes(e.kind));
    if (!ep || this.doc.revoked_instances.includes(toId)) return { status: 404, code: 'not_listed' };
    const { signature, ...body } = report ?? {};
    if (!report || !verifySig(ep.instance_key, body, signature) || report.instance_id !== toId) return { status: 403, code: 'bad_report' };
    if (this.now() - report.at > PARAMS.report_ttl_s) return { status: 409, code: 'report_stale' };
    for (const o of new Set([...Object.keys(this.fed.seen), ...Object.keys(this.fed.floor)])) if ((report.vector[o] ?? 0) < this.fed.have(o)) return { status: 409, code: 'not_converged' };
    const target = this.world.peers[toId];
    const opened = unseal(target.keyLabel, seal(ep.instance_key, this.rootLabel));
    target.rootLabel = opened;
    return { status: 200, delivered: true };
  }
  /** Replaces the root key by a new one: a link signed by the old root, and a new catalogue version signed by the new. */
  rotateRoot() {
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (!this.canSign()) return { status: 403, code: 'root_not_held' };
    if (this.doc.root_chain.length >= PARAMS.max_chain) return { status: 409, code: 'chain_full' };
    const next = `R${this.doc.root_chain.length + 1}`;
    const doc = this.publish({ rotate: next });
    return { status: 200, version: doc.version, chain_length: doc.root_chain.length };
  }

  // ---- retiring ----
  wasSigner(target) {
    const ev = this.fed.log.find((e) => e.kind === 'peer' && e.entity_id === target && e.data?.state === 'active');
    return ev?.data?.approval?.signer === true;
  }
  retire(target, confirmation) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (!confirmation) return { status: 400, code: 'confirmation_required' };
    const others = this.fed.activePeers().filter((i) => i !== target && !['retiring', 'retired'].includes(this.fed.registryState(i)));
    const remaining = others.map((i) => this.world.peers[i]).concat(target === this.id ? [] : [this]);
    if (!remaining.length) return { status: 409, code: 'no_remaining_peer' };
    if (this.wasSigner(target) && !remaining.some((p) => p.canSign())) return { status: 409, code: 'last_signer' };
    return this.fed.retire(target, confirmation);
  }
  /** Wipes this peer once it holds its own retirement, after signing the report that says so. Returns the report; the key goes with the wipe. */
  wipe() {
    if (!this.up) return { status: 0, code: 'unreachable' };
    const me = this.fed.folded().peers.get(this.id);
    const r = this.fed.wipe();
    if (!r.wiped) return r;
    const body = { instance_id: this.id, final_seq: me.data.final_seq, at: this.now() };
    const report = { ...body, signature: sign(this.keyLabel, body) };
    this.report = report;
    this.wiped = true;
    this.rootLabel = null;
    this.doc = null;
    this.auth = null;
    this.invites = new Map();
    this.pending = new Map();
    this.sessions = new Map();
    this.serving = false;
    return { wiped: true, report };
  }
  /** Takes the retired peer's instance out of the catalogue and revokes its key, as a signer. The root is replaced if the instance ever held it. */
  removeFromCatalogue(target, { report, owner } = {}) {
    if (!this.up) return { status: 0, code: 'unreachable' };
    if (!this.canSign()) return { status: 403, code: 'root_not_held' };
    const ep = this.doc.endpoints.find((e) => e.instance_id === target && FULL_KINDS.includes(e.kind));
    if (!ep) return { status: 404, code: 'not_listed' };
    let rotate = null;
    {
      const rec = this.fed.folded().peers.get(target);
      if (!rec || rec.data.state !== 'retired') return { status: 409, code: 'retire_not_complete' };
      if (owner) {
        if (!this.isAdmin(owner.by)) return { status: 403, code: 'not_admin' };
        if (owner.action !== ACTIONS.revoke) return { status: 400, code: 'confirmation_required' };
      } else {
        if (!report) return { status: 409, code: 'report_missing' };
        const { signature, ...body } = report;
        if (!verifySig(ep.instance_key, body, signature) || report.instance_id !== target || report.final_seq !== rec.data.final_seq) return { status: 403, code: 'bad_report' };
      }
      if (this.doc.root_chain.length >= PARAMS.max_chain) return { status: 409, code: 'chain_full' };
      rotate = `R${this.doc.root_chain.length + 1}`;
    }
    const before = this.doc.root_key;
    const doc = this.publish({ remove: [target], revoke: [target], rotate });
    return { status: 200, version: doc.version, rotated: doc.root_key !== before, revoked: doc.revoked_instances.includes(target) };
  }

  /**
   * Lists a Proxy address for a Local Backend of the Deployment, as the next catalogue version. A Proxy is not an instance: the
   * endpoint carries the Local Backend's own instance id and key, and only its origin differs.
   */
  registerProxy({ admin, instance, host }) {
    const g = this.guard(admin);
    if (g) return g;
    if (!this.canSign()) return { status: 403, code: 'root_not_held' };
    const own = this.doc.endpoints.find((e) => e.instance_id === instance && e.kind !== 'proxy');
    if (!own) return { status: 404, code: 'not_listed' };
    if (own.kind !== 'local') return { status: 409, code: 'proxy_needs_local' };
    if (this.doc.endpoints.length >= PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };
    const n = this.doc.endpoints.filter((e) => e.kind === 'proxy').length + 1;
    const doc = this.publish({ add: [{ id: instance, kind: 'proxy', endpoint: `ep-proxy-${instance}-${n}`, origin: `https://${host}` }] });
    return { status: 200, version: doc.version, endpoints: doc.endpoints.length };
  }
  /** Takes a Proxy address out of the catalogue. Nothing is retired and no key is revoked: the Local Backend is the same. */
  removeProxy({ admin, host }) {
    const g = this.guard(admin);
    if (g) return g;
    if (!this.canSign()) return { status: 403, code: 'root_not_held' };
    const ep = this.doc.endpoints.find((e) => e.kind === 'proxy' && e.origin === `https://${host}`);
    if (!ep) return { status: 404, code: 'not_listed' };
    const doc = this.publish({ removeEndpoints: [ep.id] });
    return { status: 200, version: doc.version, rotated: false, revoked: false };
  }

  // ---- devices: the set this peer holds, delivered by cable or as an update ----
  /** A first provisioning by cable carries the set as this peer holds it, already signed by the root: no signature is made for it, and any peer can do it. */
  provisionDevice(device) {
    if (!this.up || !this.auth) return { status: 0, code: 'unreachable' };
    const r = device.provision({ deployment_id: fwDeploymentId(this.doc.deployment_id), dak: hexOf(this.doc.root_key), authority_epoch: this.auth.authority_epoch, authority_set: this.auth.authority_set, authority_set_sig: this.auth.authority_set_sig });
    return { status: r.status === 'ok' ? 200 : 409, device_status: r.status, ...(r.error ? { device_error: r.error } : {}) };
  }
  /**
   * An authority update for a device that holds a record: the statements from the device's epoch to this peer's, then the set. It
   * needs no signature beyond the root's, so any peer can deliver it. A device more than 8 epochs behind, whose DAK is not one this
   * peer can continue, or that has never been provisioned needs the cable.
   */
  updateDevice(device) {
    if (!this.up || !this.auth) return { status: 0, code: 'unreachable' };
    const held = device.get();
    if (!held) return { status: 409, code: 'device_needs_cable' };
    if (held.deployment_id !== fwDeploymentId(this.doc.deployment_id)) return { status: 403, code: 'foreign_deployment' };
    const behind = this.auth.authority_epoch - held.epoch;
    const from = this.auth.statements.findIndex((x) => JSON.parse(x.rotation).from_epoch === held.epoch);
    const continues = behind === 0 ? held.dak === hexOf(this.doc.root_key) : behind > 0 && behind <= PARAMS.authority_window && from >= 0 && this.auth.statements[from].from_key === held.dak;
    if (!continues) return { status: 409, code: 'device_needs_cable', behind };
    const rotations = behind === 0 ? [] : this.auth.statements.slice(from);
    const r = device.authorityUpdate({ rotations: clone(rotations), authority_set: this.auth.authority_set, authority_set_sig: this.auth.authority_set_sig });
    return { status: r.status === 'ok' ? 200 : 409, statements_sent: rotations.length, device_status: r.status, ...(r.duplicate ? { duplicate: true } : {}), ...(r.error ? { device_error: r.error } : {}) };
  }

  /** What this peer's device authority says, for a case to read: the set it holds, whether the root of its catalogue signed it, and the statements it keeps. */
  authorityView() {
    if (!this.auth) return { held: false };
    const a = this.auth;
    const s = JSON.parse(a.authority_set);
    const names = (ids) => ids.map((id) => this.world.nameOfManager(id));
    let prev = null;
    const chainOk = a.statements.every((st) => {
      const t = JSON.parse(st.rotation);
      const ok = t.to_epoch === t.from_epoch + 1 && (prev === null || (t.from_epoch === prev.to_epoch && st.from_key === prev.new_public_key)) && verifyDomain(b64Of(st.from_key), DOMAINS.dakrot, st.rotation, st.sig) && t.deployment_id === s.deployment_id;
      prev = t;
      return ok;
    }) && (prev === null || (prev.to_epoch === a.authority_epoch && prev.new_public_key === hexOf(this.doc.root_key)));
    const { signature, ...body } = this.doc;
    void signature;
    return {
      held: true, epoch: s.authority_epoch, revision: s.authority_revision, members: names(s.members.map((m) => m.instance_id)).sort(),
      admitted: Object.fromEntries(s.members.map((m) => [this.world.nameOfManager(m.instance_id), m.admitted_revision])), revoked: names(s.revoked), revoked_count: s.revoked.length,
      register_count: a.revocation_register.length, statements_held: a.statements.length, statements_chain_ok: chainOk, chain_length: this.doc.root_chain.length, catalogue_version: this.doc.version,
      set_signed_by_root: verifyDomain(this.doc.root_key, DOMAINS.authset, a.authority_set, a.authority_set_sig),
      deployment_id_is_the_id: s.deployment_id === fwDeploymentId(this.doc.deployment_id),
      member_ids_from_keys: s.members.every((m) => m.instance_id === managerIdOf(b64Of(m.public_key)) && m.instance_id.slice(0, 16).toUpperCase() === fingerprintOf(b64Of(m.public_key)).replace(/-/g, '')),
      domains_disjoint: signedBytes(DOMAINS.authset, a.authority_set).startsWith(`${DOMAINS.authset}\u0000{`) && canon(body).startsWith('{') && a.statements.every((st) => signedBytes(DOMAINS.dakrot, st.rotation).startsWith(`${DOMAINS.dakrot}\u0000{`)) && Object.values(DOMAINS).every((d) => !d.startsWith('{')),
    };
  }

  // ---- sessions and grants of this instance only ----
  issueSession(user) { const t = `ses-${this.id}-${this.sessions.size + 1}`; this.sessions.set(t, user); return t; }
  checkSession(token) { return this.sessions.has(token) ? { status: 200, user: this.sessions.get(token) } : { status: 401, code: 'unknown_session' }; }
  /** A grant is accepted only from an instance the catalogue lists and has not revoked. */
  acceptGrant(grant) {
    if (!this.doc) return { status: 0, code: 'unreachable' };
    if (this.doc.revoked_instances.includes(grant.issuer)) return { status: 403, code: 'instance_revoked' };
    const ep = this.doc.endpoints.find((e) => e.instance_id === grant.issuer);
    if (!ep) return { status: 403, code: 'unknown_instance' };
    const { signature, ...body } = grant;
    if (!verifySig(ep.instance_key, body, signature)) return { status: 401, code: 'bad_possession_proof' };
    return { status: 200, accepted: true };
  }
  signGrant(audience, user) { const b = { issuer: this.id, audience, user, at: this.now() }; return { ...b, signature: sign(this.keyLabel, b) }; }
  signIn(user) {
    if (!this.serving) return { status: 503, code: 'not_converged' };
    return this.fed.authz('sign_in', user);
  }
  emit(spec) { return this.serving ? this.fed.emit(spec) : { status: 503, code: 'not_converged' }; }
}

/** A new instance on its way into a Deployment, as seen from itself. */
export class Joiner {
  constructor(world, { id, kind = 'local' }) {
    this.world = world;
    this.id = id;
    this.kind = kind;
    this.keyLabel = `ik:${id}`;
    this.verified = null;
    this.peer = null;
    this.codeSentTo = [];
    this.nonceN = 0;
    this.invitation = null;
    this.rootLabel = null;
  }
  /** What the new peer shows on its own screen, for the administrator to read: the fingerprint of the key it asks to be listed under. */
  fingerprint() { return fingerprintOf(pub(this.keyLabel)); }
  /** Opens a conversation with an instance and checks what it proves before anything is given to it. */
  hello(invitation, peerId, opt = {}) {
    const target = this.world.peers[peerId];
    if (!target || !target.up) return { status: 0, code: 'unreachable' };
    this.invitation = invitation;
    this.nonceN += 1;
    const nonce = `jn-${this.id}-${this.nonceN}`;
    const r = target.serveHello({ deployment_id: invitation.deployment_id, nonce, audience: this.id, source: opt.source ?? this.id });
    if (r.status !== 200) return r;
    const ok = checkCatalogue(r.doc, { pinned: null, invitation: { deployment_id: invitation.deployment_id }, now: this.world.fed.now });
    if (!ok.ok) return { status: 0, code: 'catalogue_rejected', reason: ok.reason };
    if (!recoveryMarkerOk(r.doc)) return { status: 0, code: 'catalogue_rejected', reason: 'bad_recovery_marker' };
    if (r.doc.version < invitation.min_catalogue_version) return { status: 0, code: 'catalogue_stale' };
    const inviting = invitation.inviting_instance ?? peerId;
    if (!opt.unchecked) {
      const ep = r.doc.endpoints.find((e) => e.instance_id === inviting);
      if (!ep) return { status: 0, code: 'identity_unproven', reason: 'not_listed' };
      if (peerId !== inviting) return { status: 0, code: 'wrong_inviting_instance' };
      if (r.identity.instance_id !== inviting || !verifySig(ep.instance_key, { instance_id: inviting, audience: this.id, nonce, deployment_id: invitation.deployment_id }, r.identity.signature)) return { status: 0, code: 'identity_unproven', reason: 'bad_answer' };
    }
    this.verified = { peer: peerId, version: r.doc.version, challenge: r.challenge, doc: r.doc };
    return { status: 200, verified: true, catalogue_version: r.doc.version, deployment_id: r.doc.deployment_id };
  }
  /** Sends the code, and the key it asks to be admitted with, signed by that key. Nothing is sent before hello verified the other side. */
  present({ code, opt = {} }) {
    if (!this.verified && !opt.skip_verify) return { status: 0, code: 'verify_first' };
    const peerId = this.verified?.peer ?? opt.to;
    const target = this.world.peers[peerId];
    if (!target) return { status: 0, code: 'unreachable' };
    const payload = {
      deployment_id: opt.deployment_id ?? this.invitation.deployment_id, code_id: opt.code_id ?? this.invitation.code_id ?? null, inviting_instance: this.invitation.inviting_instance ?? null, instance_id: opt.instance_id ?? this.id, kind: opt.kind ?? this.kind,
      instance_key: opt.instance_key ?? pub(this.keyLabel), challenge: opt.challenge ?? this.verified?.challenge, ...(this.invitation.via ? { via: this.invitation.via } : {}),
    };
    const req = { ...payload, code, proof: sign(opt.proof_label ?? this.keyLabel, payload) };
    this.codeSentTo.push(peerId);
    return target.handlePresent(req);
  }
  /** Asks the approving peer for the decision; on approval verifies the catalogue that lists this instance, and starts as a peer that has not converged. */
  complete(approverId) {
    const target = this.world.peers[approverId];
    if (!target || !target.up) return { status: 0, code: 'unreachable' };
    const r = target.serveJoin(this.id);
    if (r.status !== 200) return r;
    const ok = checkCatalogue(r.doc, { pinned: null, invitation: { deployment_id: this.invitation.deployment_id }, now: this.world.fed.now });
    if (!ok.ok) return { status: 0, code: 'catalogue_rejected', reason: ok.reason };
    const ep = r.doc.endpoints.find((e) => e.instance_id === this.id);
    if (!ep || ep.instance_key !== pub(this.keyLabel)) return { status: 0, code: 'not_listed' };
    const peer = new JPeer(this.world, this.id, this.kind, { serving: false });
    peer.doc = r.doc;
    peer.auth = clone(r.auth);
    this.world.peers[this.id] = peer;
    this.world.attachFed(peer, r.doc, approverId);
    this.peer = peer;
    return { status: 200, state: 'joining', catalogue_version: r.doc.version, signer: r.signer };
  }
}

export class JoinWorld {
  constructor(spec) {
    this.spec = spec;
    this.genesisLabel = spec.genesis ?? 'G';
    this.depId = deploymentIdOf(pub(this.genesisLabel));
    const fullSpec = Object.fromEntries(Object.entries(spec.peers).filter(([, p]) => FULL_KINDS.includes(p.kind)).map(([id]) => [id, { key: `ik:${id}` }]));
    this.fed = new JFedWorld({ deployment: this.depId, peers: fullSpec, links: spec.links ?? [] });
    this.peers = {};
    this.owner = { recovery_key: spec.owner?.recovery_key ?? 'G', passphrase: spec.owner?.passphrase ?? 'owner-passphrase', backups: {} };
    this.joiners = {};
    this.devices = {};
    this.vars = {};
    /** Instance keys a case has ground so that their manager id begins as another's does (the harness's stand-in for 2^48 work). */
    this.grind = new Map();
    /** The X25519 public keys of the Ed25519 keys this world knows, as the birational map would give them; the stand-in publishes a table. */
    this.recipients = new Map([this.genesisLabel, 'G-other'].map((l) => [pub(l), montgomeryOf(l)]));
    this.seals = 0;
    const rootLabel = spec.root ?? 'R1';
    const chain = [link(this.genesisLabel, rootLabel)];
    const proxies = (spec.proxies ?? []).map((x, n) => ({ id: x.for, kind: 'proxy', endpoint: `ep-proxy-${x.for}-${n + 1}`, origin: `https://${x.host}` }));
    const doc = buildCatalogue({ depId: this.depId, genesisLabel: this.genesisLabel, rootLabel, chain, version: 1, now: 0, endpoints: [...Object.entries(spec.peers).map(([id, p]) => ({ id, kind: p.kind })), ...proxies], revoked: spec.revoked ?? [] });
    const auth = signedAuthority({ signer: rootLabel, doc, epoch: 1, members: membersFor(doc, [], (k) => this.managerIdOf(k), 1), register: (spec.revoked ?? []).map((id) => this.managerIdOf(pub(`ik:${id}`))), statements: [], now: 0 });
    for (const [id, p] of Object.entries(spec.peers)) {
      const jp = new JPeer(this, id, p.kind);
      jp.doc = clone(doc);
      jp.auth = clone(auth);
      jp.fed = this.fed.peers[id];
      jp.applyDoc();
      if (p.signer !== false) jp.rootLabel = rootLabel;
      this.peers[id] = jp;
    }
    const first = Object.values(this.peers)[0];
    for (const [id, p] of Object.entries(spec.peers)) first.fed.emit({ kind: 'peer', entity: id, data: { state: 'active', approval: { by: 'creation', at: 0, action: ACTIONS.create, signer: p.signer !== false } } });
    for (const admin of spec.admins ?? []) first.fed.emit({ kind: 'user', entity: admin, data: { roles: ['instance_admin'] } });
    for (const u of spec.users ?? []) first.fed.emit({ kind: 'user', entity: u.id, data: { roles: u.roles ?? ['device_user'] } });
    this.sync();
  }
  get now() { return this.fed.now; }
  genesisLabelOf() { return this.genesisLabel; }
  /** The manager id of an instance key, unless the case ground the key to collide. */
  managerIdOf(key) { return this.grind.get(key) ?? managerIdOf(key); }
  /** The instance id a manager id stands for, among the instances this world has seen; for reading a case, not for any check. */
  nameOfManager(id) {
    const names = [...Object.keys(this.peers), ...Object.keys(this.joiners), ...(this.spec.revoked ?? [])];
    return names.find((n) => this.managerIdOf(pub(`ik:${n}`)) === id) ?? id;
  }
  /** Seals a root's private key to an Ed25519 key's X25519 form, as a peer does for a backup. */
  sealRootTo(recipientKey, rootLabel, epoch) {
    this.seals += 1;
    return sealRoot({ deploymentId: this.depId, epoch, rootLabel, recipient: this.recipients.get(recipientKey), nonceSource: `${this.depId}:${this.seals}` });
  }
  /** The label of the private root key of a catalogue, as a test harness that made every key can tell. */
  rootLabelFor(doc) {
    const names = [this.spec.root ?? 'R1', ...Array.from({ length: 20 }, (_, k) => `R${k + 2}`), ...Array.from({ length: 20 }, (_, k) => `RC${k + 1}`)];
    return names.find((n) => pub(n) === doc.root_key);
  }
  advance(s) { this.fed.advance(s); }
  /** Creates the federation peer of a joiner whose join was approved, with the catalogue it was given, linked to the approving peer. */
  attachFed(peer, doc, approverId) {
    const fp = new FedPeer(peer.id, this.fed, { key: peer.keyLabel });
    this.fed.peers[peer.id] = fp;
    peer.fed = fp;
    peer.applyDoc();
    this.fed.heal(peer.id, approverId);
  }
  /** One round: every serving peer reads, in turn, every peer it has a link to. */
  sync() {
    const ids = Object.keys(this.peers).filter((i) => this.peers[i].fed).sort();
    let applied = 0;
    for (const a of ids) for (const b of ids) if (a !== b) applied += this.peers[a].pull(b).applied ?? 0;
    return { applied };
  }
  /** Makes a document that claims to be this Deployment's catalogue but is not, to be served by one peer. */
  forge(kind, base) {
    const doc = clone(base);
    const body = strip(doc);
    switch (kind) {
      case 'other_deployment': {
        const g = 'G-other';
        const root = 'R-other';
        return { doc: buildCatalogue({ depId: deploymentIdOf(pub(g)), genesisLabel: g, rootLabel: root, chain: [link(g, root)], version: base.version + 5, now: this.now, endpoints: recordsOf(base) }), identity_label: null };
      }
      case 'right_id_wrong_genesis': {
        const g = 'G-other';
        const root = 'R-other';
        return { doc: buildCatalogue({ depId: this.depId, genesisLabel: g, rootLabel: root, chain: [link(g, root)], version: base.version + 5, now: this.now, endpoints: recordsOf(base) }), identity_label: null };
      }
      case 'bad_signature': { const b = { ...body, version: body.version + 5 }; return { doc: { ...b, signature: sign('R-thief', b) }, identity_label: null }; }
      case 'tampered_endpoint': { const d = clone(doc); d.endpoints[0].instance_key = pub('ik:thief'); return { doc: d, identity_label: 'ik:thief' }; }
      case 'chain_broken': { const b = { ...body, root_chain: [link('G-other', this.spec.root ?? 'R1')] }; return { doc: { ...b, signature: sign(this.spec.root ?? 'R1', b) }, identity_label: null }; }
      case 'stale': { const b = { ...body, version: 0 }; return { doc: { ...b, signature: sign(this.spec.root ?? 'R1', b) }, identity_label: null }; }
      case 'expired': { const b = { ...body, issued_at: 0, expires_at: 1 }; return { doc: { ...b, signature: sign(this.spec.root ?? 'R1', b) }, identity_label: null }; }
      case 'old_root': { const r1 = this.spec.root ?? 'R1'; const b = { ...body, version: body.version + 5, root_key: pub(r1), root_chain: [link(this.genesisLabel, r1)] }; return { doc: { ...b, signature: sign(r1, b) }, identity_label: null }; }
      case 'bad_marker': { const b = { ...body, recovery: { at: 1, record: { root_key: body.root_key, version: body.version, signature: 'sig:x' } } }; return { doc: { ...b, signature: sign(this.rootLabelFor(doc), b) }, identity_label: null }; }
      case 'newer_old': { const r1 = this.rootLabelFor(doc); const b = { ...body, version: 5000000 }; return { doc: { ...b, signature: sign(r1, b) }, identity_label: null }; }
      case 'wrong_identity': return { doc: clone(base), identity_label: 'ik:thief' };
      default: throw new Error(`unknown forgery ${kind}`);
    }
  }

  // ---- the owner's side: backups, the recovery key and cold recovery ----
  /** An export of one peer's state: the compacted log and its vector, the catalogue it holds and the instances it lists. No key, no session, no credential value. */
  backup(peerId, name) {
    const p = this.peers[peerId];
    if (!p.up || !p.fed) return { status: 0, code: 'unreachable' };
    // A backup carries the current root, sealed to the recovery key: only a peer that holds that root can make one.
    if (!p.canSign()) return { status: 403, code: 'root_not_held' };
    const origins = new Set([...Object.keys(p.fed.seen), ...Object.keys(p.fed.floor)]);
    const body = {
      contract: contractOf(), deployment_id: this.depId, taken_at: this.now, taken_from: peerId, catalogue: clone(p.doc),
      entries: clone(p.fed.compacted()), vector: Object.fromEntries([...origins].sort().map((o) => [o, p.fed.have(o)])),
      device_authority: clone(p.auth), sealed_root: this.sealRootTo(p.doc.genesis_key, p.rootLabel, p.auth.authority_epoch),
    };
    const digest = sha(canon(body));
    this.owner.backups[name] = { ...body, digest, sealed_with: 'passphrase' };
    return { status: 200, entries: body.entries.length, digest, has_secret_field: hasSecretName(body), has_sealed_root: true, sealed_epoch: body.sealed_root.authority_epoch };
  }
  /**
   * Cold recovery on a new host: only with the recovery key (the genesis private key), while no peer of the Deployment answers, with
   * the passphrase of the one holder. It makes a new instance, a new root that the genesis key links to, and a catalogue that
   * lists that instance alone; it restores what the backup holds, retires the old instances and revokes the credentials it restored.
   */
  recover(spec) {
    const { host, kind = 'local', deployment_id: asked, key, backup: bk, holder = 'owner', passphrase, known = [], floor } = spec;
    if (key === null || key === undefined) return { status: 403, code: 'recovery_key_required' };
    if (passphrase !== this.owner.passphrase) return { status: 403, code: 'recovery_passphrase_wrong' };
    const depId = asked ?? (bk ? this.owner.backups[bk]?.deployment_id : undefined);
    if (deploymentIdOf(pub(key)) !== depId) return { status: 403, code: 'recovery_key_wrong' };
    const backup = bk ? this.owner.backups[bk] : null;
    if (bk && !backup) return { status: 404, code: 'recovery_backup_foreign' };
    if (backup) {
      if (backup.deployment_id !== depId) return { status: 403, code: 'recovery_backup_foreign' };
      const { digest, sealed_with: _s, ...body } = backup;
      void _s;
      if (sha(canon(body)) !== digest) return { status: 409, code: 'backup_tampered' };
    }
    // The old root opens only with the recovery key, and only to sign the devices' rotation to the new root; it is then dropped.
    const oldRoot = backup ? openRoot(backup.sealed_root, key) : null;
    if (backup && (!oldRoot || backup.sealed_root.authority_epoch !== backup.device_authority.authority_epoch || backup.sealed_root.root_key !== backup.catalogue.root_key)) return { status: 403, code: 'sealed_root_invalid' };
    const survivors = [...new Set([...(backup ? instancesOf(backup.catalogue).map((e) => e.id) : []), ...known])].filter((i) => this.peers[i]?.up);
    if (survivors.length) return { status: 409, code: 'recovery_not_needed', answering: survivors };
    const oldIds = backup ? [...instancesOf(backup.catalogue).map((e) => e.id), ...backup.catalogue.revoked_instances] : known;
    if (oldIds.includes(host) || !INSTANCE_ID_PATTERN.test(host)) return { status: 409, code: 'instance_id_taken' };
    const rootLabel = `RC${Object.keys(this.peers).length + 1}`;
    const fresh = [link(key, rootLabel)];
    const version = Math.max((backup?.catalogue.version ?? 0) + PARAMS.recovery_version_step, floor ?? 0);
    const record = { root_key: pub(rootLabel), version, signature: sign(key, { deployment_id: depId, root_key: pub(rootLabel), version, at: this.now }) };
    const doc = buildCatalogue({ depId, genesisLabel: key, rootLabel, chain: fresh, version, now: this.now, endpoints: [{ id: host, kind }], revoked: [...new Set(oldIds)], recovery: { at: this.now, record } });
    const jp = new JPeer(this, host, kind, { serving: true });
    jp.doc = doc;
    jp.rootLabel = rootLabel;
    jp.auth = this.recoveredAuthority({ backup, oldRoot, rootLabel, doc });
    const fp = new FedPeer(host, this.fed, { key: jp.keyLabel });
    this.fed.peers[host] = fp;
    jp.fed = fp;
    this.peers[host] = jp;
    for (const o of new Set(oldIds)) fp.catalogue.keys[o] = `ik:${o}`;
    fp.catalogue.keys[host] = jp.keyLabel;
    for (const o of new Set(oldIds)) fp.catalogue.revoked.add(o);
    let restored = 0;
    if (backup) for (const e of backup.entries) if (['applied', 'held'].includes(fp.accept(clone(e)))) restored += 1;
    if (backup) for (const [o, n] of Object.entries(backup.vector)) fp.floor[o] = Math.max(fp.floor[o] ?? 0, n);
    const by = holder;
    const retired = [];
    for (const o of backup ? instancesOf(backup.catalogue).filter((e) => FULL_KINDS.includes(e.kind)).map((e) => e.id) : []) {
      const finalSeq = backup.vector[o] ?? 0;
      const r = fp.emit({ kind: 'peer', entity: o, data: { state: 'retired', final_seq: finalSeq, confirmation: { by, at: this.now, action: CONFIRMATION_ACTION }, acked_by: host, acked_seq: finalSeq } });
      if (r.status === 201) retired.push(o);
    }
    let revokedCredentials = 0;
    for (const [k, v] of [...fp.folded().state]) {
      if (k.startsWith('credential/') && !v.deleted && v.event.data?.state === 'active') {
        const r = fp.emit({ kind: 'credential', entity: v.event.entity_id, data: { ...v.event.data, state: 'revoked' } });
        if (r.status === 201) revokedCredentials += 1;
      }
    }
    fp.emit({ kind: 'peer', entity: host, data: { state: 'active', approval: { by, at: this.now, action: ACTIONS.recover, signer: true } } });
    return { status: 200, deployment_id: depId, same_deployment: true, catalogue_version: version, root_chain_length: doc.root_chain.length, restored_entries: restored, retired_instances: retired.sort(), revoked_credentials: revokedCredentials, instances: [host], backup_used: Boolean(backup), devices_movable: Boolean(oldRoot), authority_epoch: jp.auth.authority_epoch };
  }
  /**
   * The device authority of a recovered Deployment. From a backup: the old root, opened from the backup, signs one statement to
   * the new root at the next epoch, kept with the backup's statements; the set lists the new instance alone and revokes every
   * manager the backup's catalogue lists. From the key alone there is no old root, so no statement: a set at epoch 1 that no
   * enrolled device will take.
   */
  recoveredAuthority({ backup, oldRoot, rootLabel, doc }) {
    const members = membersFor(doc, [], (k) => this.managerIdOf(k), doc.version);
    if (!backup) return signedAuthority({ signer: rootLabel, doc, epoch: 1, members, register: [], statements: [], now: this.now });
    const old = backup.device_authority;
    const fresh = backup.catalogue.endpoints.filter((e) => e.kind !== 'proxy').map((e) => this.managerIdOf(e.instance_key)).filter((m, i, a) => a.indexOf(m) === i && !old.revocation_register.includes(m));
    const statements = [...old.statements, rotationOf(oldRoot, rootLabel, fwDeploymentId(doc.deployment_id), old.authority_epoch, this.now)].slice(-PARAMS.authority_window);
    return signedAuthority({ signer: rootLabel, doc, epoch: old.authority_epoch + 1, members, register: [...old.revocation_register, ...fresh], statements, now: this.now });
  }
}

// ---- the continuity package of a Companion: the carrier of what a new instance needs to find and verify the Deployment ----
/** Seals a package with a passphrase. It holds the Deployment's public identity and where to find it; no private key, no database, no credential of any Backend. */
export function makePackage({ doc, passphrase, id, now, endpoints }) {
  const body = {
    contract: contractOf(), package_id: id, deployment_id: doc.deployment_id, catalogue_version: doc.version, genesis_key: doc.genesis_key, root_key: doc.root_key, root_chain: clone(doc.root_chain),
    rendezvous: endpoints, created_at: now, expires_at: now + PARAMS.package_ttl_s,
  };
  return { sealed: true, kdf: 'passphrase', check: sha(`${passphrase}:${id}`).slice(0, 16), digest: sha(canon(body)), body: clone(body) };
}
export function openPackage(pkg, passphrase, now) {
  if (sha(`${passphrase}:${pkg.body.package_id}`).slice(0, 16) !== pkg.check) return { status: 403, code: 'package_passphrase' };
  if (sha(canon(pkg.body)) !== pkg.digest) return { status: 409, code: 'package_tampered' };
  if (now >= pkg.body.expires_at) return { status: 410, code: 'package_expired' };
  return { status: 200, package: clone(pkg.body) };
}
/** The invitation a new instance builds from an opened package: no code, no inviting instance. Approval is then the only authority. */
export const invitationFromPackage = (p) => ({ contract: contractOf(), deployment_id: p.deployment_id, code_id: null, inviting_instance: null, via: 'package', package_id: p.package_id, min_catalogue_version: p.catalogue_version, kind: null });
