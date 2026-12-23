// Reference model of the identity custody contract (contracts/identity-custody/v1): a synthetic world of full peers, Companions
// and accounts, with a clock the cases move and federation links that are up or cut. It is a model of the written rules, not an
// implementation: keys, seals, wraps and signatures are stand-ins, never real cryptography. A private key is a string that starts
// with PRIVATE_MARK, so the validator can search every answer, log, audit entry, event, record, status view and backup for one
// after every step (ic-no-other-use, ic-audit-no-material).
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0.0-draft.1';
export const CONTRACT = `mecon-identity-custody/${CONTRACT_VERSION}`;
export const SUITE = 'hpke-base-x25519-hkdfsha256-chacha20poly1305';
export const PRIVATE_MARK = 'PRIV~';
export const DAY_S = 86400;
export const STATES = ['pending', 'held', 'suspended', 'unavailable', 'ended'];
export const USES = ['decrypt', 'send'];
export const ENDED_BY = ['unassign', 'remove', 'revoke', 'report_lost', 'system_unassign'];
// The order of ic-export-accept. A redelivery of an export already accepted is answered before replayed_nonce (ic-export-replay).
export const EXPORT_REFUSALS = ['malformed', 'foreign_deployment', 'wrong_recipient', 'unknown_device', 'device_revoked', 'bad_signature', 'unknown_job', 'stale_assignment', 'replayed_nonce', 'custody_unavailable', 'seal_failed', 'key_mismatch', 'custody_exists'];
export const USE_REFUSALS = ['identity_ended', 'custody_suspended', 'send_not_allowed', 'not_assigned_user', 'custody_unavailable'];
export const REFUSALS = [...new Set([...EXPORT_REFUSALS, ...USE_REFUSALS])];

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const b64 = (label, bytes) => { let out = Buffer.alloc(0); let i = 0; while (out.length < bytes) out = Buffer.concat([out, createHash('sha256').update(`${label}:${i++}`).digest()]); return out.subarray(0, bytes).toString('base64url'); };
export const fingerprint = (s) => `sha256:${sha(s)}`;
export const instanceKeyOf = (peerId) => b64(`instance:${peerId}`, 32);
export const DEPLOYMENT_ID = `dep_${sha('deployment').slice(0, 32)}`;
const FOREIGN_DEPLOYMENT_ID = `dep_${sha('another deployment').slice(0, 32)}`;
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x));
/** The stand-in public key of a private key: deterministic, and never containing the private key's text. */
export const publicOf = (priv) => b64(`public:${sha(priv.material)}`, 32);
const signWith = (nodeKey, payload) => b64(`sig:${nodeKey}:${sha(canon(payload))}`, 64);
const infoOf = (publicKey, instanceId) => `mecon-identity-custody/1|${DEPLOYMENT_ID}|${publicKey}|${instanceId}`;
const unsigned = (x) => { const { signature, ...rest } = x; return rest; };

/** One Companion: its node key, its revocation, which peer holds its connection and the identities it made, by assignment. */
class Device {
  constructor({ id, holder, enrolled = true }) {
    Object.assign(this, { id, holder, enrolled, revoked: false, nodeKey: `node:${id}`, made: new Map(), seq: 0, lastStamp: null });
  }
}

/** One full peer of the Deployment. */
export class Peer {
  constructor(world, id) {
    this.world = world;
    this.id = id;
    this.instanceKey = instanceKeyOf(id);
    this.kek = { gen: 1, usable: true };
    this.retainedGens = new Set();
    this.destroyedGens = new Set();
    this.records = new Map(); // identity_id -> record
    this.vault = new Map(); // identity_id -> { gen, wrap }
    this.assignments = new Map(); // device_id -> { event_id, lamport, user_id, identity_id }
    this.jobs = new Map(); // job_id -> { device_id, assignment }
    this.nonces = new Map(); // device_id -> Set
    this.accepted = new Map(); // canon(export) -> answer
    this.events = [];
    this.seen = new Set();
    this.log = [];
    this.audit = [];
    this.uses = new Map();
    this.opened = 0; // how many seals this peer opened; a peer with no usable KEK must open none (ic-export-accept)
    this.retiring = false;
    this.wiped = false;
    this.seq = 0;
  }

