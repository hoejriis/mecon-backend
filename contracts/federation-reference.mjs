// Reference model of the federation contract (contracts/federation/v1): the application-state event, the deterministic
// state every peer derives from the set of events it holds, the log, cursors and snapshots a peer serves, the signed
// request that authenticates one instance to another, the authorization age and the bound on it, the compatibility
// rules, the carrying of the cross-peer sends attempt record, and the retirement of a peer with the wipe of its data.
// The validator replays every case against it; a future implementation replays the same case files through its own
// adapter. Synthetic: no network, no clock, no cryptography. The signature is a stand-in with the interface of Ed25519
// (a key is a name, a public key is a hash of the name, a signature is a hash of the public key and the payload, and a
// verifier recomputes it from the public key): it proves the checks run, not that the scheme is secure.
import { createHash } from 'node:crypto';
import { canon, digestOf, compatible, parseVersion, chooseTransmitter, CONTRACT_VERSION as CPS_VERSION, KNOWN_STATES } from './cross-peer-sends-reference.mjs';

export { canon, digestOf, compatible, parseVersion };
/** An instance id is ASCII, as endpoint discovery writes it, so that every language orders two of them the same way. */
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const CONTRACT_VERSION = '1.0.0-draft.1';
/** An instance that has not converged with at least one peer for more than this many seconds refuses grants and exchanged-session sends. The number is endpoint discovery's. */
export const STALE_AUTHZ_S = 3600;
/** How far a request's timestamp may differ from the receiver's clock, and how long a nonce is remembered (twice the skew). */
export const SKEW_S = 300;
export const NONCE_TTL_S = 2 * SKEW_S;
export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 500;
export const ROUTES = { events: '/api/federation/v1/events', snapshot: '/api/federation/v1/snapshot' };
export const EMPTY_DIGEST = `sha256:${createHash('sha256').update('').digest('hex')}`;

/**
 * The federated entity kinds and how two versions of one entity are merged. Every merge is a choice between two events by
 * a total order, so the result of folding any set of events does not depend on the order they arrive in or on repeats.
 *  lww: the higher stamp wins. sticky: a terminal value wins over any other, whatever the stamp. grow_only: once present,
 *  present. immutable: the lowest origin and sequence wins. single_writer_rev: the higher revision of the one writer wins.
 *  monotone: the later state of an ordered list wins.
 */
export const KINDS = {
  user: { merge: 'lww', tombstone: true },
  membership: { merge: 'lww', tombstone: false },
  assignment: { merge: 'lww', tombstone: false },
  setting: { merge: 'lww', tombstone: false },
  revocation: { merge: 'grow_only', tombstone: false },
  lift: { merge: 'grow_only', tombstone: false },
  credential: { merge: 'sticky', terminal: 'revoked', tombstone: true },
  consent: { merge: 'sticky', terminal: 'withdrawn', tombstone: true },
  message: { merge: 'immutable', tombstone: true },
  attempt: { merge: 'single_writer_rev', tombstone: false },
  peer: { merge: 'monotone', order: ['active', 'retiring', 'retired'], tombstone: false },
};
/** Names of things that never leave the instance that holds them. An event naming one is refused, not held. */
export const NOT_FEDERATED = ['session', 'grant_use', 'cache', 'secret', 'connection', 'coverage_observation', 'rate_limit', 'nonce'];
/**
 * The exact rule for a field name that is never carried, at any depth of an event's data. The name is split into segments at
 * underscores, hyphens, spaces and changes of case, and lower-cased. It is refused when a segment is secret, password, passphrase,
 * passwd or seed; when the last segment is token; or when two segments in a row are private, api, signing, access, auth or session
 * followed by key, or key followed by material. A segment alone is not enough: private, token_count, seeded_at, private_channel_id
 * and a field named key are carried.
 */
export const SECRET_FIELD_RULE = 'segments of the name (split at _ - space and case changes, lower case): secret, password, passphrase, passwd or seed; or token as the last segment; or private, api, signing, access, auth or session followed by key; or key followed by material';
export const nameSegments = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
export const isSecretName = (name) => {
  const s = nameSegments(name);
  if (s.some((x) => ['secret', 'password', 'passphrase', 'passwd', 'seed'].includes(x))) return true;
  if (s[s.length - 1] === 'token') return true;
  return s.some((x, i) => (x === 'key' && ['private', 'api', 'signing', 'access', 'auth', 'session'].includes(s[i - 1])) || (x === 'key' && s[i + 1] === 'material'));
};
export const OPS = ['put', 'tombstone'];
export const GRANT_OPS = ['issue_grant', 'accept_grant', 'exchanged_send'];
export const CONFIRMATION_ACTION = 'wipe_after_convergence';
/** Every refusal the contract names. A case asserts each. */
export const REFUSALS = [
  'unauthenticated', 'foreign_deployment', 'unknown_instance', 'instance_revoked', 'peer_retired', 'wrong_audience', 'bad_signature', 'stale_timestamp', 'replayed_nonce',
  'incompatible_version', 'bad_response_signature', 'bad_cursor', 'cursor_expired', 'bad_request', 'bad_event', 'unknown_origin', 'not_federated', 'secret_field', 'event_conflict',
  'tombstone_not_allowed', 'deleted', 'origin_mismatch', 'authorization_stale', 'user_not_authorized', 'credential_revoked', 'confirmation_required', 'bad_ack', 'not_converged', 'unreplicated_events', 'peer_retiring', 'catalogue_rollback', 'unreachable',
];