  get kekGen() { return `kek-${this.kek.gen}`; }
  note(kind, fields = {}) { this.audit.push({ kind, at: this.world.now, instance_id: this.id, actor: fields.actor ?? 'system', ...fields }); }
  emit(kind, entityId, op, data) {
    this.seq += 1;
    const ev = { id: `${this.id}:${this.seq}`, origin: this.id, lamport: this.world.tick(), kind, entity_id: entityId, op, data };
    this.events.push(ev);
    this.seen.add(ev.id);
    return ev;
  }
  wrap(identityId, priv) {
    // The wrap stands in for an authenticated cipher under the KEK, bound to the identity and the instance (ic-at-rest).
    const wrap = `wrap:${this.kekGen}:${sha(`${this.id}|${identityId}|${priv.material}`).slice(0, 32)}`;
    this.world.wraps.set(wrap, priv);
    this.vault.set(identityId, { gen: this.kekGen, wrap });
  }
  unwrap(identityId) {
    const v = this.vault.get(identityId);
    if (!v || !this.kek.usable) return null;
    if (v.gen !== this.kekGen && !this.retainedGens.has(v.gen)) return null;
    return this.world.wraps.get(v.wrap) ?? null;
  }
  open(sealed, publicKey) {
    this.opened += 1;
    return this.world.openSeal(sealed, this.instanceKey, infoOf(publicKey, this.id));
  }

  /** The identity job of an assignment made at this peer, which holds the device's connection. */
  assign({ device, user, maySend = true, by = 'usr_owner' }) {
    const d = this.world.devices[device];
    const lamport = this.world.tick();
    this.seq += 1;
    const assignment = { event_id: `${this.id}:${this.seq}`, lamport };
    const identityId = `idn_${device}_${String(lamport).padStart(4, '0')}`;
    const put = { device_id: device, user_id: user, assignment, identity_id: identityId, may_send: maySend };
    this.applyAssignment(put);
    this.events.push({ id: assignment.event_id, origin: this.id, lamport, kind: 'assignment', entity_id: device, op: 'put', data: put });
    this.seen.add(assignment.event_id);
    const jobId = `job-${this.world.nextJob()}`;
    this.jobs.set(jobId, { device_id: device, assignment });
    d.lastStamp = assignment;
    return { identity_id: identityId, state: 'pending', job_id: jobId, recipient: this.id, by };
  }

  applyAssignment(put) {
    const cur = this.assignments.get(put.device_id);
    if (cur && cur.assignment.lamport >= put.assignment.lamport) return false;
    if (cur?.identity_id && cur.user_id !== null) this.endIdentity(cur.identity_id, put.ended_by ?? 'unassign', put.actor ?? 'system');
    this.assignments.set(put.device_id, put);
    if (put.user_id !== null && !this.records.has(put.identity_id)) {
      this.records.set(put.identity_id, { kind: 'custody_record', identity_id: put.identity_id, identity_public_key: null, device_id: put.device_id, user_id: put.user_id, assignment: put.assignment, may_send: put.may_send, state: 'pending', custodians: [], state_changed_at: this.world.now });
    }
    return true;
  }

  endIdentity(identityId, endedBy, actor) {
    const r = this.records.get(identityId);
    if (!r || r.state === 'ended') return;
    this.vault.delete(identityId); // destroyed in the transaction that records the end (ic-end)
    Object.assign(r, { state: 'ended', custodians: [], state_changed_at: this.world.now });
    this.note('custody_ended', { identity_id: identityId, device_id: r.device_id, ended_by: endedBy, actor });
  }

  /** ic-export-accept: every check that needs no private material, then the KEK, and only then the seal. */
  acceptExport(x) {
    const refuse = (code) => {
      this.note('export_refused', { device_id: typeof x?.device_id === 'string' ? x.device_id : 'unknown', code, ...(typeof x?.job_id === 'string' && /^job-[0-9]+$/.test(x.job_id) ? { job_id: x.job_id } : {}) });
      this.log.push(`export refused ${code}`);
      return { refused: code };
    };
    const shapeOk = x && typeof x === 'object' && x.contract === CONTRACT && typeof x.deployment_id === 'string' && typeof x.device_id === 'string' && typeof x.job_id === 'string' && x.assignment && typeof x.identity_public_key === 'string' && x.recipient && x.sealed_key?.suite === SUITE && typeof x.nonce === 'string' && typeof x.signature === 'string' && !('private_key' in x);
    if (!shapeOk) return refuse('malformed');
    if (x.deployment_id !== DEPLOYMENT_ID) return refuse('foreign_deployment');
    if (x.recipient.instance_id !== this.id || x.recipient.instance_key_fingerprint !== fingerprint(this.instanceKey)) return refuse('wrong_recipient');
    const d = this.world.devices[x.device_id];
    if (!d || !d.enrolled) return refuse('unknown_device');
    if (d.revoked) return refuse('device_revoked');
    if (x.signature !== signWith(d.nodeKey, unsigned(x))) return refuse('bad_signature');
    const job = this.jobs.get(x.job_id);
    if (!job || job.device_id !== x.device_id) return refuse('unknown_job');
    const cur = this.assignments.get(x.device_id);
    if (!cur || cur.user_id === null || canon(cur.assignment) !== canon(x.assignment) || canon(job.assignment) !== canon(x.assignment)) return refuse('stale_assignment');
    const again = this.accepted.get(canon(x));
    if (again) { this.log.push('export delivered again'); return again; } // ic-export-replay
    const seen = this.nonces.get(x.device_id) ?? new Set();
    if (seen.has(x.nonce)) return refuse('replayed_nonce');
    if (!this.kek.usable) return refuse('custody_unavailable');
    const priv = this.open(x.sealed_key, x.identity_public_key);
    if (!priv) return refuse('seal_failed');
    if (priv.length !== 64 || !priv.clamped || publicOf(priv) !== x.identity_public_key) return refuse('key_mismatch');
    const r = this.records.get(cur.identity_id);
    if (r.identity_public_key && r.identity_public_key !== x.identity_public_key) return refuse('custody_exists');
    seen.add(x.nonce);
    this.nonces.set(x.device_id, seen);
    this.wrap(r.identity_id, priv);
    Object.assign(r, { identity_public_key: x.identity_public_key, state: 'held', custodians: [this.id], accepted_job_id: x.job_id, state_changed_at: this.world.now });
    this.note('export_accepted', { identity_id: r.identity_id, identity_public_key_fingerprint: fingerprint(x.identity_public_key), device_id: x.device_id, assignment: x.assignment, job_id: x.job_id });
    this.note('custody_held', { identity_id: r.identity_id, device_id: x.device_id });
    this.log.push(`custody held ${r.identity_id}`);
    this.federate(r.identity_id);
    const answer = { accepted: true, identity_id: r.identity_id, state: 'held' };
    this.accepted.set(canon(x), answer);
    return answer;
  }

  /** ic-federate: one put of the identity's custody, sealed to every active, non-retiring full peer but this one. */
  federate(identityId) {
    const r = this.records.get(identityId);
    const priv = this.unwrap(identityId);
    if (!r || r.state !== 'held' || !priv) return null;
    const targets = this.world.sealTargets().filter((p) => p !== this.id);
    if (!targets.length) return null;
    const copies = targets.map((p) => ({ instance_id: p, instance_key_fingerprint: fingerprint(instanceKeyOf(p)), sealed_key: this.world.seal(priv, instanceKeyOf(p), infoOf(r.identity_public_key, p)) }));
    for (const p of targets) this.note('copy_sealed', { identity_id: identityId, peer_instance_id: p });
    r.custodians = [...new Set([...r.custodians, ...targets])].sort();
    return this.emit('custody', identityId, 'put', { identity_id: identityId, identity_public_key: r.identity_public_key, device_id: r.device_id, user_id: r.user_id, assignment: r.assignment, may_send: r.may_send, copies });
  }