const sha = (s) => createHash('sha256').update(s).digest('hex');
export const pub = (label) => `pk_${sha(`key:${label}`).slice(0, 32)}`;
export const sign = (label, payload) => `sig:${sha(pub(label) + canon(payload)).slice(0, 32)}`;
export const verify = (publicKey, payload, sig) => typeof sig === 'string' && sig === `sig:${sha(publicKey + canon(payload)).slice(0, 32)}`;

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** The stamp of an event: the Lamport clock, then the origin by code point, then the origin's sequence. Total: an origin never repeats a sequence. */
export const cmpStamp = (a, b) => (a.lamport - b.lamport) || cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq);
const versionOf = (contract) => (typeof contract === 'string' && contract.startsWith('mecon-federation/') ? contract.slice('mecon-federation/'.length) : null);
export const contractOf = (version) => `mecon-federation/${version}`;
const clone = (v) => JSON.parse(JSON.stringify(v));
const hasSecret = (v) => (v && typeof v === 'object' ? Object.entries(v).some(([k, c]) => isSecretName(k) || hasSecret(c)) : false);
export const attemptKey = (r) => `${r.deployment_id}/${r.identity_id}/${r.client_attempt_id}`;

/** Chooses between two put events of one entity. Returns the one that stays. */
function better(rule, a, b) {
  if (!a) return b;
  const hi = (x, y) => (cmpStamp(x, y) >= 0 ? x : y);
  const lo = (x, y) => (cmpStamp(x, y) <= 0 ? x : y);
  switch (rule.merge) {
    case 'grow_only': return lo(a, b);
    case 'sticky': {
      const ta = a.data?.state === rule.terminal;
      const tb = b.data?.state === rule.terminal;
      if (ta !== tb) return ta ? a : b;
      return ta ? lo(a, b) : hi(a, b);
    }
    case 'immutable': return (cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq)) <= 0 ? a : b;
    case 'single_writer_rev': return a.data.rev !== b.data.rev ? (a.data.rev > b.data.rev ? a : b) : hi(a, b);
    case 'monotone': {
      const ra = rule.order.indexOf(a.data?.state);
      const rb = rule.order.indexOf(b.data?.state);
      return ra !== rb ? (ra > rb ? a : b) : hi(a, b);
    }
    case 'lww':
    default: return hi(a, b);
  }
}

/**
 * The state of a peer: a function of the set of events it holds. Held events (a kind or an operation the peer does not
 * know) are not applied. Events of an origin past the final sequence of its retirement are not applied.
 */