  receive(ev) {
    if (this.seen.has(ev.id) || this.wiped) return false;
    this.seen.add(ev.id);
    this.events.push(ev);
    if (ev.kind === 'assignment') { this.applyAssignment(ev.data); return true; }
    if (ev.kind !== 'custody') return true;
    if (ev.op === 'tombstone') { this.endIdentity(ev.entity_id, ev.data?.ended_by ?? 'unassign', 'system'); return true; }
    const data = ev.data;
    const cur = this.assignments.get(data.device_id);
    if (!cur || canon(cur.assignment) !== canon(data.assignment) || cur.user_id === null) return true; // an ended or overtaken assignment holds no copy
    const r = this.records.get(data.identity_id);
    if (r && (r.state === 'held' || r.state === 'ended' || r.state === 'suspended')) { if (r.state === 'held') r.custodians = [...new Set([...r.custodians, ...data.copies.map((c) => c.instance_id)])].sort(); return true; }
    const mine = data.copies.find((c) => c.instance_id === this.id && c.instance_key_fingerprint === fingerprint(this.instanceKey));
    if (!mine) return true;
    if (!this.kek.usable) { Object.assign(r, { state: 'unavailable', state_changed_at: this.world.now }); this.note('custody_unavailable', { identity_id: data.identity_id }); return true; }
    const priv = this.open(mine.sealed_key, data.identity_public_key);
    if (!priv || publicOf(priv) !== data.identity_public_key) return true;
    this.wrap(data.identity_id, priv);
    Object.assign(r, { identity_public_key: data.identity_public_key, state: 'held', custodians: [...new Set([ev.origin, this.id, ...data.copies.map((c) => c.instance_id)])].sort(), state_changed_at: this.world.now });
    this.note('copy_received', { identity_id: data.identity_id, peer_instance_id: ev.origin });
    return true;
  }

  /** ic-use: decrypt for, or send as, the assigned user only, while held. */
  use({ device, use, forUser }) {
    const cur = this.assignments.get(device);
    const id = cur?.identity_id;
    const r = id ? this.records.get(id) : null;
    if (!r || r.state === 'ended' || cur.user_id === null) return { refused: 'identity_ended' };
    if (forUser !== r.user_id) return { refused: 'not_assigned_user' };
    if (r.state === 'suspended') return { refused: 'custody_suspended' };
    if (use === 'send' && !r.may_send) return { refused: 'send_not_allowed' };
    if (r.state !== 'held') return { refused: 'custody_unavailable' };
    const priv = this.unwrap(id);
    if (!priv) return { refused: 'custody_unavailable' };
    const day = Math.floor(this.world.now / DAY_S);
    const key = `${id}|${use}|${day}`;
    const count = (this.uses.get(key) ?? 0) + 1;
    this.uses.set(key, count);
    this.note('use_counted', { identity_id: id, use, day: new Date(day * DAY_S * 1000).toISOString().slice(0, 10), count });
    return { ok: true, use };
  }

  countsFor(device) {
    const id = this.assignments.get(device)?.identity_id;
    const out = { decrypt: 0, send: 0 };
    for (const [k, n] of this.uses) { const [i, u] = k.split('|'); if (i === id) out[u] += n; }
    return out;
  }

  /** The status view: what a Fleet Owner, an Instance Admin or the assigned user reads (ic-status-view). */
  status(device, actor) {
    const r = [...this.records.values()].filter((x) => x.device_id === device).sort((x, y) => y.assignment.lamport - x.assignment.lamport)[0] ?? null;
    if (!r) return null;
    if (actor !== undefined && !this.world.mayReadStatus(actor, r)) return { refused: 'forbidden' };
    return { kind: 'custody_status', identity_id: r.identity_id, identity_public_key_fingerprint: r.identity_public_key ? fingerprint(r.identity_public_key) : null, device_id: r.device_id, user_id: r.user_id, state: r.state, custodian_count: r.state === 'held' ? r.custodians.length : 0, state_changed_at: r.state_changed_at, limits: ['history_kept', 'companion_copy_until_retired', 'operator_copy_unrecallable', 'isolated_peer_until_it_hears'] };
  }

  /** The end of an assignment, made at this peer (ic-follows-assignment, ic-end). */
  endAssignment({ device, how, by }) {
    const cur = this.assignments.get(device);
    if (!cur || cur.user_id === null) return { refused: 'not_assigned' };
    if (by === cur.user_id && how !== 'system_unassign') return { refused: 'forbidden' }; // ic-no-user-withdrawal: device management's, the user is not the Fleet Owner
    const lamport = this.world.tick();
    this.seq += 1;
    const put = { device_id: device, user_id: null, assignment: { event_id: `${this.id}:${this.seq}`, lamport }, identity_id: null, may_send: false, ended_by: how, actor: by };
    const identityId = cur.identity_id;
    this.applyAssignment(put);
    this.events.push({ id: put.assignment.event_id, origin: this.id, lamport, kind: 'assignment', entity_id: device, op: 'put', data: put });
    this.seen.add(put.assignment.event_id);
    this.emit('custody', identityId, 'tombstone', { ended_by: how });
    this.world.devices[device].lastStamp = put.assignment; // the device's own record of its current assignment
    for (const a of this.world.attempts.values()) if (a.identity_id === identityId && !a.transmitted) a.endedBefore = true;
    return { state: 'ended', identity_id: identityId };
  }

  /** A restart without its KEK file (ic-kek-missing): custody here stops; the rest of the Backend keeps running. */
  loseKek() {
    this.kek = { ...this.kek, usable: false };
    for (const r of this.records.values()) if (r.state === 'held' || r.state === 'suspended') {
      Object.assign(r, { state: 'unavailable', state_changed_at: this.world.now });
      this.note('custody_unavailable', { identity_id: r.identity_id });
    }
    return { custody: 'unavailable', backend: 'running' };
  }

  /** The KEK generations this peer holds: the one in force, the retired ones still kept, and the destroyed ones. */
  keks() { return { current: this.kekGen, retained: [...this.retainedGens].sort(), destroyed: [...this.destroyedGens].sort() }; }

  /** A send attempt for the assigned user, built later; an end in between refuses it with nothing sent (ic-end). */
  startSend({ device, forUser }) {
    const cur = this.assignments.get(device);
    const id = `att-${this.world.attempts.size + 1}`;
    this.world.attempts.set(id, { peer: this.id, device, forUser, identity_id: cur?.identity_id ?? null, transmitted: false, endedBefore: false });
    return { attempt_id: id, state: 'queued' };
  }

  transmit(attemptId) {
    const a = this.world.attempts.get(attemptId);
    if (!a || a.transmitted) return { refused: 'unknown_attempt' };
    if (a.endedBefore) return { refused: 'identity_ended', sent: false };
    const r = this.use({ device: a.device, use: 'send', forUser: a.forUser });
    if (r.refused) return { ...r, sent: false };
    a.transmitted = true;
    return { sent: true };
  }

  rotateKek() {
    const old = this.kekGen;
    this.kek = { gen: this.kek.gen + 1, usable: this.kek.usable };
    for (const [id, v] of this.vault) { const priv = this.world.wraps.get(v.wrap); if (priv) this.wrap(id, priv); }
    this.retainedGens.add(old);
    this.note('kek_rotated', { kek_generation: this.kekGen, retired_kek_generation: old, actor: 'usr_admin' });
    this.world.pruneGens(this);
    return { kek_generation: this.kekGen, retired_kek_generation: old };
  }
}