export function fold(events, known) {
  const ruleOf = (kind) => known.get(kind);
  const peers = new Map();
  for (const e of events) {
    if (e.kind !== 'peer' || !OPS.includes(e.op)) continue;
    peers.set(e.entity_id, better(KINDS.peer, peers.get(e.entity_id), e));
  }
  const finals = new Map();
  for (const [id, e] of peers) if (e.data?.state !== 'active' && Number.isInteger(e.data?.final_seq)) finals.set(id, e.data.final_seq);
  const groups = new Map();
  let held = 0;
  let excluded = 0;
  for (const e of events) {
    if (!ruleOf(e.kind) || !OPS.includes(e.op)) { held++; continue; }
    if (finals.has(e.origin) && e.origin_seq > finals.get(e.origin)) { excluded++; continue; }
    const k = `${e.kind}/${e.entity_id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const state = new Map();
  for (const [k, list] of [...groups].sort((x, y) => cmpStr(x[0], y[0]))) {
    const tombs = list.filter((e) => e.op === 'tombstone');
    if (tombs.length) { state.set(k, { deleted: true, event: tombs.reduce((a, b) => (cmpStamp(a, b) <= 0 ? a : b)) }); continue; }
    const rule = ruleOf(list[0].kind);
    state.set(k, { deleted: false, event: list.filter((e) => e.op === 'put').reduce((a, b) => better(rule, a, b), null) });
  }
  return { state, held, excluded, finals, peers };
}
export const stateDigest = (f) => digestOf({ entries: [...f.state].map(([k, v]) => [k, v.deleted, v.event.id]), held: f.held, excluded: f.excluded });

export class Peer {
  constructor(id, world, spec = {}) {
    this.id = id;
    this.world = world;
    this.deployment_id = spec.deployment ?? world.deployment_id;
    this.version = spec.version ?? CONTRACT_VERSION;
    this.keyLabel = spec.key ?? id;
    /** Test harness only: a hostile peer that answers whatever it is asked and signs with its own key. */
    this.lax = spec.lax === true;
    this.hasOrigin = spec.origin === true;
    this.known = new Map(Object.entries(KINDS));
    for (const k of spec.extra_kinds ?? []) this.known.set(k, { merge: 'lww', tombstone: true });
    this.catalogue = { version: spec.catalogue_version ?? 1, keys: {}, revoked: new Set() };
    this.log = [];
    this.index = new Map();
    this.seen = {};
    this.floor = {};
    this.epoch = 1;
    this.lamport = 0;
    this.seq = 0;
    this.cursors = {};
    this.nonces = new Map();
    this.nonceCounter = 0;
    this.lastConverged = 0;
    this.wiped = false;
    this.ownAttempts = new Map();
    this.cache = null;
    this.lastRequest = {};
  }

  // ---- state ----
  folded() { return (this.cache ??= fold(this.log, this.known)); }
  entry(kind, entity) { return this.folded().state.get(`${kind}/${entity}`); }
  value(kind, entity) { const e = this.entry(kind, entity); return e && !e.deleted ? e.event.data : undefined; }
  digest() { return stateDigest(this.folded()); }
  have(origin) {
    let n = this.floor[origin] ?? 0;
    const s = this.seen[origin];
    while (s?.has(n + 1)) n += 1;
    return n;
  }
  registryState(id) { return this.folded().peers.get(id)?.data?.state; }
  knownInstance(id) { return this.catalogue.keys[id] !== undefined || this.folded().peers.has(id); }
  /** The other instances this one has peers among: in its catalogue, not revoked there, not retired in the registry. */
  activePeers() {
    return Object.keys(this.catalogue.keys).filter((i) => i !== this.id && !this.catalogue.revoked.has(i) && this.registryState(i) !== 'retired' && this.world.peers[i]?.deployment_id === this.deployment_id);
  }

  store(ev) {
    this.log.push(clone(ev));
    this.index.set(ev.id, this.log[this.log.length - 1]);
    (this.seen[ev.origin] ??= new Set()).add(ev.origin_seq);
    this.cache = null;
  }

  /** Makes an event of this peer's own: the next sequence, a Lamport clock above everything seen. */
  emit({ kind, entity, op = 'put', data, extra = {} }) {
    if (!this.known.has(kind)) throw new Error(`this peer does not know the kind ${kind}`);
    if (['retiring', 'retired'].includes(this.registryState(this.id))) return { status: 409, code: 'peer_retiring' };
    if (op === 'put' && this.entry(kind, entity)?.deleted) return { status: 409, code: 'deleted' };
    if (kind === 'lift') { const rv = this.entry('revocation', data?.revocation_id); if (rv && !rv.deleted && rv.event.data?.target_kind !== 'user') return { status: 400, code: 'bad_event' }; }
    const ev = {
      contract: contractOf(this.version), deployment_id: this.deployment_id, origin: this.id, origin_seq: this.seq + 1, id: `${this.id}:${this.seq + 1}`,
      kind, entity_id: entity, op, lamport: this.lamport + 1, ...(data === undefined ? {} : { data }), ...extra,
    };
    const out = this.accept(ev);
    if (out !== 'applied') return { status: 400, code: out };
    this.seq += 1;
    return { status: 201, id: ev.id, lamport: ev.lamport, origin_seq: ev.origin_seq };
  }

  /** Takes in one event, from a page, a snapshot or a local act. Returns what became of it. */
  accept(ev) {
    const v = versionOf(ev.contract);
    if (!v || !compatible(this.version, v)) return 'incompatible_version';
    if (ev.deployment_id !== this.deployment_id) return 'foreign_deployment';
    const shapeOk = typeof ev.origin === 'string' && INSTANCE_ID_PATTERN.test(ev.origin) && Number.isInteger(ev.origin_seq) && ev.origin_seq >= 1
      && typeof ev.kind === 'string' && typeof ev.entity_id === 'string' && ev.entity_id.length > 0 && typeof ev.op === 'string' && Number.isInteger(ev.lamport) && ev.lamport >= 0;
    if (!shapeOk || ev.id !== `${ev.origin}:${ev.origin_seq}`) return 'bad_event';
    if (!this.knownInstance(ev.origin)) return 'unknown_origin';
    if (NOT_FEDERATED.includes(ev.kind)) return 'not_federated';
    if (hasSecret(ev.data)) return 'secret_field';
    const had = this.index.get(ev.id);
    if (had) return digestOf(had) === digestOf(ev) ? 'duplicate' : 'event_conflict';
    const rule = this.known.get(ev.kind);
    const understood = rule !== undefined && OPS.includes(ev.op);
    if (understood) {
      if (ev.op === 'tombstone' && !rule.tombstone) return 'tombstone_not_allowed';
      if (ev.kind === 'attempt' && !(ev.data?.peer_id === ev.origin && ev.entity_id === `${attemptKey(ev.data)}/${ev.origin}`)) return 'origin_mismatch';
      if (ev.kind === 'lift' && !(typeof ev.data?.revocation_id === 'string' && ev.data.revocation_id.length > 0)) return 'bad_event';
      if (ev.kind === 'peer') { const r = this.checkRegistryEvent(ev); if (r) return r; }
    }
    this.lamport = Math.max(this.lamport, ev.lamport);
    this.store(ev);
    return understood ? 'applied' : 'held';
  }

  checkRegistryEvent(ev) {
    const d = ev.data;
    if (!d || !KINDS.peer.order.includes(d.state)) return 'bad_event';
    if (d.state === 'active') return null;
    const c = d.confirmation;
    if (!c || typeof c.by !== 'string' || !c.by || !Number.isInteger(c.at) || c.action !== CONFIRMATION_ACTION) return 'confirmation_required';
    if (!Number.isInteger(d.final_seq) || d.final_seq < 0) return 'bad_event';
    if (d.state === 'retired' && !(d.acked_by === ev.origin && ev.origin !== ev.entity_id && Number.isInteger(d.acked_seq) && d.acked_seq >= d.final_seq)) return 'bad_ack';
    return null;
  }

  /** Makes the held events understood after the peer learns a kind: they are applied from now on, in the fold. */
  upgrade({ version, kinds = [] }) {
    if (version) this.version = version;
    for (const k of kinds) if (!this.known.has(k)) this.known.set(k, { merge: 'lww', tombstone: true });
    this.cache = null;
    return { version: this.version, held: this.folded().held };
  }

  // ---- what this peer serves ----
  cursorOf(epoch, n) { return `cur_${Buffer.from(`${epoch}:${n}`).toString('base64url')}`; }
  parseCursor(c) {
    const m = typeof c === 'string' && c.startsWith('cur_') ? /^(\d+):(\d+)$/.exec(Buffer.from(c.slice(4), 'base64url').toString()) : null;
    return m ? { epoch: +m[1], n: +m[2] } : null;
  }

  /** What a request for the log, or a snapshot of it, answers. Called after the request is authenticated. */
  handle(route, q) {
    let limit = PAGE_DEFAULT;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return { status: 400, code: 'bad_request' };
    }
    if (route === 'events') {
      let n = 0;
      if (q.after !== undefined) {
        const c = this.parseCursor(q.after);
        if (!c) return { status: 400, code: 'bad_cursor' };
        if (c.epoch !== this.epoch) return { status: 410, code: 'cursor_expired' };
        if (c.n > this.log.length) return { status: 400, code: 'bad_cursor' };
        n = c.n;
      }
      const events = this.log.slice(n, n + limit).map(clone);
      return { status: 200, body: { events, next_cursor: this.cursorOf(this.epoch, n + events.length), has_more: n + events.length < this.log.length } };
    }
    if (route === 'snapshot') {
      let at = this.log.length;
      let offset = 0;
      if (q.after !== undefined) {
        const m = /^snap_(\d+)_(\d+)_(\d+)$/.exec(q.after);
        if (!m) return { status: 400, code: 'bad_cursor' };
        if (+m[1] !== this.epoch) return { status: 410, code: 'cursor_expired' };
        at = +m[2];
        offset = +m[3];
        if (at > this.log.length) return { status: 400, code: 'bad_cursor' };
      }
      const prefix = this.log.slice(0, at);
      const entries = this.compacted(prefix);
      const page = entries.slice(offset, offset + limit).map(clone);
      const more = offset + page.length < entries.length;
      const vector = {};
      const seen = {};
      for (const e of prefix) (seen[e.origin] ??= new Set()).add(e.origin_seq);
      for (const o of Object.keys(seen)) { let h = this.floor[o] ?? 0; while (seen[o].has(h + 1)) h += 1; vector[o] = h; }
      return { status: 200, body: { entries: page, vector, next: more ? `snap_${this.epoch}_${at}_${offset + page.length}` : null, has_more: more, resume_cursor: this.cursorOf(this.epoch, at) } };
    }
    return { status: 400, code: 'bad_request' };
  }

  /** The events that, folded, give the same state as the whole log: the winner of each entity, the first tombstone, every held event. */
  compacted(prefix = this.log) {
    const f = fold(prefix, this.known);
    const keep = new Set();
    for (const v of f.state.values()) keep.add(v.event.id);
    return prefix.filter((e) => keep.has(e.id) || !this.known.has(e.kind) || !OPS.includes(e.op));
  }

  /** Rebuilds the log from its compacted form. Every cursor handed out before is dead. */
  compact() {
    const keepSeen = {};
    for (const o of Object.keys(this.seen)) keepSeen[o] = this.have(o);
    const entries = this.compacted();
    this.log = entries;
    this.index = new Map(entries.map((e) => [e.id, e]));
    this.floor = keepSeen;
    this.seen = {};
    for (const e of entries) (this.seen[e.origin] ??= new Set()).add(e.origin_seq);
    this.epoch += 1;
    return { epoch: this.epoch, log_length: this.log.length };
  }

  // ---- authentication ----
  authFor(to, path, opt = {}) {
    this.nonceCounter += 1;
    const auth = {
      contract: contractOf(this.version), deployment_id: this.deployment_id, instance_id: opt.as ?? this.id, audience: opt.audience ?? to, method: 'GET',
      path, body_digest: EMPTY_DIGEST, timestamp: this.world.now + (opt.skew ?? 0), nonce: opt.nonce ?? `${this.id}-${this.nonceCounter}`,
    };
    return { ...auth, signature: sign(opt.key ?? this.keyLabel, auth) };
  }

  /** Authenticates a request, then answers it. `req.path` is the path the request is actually for. */
  serve(req) {
    if (this.wiped) return { status: 0, code: 'unreachable' };
    const [pathOnly, qs = ''] = req.path.split('?');
    const route = Object.keys(ROUTES).find((r) => ROUTES[r] === pathOnly);
    const query = Object.fromEntries(qs.split('&').filter(Boolean).map((kv) => kv.split('=')));
    const a = req.auth;
    const respond = (status, body, code) => {
      const out = { status, contract: contractOf(this.version), ...(code ? { code } : {}), ...(body ? { body } : {}) };
      out.proof = sign(this.keyLabel, { contract: contractOf(this.version), instance_id: this.id, audience: a?.instance_id, nonce: a?.nonce, status, body_digest: digestOf(body ?? null) });
      return out;
    };
    if (this.lax) { const r = this.handle(route, query); return respond(r.status, r.body); }
    const refuse = (status, code) => ({ status, code });
    if (!a) return refuse(401, 'unauthenticated');
    if (a.deployment_id !== this.deployment_id) return refuse(403, 'foreign_deployment');
    const v = versionOf(a.contract);
    if (!v || !compatible(this.version, v)) return refuse(426, 'incompatible_version');
    const key = this.catalogue.keys[a.instance_id];
    if (key === undefined) return refuse(403, 'unknown_instance');
    if (this.catalogue.revoked.has(a.instance_id)) return refuse(403, 'instance_revoked');
    const { signature, ...signed } = a;
    if (!verify(pub(key), signed, signature) || a.path !== req.path || a.method !== 'GET') return refuse(401, 'bad_signature');
    if (a.audience !== this.id) return refuse(403, 'wrong_audience');
    if (!Number.isInteger(a.timestamp) || Math.abs(a.timestamp - this.world.now) > SKEW_S) return refuse(401, 'stale_timestamp');
    for (const [n, t] of this.nonces) if (this.world.now - t > NONCE_TTL_S) this.nonces.delete(n);
    if (this.nonces.has(`${a.instance_id}/${a.nonce}`)) return refuse(401, 'replayed_nonce');
    this.nonces.set(`${a.instance_id}/${a.nonce}`, this.world.now);
    // A retired peer, once it has proved who it is, is served nothing but its own retirement, signed, so that it can learn it and wipe.
    if (this.registryState(a.instance_id) === 'retired') return respond(403, { retirement: clone(this.folded().peers.get(a.instance_id)) }, 'peer_retired');
    const r = route ? this.handle(route, query) : { status: 400, code: 'bad_request' };
    return r.status === 200 ? respond(200, r.body) : refuse(r.status, r.code);
  }

  /** One signed request to another instance, and the check that the answer is signed by that instance. */
  request(to, route, query = {}, opt = {}) {
    const target = this.world.peers[this.world.spoof[to] ?? to];
    if (this.catalogue.revoked.has(to)) return { status: 0, code: 'instance_revoked' };
    if (!target || !this.world.linked(this.id, to)) return { status: 0, code: 'unreachable' };
    const qs = Object.entries(query).map(([k, v]) => `${k}=${v}`).join('&');
    const path = opt.route_path ?? `${ROUTES[route]}${qs ? `?${qs}` : ''}`;
    let req = { auth: opt.omit ? undefined : this.authFor(to, path, opt), path: opt.path ?? path };
    if (opt.replay && this.lastRequest[to]) req = clone(this.lastRequest[to]);
    else if (req.auth) this.lastRequest[to] = clone(req);
    const r = target.serve(req);
    if (r.proof) {
      const expect = { contract: r.contract, instance_id: to, audience: this.id, nonce: req.auth.nonce, status: r.status, body_digest: digestOf(r.body ?? null) };
      const key = this.catalogue.keys[to];
      if (key === undefined || !verify(pub(key), expect, r.proof)) return { status: 0, code: 'bad_response_signature' };
      if (r.status === 200 && !compatible(this.version, versionOf(r.contract) ?? '')) return { status: 426, code: 'incompatible_version' };
    }
    const out = { ...r, request: req };
    if (r.status === 403 && r.code === 'peer_retired' && r.body?.retirement) out.retirement = this.accept(r.body.retirement);
    return out;
  }

  // ---- catching up ----
  /** Reads another peer's log from the cursor held for it, page by page, to its end. A dead cursor is replaced by a snapshot. */
  pull(from, opt = {}) {
    let applied = 0;
    let pages = 0;
    let snapshots = 0;
    const outcomes = {};
    const codes = [];
    const note = (o) => { outcomes[o] = (outcomes[o] ?? 0) + 1; if (o === 'applied' || o === 'held') applied += 1; };
    const q = (extra = {}) => ({ ...(opt.limit ? { limit: opt.limit } : {}), ...extra });
    for (let guard = 0; guard < 50; guard++) {
      // A reader with no cursor for a peer (new, or its cursor died) starts from a snapshot, then reads events from where it ends.
      if (!this.cursors[from]) {
        const s = this.takeSnapshot(from, opt, note);
        if (s.status !== 200) return { status: s.status, code: s.code, applied: applied + (s.retirement === 'applied' ? 1 : 0), pages, snapshots, outcomes, codes };
        snapshots += 1;
      }
      const after = this.cursors[from];
      const r = this.request(from, 'events', q({ after }), opt);
      if (r.status === 410) { codes.push(r.code); delete this.cursors[from]; continue; }
      if (r.status !== 200) return { status: r.status, code: r.code, applied: applied + (r.retirement === 'applied' ? 1 : 0), pages, snapshots, outcomes, codes };
      pages += 1;
      for (const ev of r.body.events) note(this.accept(ev));
      this.cursors[from] = r.body.next_cursor;
      if (!r.body.has_more) { this.lastConverged = this.world.now; return { status: 200, applied, pages, snapshots, outcomes, codes, converged: true }; }
      if (opt.max_pages && pages >= opt.max_pages) return { status: 200, applied, pages, snapshots, outcomes, codes, converged: false };
    }
    return { status: 500, code: 'no_end', applied, pages, snapshots, outcomes };
  }

  takeSnapshot(from, opt, note) {
    let token;
    let resume;
    const vector = {};
    for (let guard = 0; guard < 50; guard++) {
      const r = this.request(from, 'snapshot', { ...(opt.limit ? { limit: opt.limit } : {}), ...(token ? { after: token } : {}) }, opt);
      if (r.status !== 200) return { status: r.status, code: r.code, retirement: r.retirement };
      for (const e of r.body.entries) note(this.accept(e));
      Object.assign(vector, r.body.vector);
      resume = r.body.resume_cursor;
      if (!r.body.has_more) break;
      token = r.body.next;
    }
    for (const [o, n] of Object.entries(vector)) this.floor[o] = Math.max(this.floor[o] ?? 0, n);
    this.cursors[from] = resume;
    return { status: 200 };
  }

  setCatalogue({ version, revoke = [], add = {}, remove = [] }) {
    if (version < this.catalogue.version) return { status: 409, code: 'catalogue_rollback' };
    this.catalogue.version = version;
    for (const r of revoke) this.catalogue.revoked.add(r);
    for (const r of remove) delete this.catalogue.keys[r];
    Object.assign(this.catalogue.keys, add);
    return { status: 200, version };
  }

  // ---- authorization ----
  authzAge() { return this.activePeers().length ? this.world.now - this.lastConverged : 0; }
  isolated() { return this.authzAge() > STALE_AUTHZ_S; }
  /** The revocations naming a target that no lift names. A lift is grow-only, so a revocation once lifted stays lifted. Only a disable of a user can be lifted: a lift of any other revocation is ignored, so a revoked credential stays revoked. */
  activeRevocations(targetKind, targetId) {
    const live = [...this.folded().state.values()].filter((v) => !v.deleted);
    const lifted = new Set(live.filter((v) => v.event.kind === 'lift').map((v) => v.event.data.revocation_id));
    return live.filter((v) => v.event.kind === 'revocation' && v.event.data?.target_kind === targetKind && v.event.data?.target_id === targetId && !(targetKind === 'user' && lifted.has(v.event.entity_id)));
  }
  /** Authorized: the user record exists and no revocation naming the user is unlifted. A write to the user record never lifts one. */
  userAuthorized(user) {
    return this.value('user', user) !== undefined && this.activeRevocations('user', user).length === 0;
  }
  /** What the peer does when asked for one of the operations the bound applies to, or to sign a user in. */
  authz(op, user) {
    if (GRANT_OPS.includes(op) && this.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.authzAge() };
    if (!this.userAuthorized(user)) return { status: 403, code: 'user_not_authorized' };
    return { status: 200, allowed: true, authz_age_s: this.authzAge() };
  }
  /** A credential is honoured until this peer knows it is revoked; the isolation bound does not apply to it. */
  credentialCheck(id) {
    const c = this.value('credential', id);
    const revoked = this.activeRevocations('credential', id).length > 0;
    if (!c || c.state === 'revoked' || revoked) return { status: 401, code: 'credential_revoked' };
    return { status: 200, allowed: true };
  }

  // ---- retirement ----
  retire(target, confirmation) {
    if (!confirmation) return { status: 400, code: 'confirmation_required' };
    if (this.registryState(target) === 'retired') return { status: 409, code: 'peer_retired' };
    const self = target === this.id;
    const final = self ? this.seq + 1 : this.have(target);
    const r = this.emit({ kind: 'peer', entity: target, data: { state: 'retiring', final_seq: final, confirmation: { by: confirmation.by, at: this.world.now, action: CONFIRMATION_ACTION } } });
    return r.status === 201 ? { ...r, final_seq: final } : r;
  }
  /** Marks a retiring peer retired, as one remaining peer that holds every event it originated up to its final sequence. */
  finishRetirement(target) {
    const rec = this.folded().peers.get(target);
    if (target === this.id) return { status: 400, code: 'bad_ack' };
    if (!rec || rec.data.state !== 'retiring') return { status: 409, code: 'bad_request' };
    const have = this.have(target);
    if (have < rec.data.final_seq) return { status: 409, code: 'not_converged', have, final_seq: rec.data.final_seq };
    return this.emit({ kind: 'peer', entity: target, data: { state: 'retired', final_seq: rec.data.final_seq, confirmation: rec.data.confirmation, acked_by: this.id, acked_seq: have } });
  }
  /** Wipes everything this peer holds, once a remaining peer has acknowledged every event it originated and it has originated no more. */
  wipe() {
    const me = this.folded().peers.get(this.id);
    if (!me || me.data.state !== 'retired') return { wiped: false, code: 'not_converged' };
    if (this.seq > me.data.final_seq) return { wiped: false, code: 'unreplicated_events', own_seq: this.seq, final_seq: me.data.final_seq };
    this.log = [];
    this.index = new Map();
    this.seen = {};
    this.floor = {};
    this.cursors = {};
    this.nonces = new Map();
    this.ownAttempts = new Map();
    this.catalogue = { version: 0, keys: {}, revoked: new Set() };
    this.keyLabel = null;
    this.wiped = true;
    this.cache = null;
    return { wiped: true };
  }

  // ---- attempt records of the cross-peer sends contract ----
  attemptRecords(key) {
    const out = new Map();
    for (const [k, v] of this.folded().state) if (v.event.kind === 'attempt' && k.startsWith(`attempt/${key}/`)) out.set(v.event.data.peer_id, v.event.data);
    return out;
  }
  attemptStart(spec) {
    const rec = {
      contract: `mecon-cross-peer-sends/${CPS_VERSION}`, deployment_id: this.deployment_id, identity_id: spec.identity ?? 'ident-1', client_attempt_id: spec.attempt, id: `${this.id}:${this.ownAttempts.size + 1}`,
      body_digest: digestOf(spec.body ?? { text: 'hello' }), peer_id: this.id, state: 'accepted', tier_at_accept: spec.tier ?? 0, transmissions: 0, selection_rule: 1, rev: 1, ...(spec.extra ?? {}),
    };
    this.ownAttempts.set(attemptKey(rec), rec);
    return this.publishAttempt(rec);
  }
  attemptSet(key, set) {
    const rec = this.ownAttempts.get(key);
    Object.assign(rec, set);
    rec.rev += 1;
    return this.publishAttempt(rec);
  }
  publishAttempt(rec) {
    const r = this.emit({ kind: 'attempt', entity: `${attemptKey(rec)}/${this.id}`, data: clone(rec) });
    return r.status === 201 ? { status: 201, id: r.id, rev: rec.rev } : r;
  }
  /** What the peer does with an attempt, from its own record and the records it holds, and never from a pointer in a record. */
  decide(key, { ignorePointers = false } = {}) {
    const recs = this.attemptRecords(key);
    if (ignorePointers) for (const [k, r] of recs) { const { superseded_by, ...rest } = r; void superseded_by; recs.set(k, rest); }
    const own = recs.get(this.id);
    const unseen = [...new Set([...recs.values()].filter((r) => r.superseded_by && !recs.has(r.superseded_by)).map((r) => r.superseded_by))].sort();
    const out = (o) => ({ ...o, winner_unseen: unseen });
    if (!own) return out({ transmit: false, reason: recs.size ? 'remote_copy' : 'unknown_attempt' });
    if (own.state === 'transmitted') return out({ transmit: false, reason: 'already_transmitted' });
    if (own.state === 'superseded') return out({ transmit: false, reason: own.superseded_reason });
    const others = [...recs.values()].filter((r) => r.peer_id !== this.id);
    if (others.some((r) => r.body_digest !== own.body_digest)) return out({ transmit: false, reason: 'conflicted' });
    if (others.some((r) => !compatible(CPS_VERSION, String(r.contract).replace('mecon-cross-peer-sends/', '')))) return out({ transmit: false, reason: 'incompatible_peer' });
    if (others.some((r) => !KNOWN_STATES.includes(r.state))) return out({ transmit: false, reason: 'unknown_remote_state' });
    const winner = chooseTransmitter([own, ...others]);
    if (winner && winner.peer_id !== this.id) return out({ transmit: false, reason: winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected', yield_to: winner.peer_id });
    if (!this.hasOrigin) return out({ transmit: false, reason: 'no_origin' });
    return out({ transmit: true });
  }
  /** Decides and acts: transmits, or yields, and federates the change of the record. */
  dispatch(key) {
    const d = this.decide(key);
    if (d.transmit) {
      this.world.rf.push({ peer: this.id, key });
      this.attemptSet(key, { state: 'transmitted', transmissions: 1 });
    } else if (d.yield_to) {
      this.attemptSet(key, { state: 'superseded', superseded_by: d.yield_to, superseded_reason: d.reason });
    }
    return d;
  }
}

export class World {
  constructor(spec) {
    this.deployment_id = spec.deployment;
    this.now = 0;
    this.rf = [];
    this.spoof = {};
    for (const id of Object.keys(spec.peers)) if (!INSTANCE_ID_PATTERN.test(id)) throw new Error(`instance id is not ASCII: ${id}`);
    this.peers = Object.fromEntries(Object.entries(spec.peers).map(([id, p]) => [id, new Peer(id, this, p)]));
    for (const p of Object.values(this.peers)) {
      for (const q of Object.values(this.peers)) if (q.deployment_id === p.deployment_id) p.catalogue.keys[q.id] = q.keyLabel;
    }
    this.links = new Set((spec.links ?? []).map(([a, b]) => linkKey(a, b)));
  }
  linked(a, b) { return this.links.has(linkKey(a, b)); }
  cut(a, b) { this.links.delete(linkKey(a, b)); }
  heal(a, b) { this.links.add(linkKey(a, b)); }
  advance(s) { this.now += s; }
  /** One round: every peer reads, in turn, every peer it has a link to. */
  sync(opt = {}) {
    const ids = Object.keys(this.peers).sort();
    const applied = {};
    for (const a of ids) {
      applied[a] = 0;
      if (this.peers[a].wiped) continue;
      for (const b of ids) if (a !== b) applied[a] += this.peers[a].pull(b, opt).applied ?? 0;
    }
    return { applied };
  }
  /** Delivers the same events, in a random order and with repeats, to an empty peer; returns its state digest. */
  replayShuffled(events, seed, spec) {
    let s = seed;
    const rng = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
    const w = new World({ deployment: this.deployment_id, peers: { [spec.id]: spec.peer }, links: [] });
    const p = w.peers[spec.id];
    for (const o of spec.origins) p.catalogue.keys[o] = o;
    const order = events.concat(events.filter(() => rng() < 0.3));
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (const e of order) p.accept(clone(e));
    return p.digest();
  }
}
const linkKey = (a, b) => [a, b].sort().join('|');