export class CustodyWorld {
  constructor(setup = {}) {
    this.now = setup.now ?? 1767225600; // 2026-01-01T00:00:00Z
    this.clock = 0;
    this.jobSeq = 0;
    this.seals = new Map();
    this.wraps = new Map();
    this.attempts = new Map();
    this.backups = new Map();
    this.cuts = new Set();
    this.peers = {};
    this.devices = {};
    for (const id of setup.peers ?? ['peer-a', 'peer-b']) this.peers[id] = new Peer(this, id);
    for (const d of setup.devices ?? [{ id: 'dev-1', holder: Object.keys(this.peers)[0] }]) this.devices[d.id] = new Device(d);
    this.vars = {};
  }
  tick() { this.clock += 1; return this.clock; }
  /** Who may read a status view (ic-status-view): the Fleet Owner, an Instance Admin and the assigned user. */
  mayReadStatus(actor, record) { return actor === 'usr_owner' || actor === 'usr_admin' || actor === record.user_id; }
  /** A peer joins the Deployment: it is a custodian only once it has converged and a custodian sealed it a copy. */
  join(id) { this.peers[id] = new Peer(this, id); return { peer: id }; }
  /** A peer starts retiring: no new copy is sealed to it (ic-no-seal-to-retiring). */
  retire(id) { this.peers[id].retiring = true; return { peer: id, retiring: true }; }
  revokeDevice(id) { this.devices[id].revoked = true; return { device: id, revoked: true }; }
  nextJob() { this.jobSeq += 1; return this.jobSeq; }
  advance(s) { this.now += s; }
  livePeers() { return Object.values(this.peers).filter((p) => !p.wiped); }
  /** Who a new copy is sealed to: every active full peer that is not retiring (ic-federate, ic-no-seal-to-retiring). */
  sealTargets() { return this.livePeers().filter((p) => !p.retiring).map((p) => p.id).sort(); }
  seal(priv, recipientKey, info) {
    const label = `${recipientKey}|${info}|${this.seals.size}`;
    const sealed = { suite: SUITE, enc: b64(`enc:${label}`, 32), ciphertext: b64(`ct:${label}`, priv.length + 16) }; // the plaintext's length and the 16-byte tag, as AEAD makes it
    this.seals.set(sealed.ciphertext, { recipientKey, info, priv });
    return sealed;
  }
  openSeal(sealed, recipientKey, info) {
    const s = this.seals.get(sealed?.ciphertext);
    if (!s || s.recipientKey !== recipientKey || s.info !== info) return null;
    return s.priv;
  }
  /** Whether a key opens a sealed value: only its recipient's does. A carrier holds no instance key (ic-carriers-blind). */
  opensWith(sealed, key) { return this.seals.get(sealed?.ciphertext)?.recipientKey === key; }

  /** A carrier (broker, Connector, Reader or Proxy) takes the export's bytes and hands bytes on, unchanged and unopened
   * (ic-carriers-blind). It holds no key: what it passes on is what it took. */
  carry(via, bytes) { return bytes; }
  linked(a, b) { return !this.cuts.has([a, b].sort().join('|')); }
  cut(a, b) { this.cuts.add([a, b].sort().join('|')); }
  heal(a, b) { this.cuts.delete([a, b].sort().join('|')); }
  /** Exchanges events between linked live peers until nothing moves; then any custodian seals for a converged peer that has no copy. */
  sync() {
    let moved = true;
    let rounds = 0;
    while (moved && rounds < 50) {
      moved = false;
      rounds += 1;
      for (const a of this.livePeers()) for (const b of this.livePeers()) {
        if (a === b || !this.linked(a.id, b.id)) continue;
        for (const ev of [...a.events].sort((x, y) => x.lamport - y.lamport)) if (b.receive(ev)) moved = true;
      }
      if (!moved) {
        for (const p of this.livePeers()) for (const r of p.records.values()) {
          if (r.state !== 'held') continue;
          const lacking = this.sealTargets().filter((t) => t !== p.id && this.linked(p.id, t) && this.peers[t].records.get(r.identity_id)?.state === 'pending');
          if (lacking.length && p.unwrap(r.identity_id)) { p.federate(r.identity_id); moved = true; }
        }
      }
    }
    return { rounds };
  }
  /** The Companion's answer to its identity job: a new key pair, the private key sealed to the job's recipient (ic-origin). */
  makeExport({ device, jobPeer, jobId, tamper = {} }) {
    const d = this.devices[device];
    const p = this.peers[jobPeer];
    const job = p.jobs.get(jobId);
    d.seq += 1;
    const priv = { material: `${PRIVATE_MARK}${device}:${d.seq}`, length: tamper.length ?? 64, clamped: tamper.unclamped !== true };
    d.made.set(job.assignment.event_id, priv);
    const pub = tamper.other_public ? b64(`public:other:${d.seq}`, 32) : publicOf(priv);
    const recipient = tamper.recipient ?? jobPeer;
    const sealTo = tamper.seal_to ?? recipient;
    const x = {
      contract: CONTRACT,
      deployment_id: tamper.foreign ? FOREIGN_DEPLOYMENT_ID : DEPLOYMENT_ID,
      device_id: device,
      job_id: tamper.job_id ?? jobId,
      assignment: tamper.assignment ?? job.assignment,
      identity_public_key: pub,
      recipient: { instance_id: recipient, instance_key_fingerprint: fingerprint(instanceKeyOf(tamper.fingerprint_of ?? recipient)) },
      sealed_key: this.seal(priv, instanceKeyOf(sealTo), infoOf(pub, tamper.info_for ?? sealTo)),
      nonce: tamper.nonce ?? b64(`nonce:${device}:${d.seq}`, 16),
      created_at: this.now,
    };
    x.signature = tamper.bad_signature ? b64('sig:forged', 64) : signWith(d.nodeKey, x);
    if (tamper.drop) delete x[tamper.drop];
    return x;
  }
  pruneGens(peer) {
    const needed = new Set([...this.backups.values()].filter((b) => b.peer === peer.id).flatMap((b) => b.gens));
    for (const g of [...peer.retainedGens]) if (!needed.has(g)) { peer.retainedGens.delete(g); peer.destroyedGens.add(g); }
  }
  backup(peerId, name) {
    const p = this.peers[peerId];
    const b = { peer: peerId, records: structuredClone([...p.records.values()]), vault: structuredClone([...p.vault.entries()]), assignments: structuredClone([...p.assignments.values()]), gens: [...new Set([...p.vault.values()].map((v) => v.gen))] };
    this.backups.set(name, b);
    return { kek_generations: b.gens, copies: b.vault.length };
  }
  ageOut(name) { const b = this.backups.get(name); this.backups.delete(name); if (b && this.peers[b.peer]) this.pruneGens(this.peers[b.peer]); return {}; }
  /** A cold recovery on a new host from a backup: no peer survives; KEK generations come back only if the operator kept them. */
  recover({ backup, peer, kek }) {
    const b = this.backups.get(backup);
    const old = this.peers[b.peer];
    const keptGens = kek === 'kept' && old ? new Set([old.kekGen, ...old.retainedGens]) : new Set();
    for (const p of Object.values(this.peers)) p.wiped = true;
    const n = new Peer(this, peer);
    this.peers = { [peer]: n };
    for (const a of b.assignments) n.assignments.set(a.device_id, a);
    for (const r of b.records) n.records.set(r.identity_id, r);
    let suspended = 0;
    let unavailable = 0;
    for (const [id, v] of b.vault) {
      const r = n.records.get(id);
      const priv = this.wraps.get(v.wrap);
      if (keptGens.has(v.gen) && priv) {
        n.wrap(id, priv);
        Object.assign(r, { state: 'suspended', custodians: [peer], state_changed_at: this.now });
        n.note('custody_suspended', { identity_id: id });
        suspended += 1;
      } else {
        Object.assign(r, { state: 'unavailable', custodians: [], state_changed_at: this.now });
        n.note('custody_unavailable', { identity_id: id });
        unavailable += 1;
      }
    }
    for (const d of Object.values(this.devices)) if (d.holder === b.peer) d.holder = peer;
    return { suspended, unavailable };
  }
  /** identity.confirm after a recovery (ic-restore-suspend): the device names its current assignment, signed by its node key. */
  confirm({ device, peer }) {
    const d = this.devices[device];
    const p = this.peers[peer];
    const cur = p.assignments.get(device);
    const r = cur?.identity_id ? p.records.get(cur.identity_id) : null;
    if (!r || r.state !== 'suspended') return { state: r?.state ?? null };
    if (d.revoked) { p.endIdentity(r.identity_id, 'node_key_revoked', 'system'); return { state: 'ended' }; }
    if (!d.lastStamp || canon(d.lastStamp) !== canon(cur.assignment)) { p.endIdentity(r.identity_id, 'no_assignment_after_recovery', 'system'); return { state: 'ended' }; }
    Object.assign(r, { state: 'held', state_changed_at: this.now });
    p.note('custody_restored', { identity_id: r.identity_id });
    return { state: 'held' };
  }
}
