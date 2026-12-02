// Reference model of the cross-peer sends contract (contracts/cross-peer-sends/v1): the attempt key, the record a peer
// federates about an attempt it accepted, the deterministic choice of the one peer that transmits, what a peer does with
// a record it cannot read, and a fake world of peers, origin connections, federation links and radio transmissions. The
// validator replays every case against it; a future implementation replays the same case files through its own adapter.
// Synthetic: no network, no clock, no radio. A transmission is one line in the world's radio log.
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0.0-draft.1';
/** The version of the selection rule. Only a new major version may change it (see the compatibility rules). */
export const SELECTION_RULE = 1;
/** An instance id is ASCII, so that every language orders two of them the same way. */
export const PEER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** What a peer held when it accepted an attempt: the assigned Companion's live connection (1), a live eligible gateway connection (2), or no origin (0). Written once, into the record, and never changed. */
export const TIERS = { none: 0, companion: 1, gateway: 2 };
/** Peer-local states of a record; a federated record may carry another value, which a peer does not understand. */
export const KNOWN_STATES = ['accepted', 'transmitted', 'superseded', 'conflicted'];
/** Why a peer did not transmit. */
export const NO_TRANSMIT_REASONS = ['remote_copy', 'no_origin', 'not_selected', 'transmitted_elsewhere', 'already_transmitted', 'conflicted', 'incompatible_peer', 'unknown_remote_state', 'unknown_attempt'];
export const CONFLICT_STATUS = 409;

const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
/** RFC 8785 (JCS), as the coverage ingestion contract writes it: keys in UTF-16 code unit order, numbers as ECMAScript writes them (5.0 is 5), no white space. */
export const canon = (v) => JSON.stringify(sortKeys(v));
export const digestOf = (body) => `sha256:${createHash('sha256').update(canon(body)).digest('hex')}`;
/** The identity of an attempt across the peers of one Deployment. The peer-local attempt id is never part of it. */
export const keyOf = (r) => `${r.deployment_id}/${r.identity_id}/${r.client_attempt_id}`;

export function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-draft\.(\d+))?$/.exec(v ?? '');
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], draft: m[4] === undefined ? null : +m[4], text: v } : null;
}
/** Two peers read each other's records when the major numbers are equal and, for a draft, the versions are identical. */
export function compatible(mine, theirs) {
  const a = parseVersion(mine);
  const b = parseVersion(theirs);
  if (!a || !b || a.major !== b.major) return false;
  if (a.draft !== null || b.draft !== null) return a.text === b.text;
  return true;
}
const contractOf = (version) => `mecon-cross-peer-sends/${version}`;
const versionOf = (contract) => (typeof contract === 'string' ? contract.replace(/^mecon-cross-peer-sends\//, '') : null);

export class Peer {
  constructor(id, world, spec = {}) {
    this.id = id;
    this.world = world;
    this.version = spec.version ?? CONTRACT_VERSION;
    this.companions = new Set(spec.companions ?? []);
    this.gateways = new Set(spec.gateways ?? []);
    /** key -> Map(peer id -> record). The record of this peer's own id is authoritative; the others are copies, kept as received. */
    this.records = new Map();
    this.seq = 0;
    /** Test harness only: a peer whose decisions the case does not model (a newer implementation). It stores, publishes and forges records, and never decides. */
    this.inert = spec.inert === true;
    /** The assigned Companion of each attempt this peer accepted. Peer-local: it is never put in a record. */
    this.companionOf = new Map();
  }

  tierFor(companion) {
    if (companion !== undefined && this.companions.has(companion)) return TIERS.companion;
    return this.gateways.size > 0 ? TIERS.gateway : TIERS.none;
  }
  own(key) { return this.records.get(key)?.get(this.id); }
  others(key) { return [...(this.records.get(key) ?? new Map())].filter(([p]) => p !== this.id).map(([, r]) => r); }
  put(rec) {
    const key = keyOf(rec);
    if (!this.records.has(key)) this.records.set(key, new Map());
    this.records.get(key).set(rec.peer_id, rec);
  }
  touch(rec) { rec.rev += 1; }

  /** POST /send-attempts as the peer sees it. `dispatch: false` leaves an accepted attempt queued; `answer: 'lost'` accepts it and answers 503. */
  post(req, opt = {}) {
    const key = keyOf(req);
    const digest = digestOf(req.body);
    const mine = this.own(key);
    if (mine) return mine.body_digest === digest ? { status: 200, attempt: this.view(key) } : { status: CONFLICT_STATUS, error: 'idempotency_conflict' };
    const known = this.others(key);
    if (known.some((r) => r.body_digest !== digest)) return { status: CONFLICT_STATUS, error: 'idempotency_conflict' };
    if (known.length) return { status: 200, attempt: this.view(key) };
    this.seq += 1;
    const rec = {
      contract: contractOf(this.version), deployment_id: req.deployment_id, identity_id: req.identity_id, client_attempt_id: req.client_attempt_id,
      id: `${this.id}:${this.seq}`, body_digest: digest, peer_id: this.id, state: 'accepted', tier_at_accept: this.tierFor(req.companion),
      transmissions: 0, selection_rule: SELECTION_RULE, rev: 1,
    };
    this.companionOf.set(key, req.companion);
    this.put(rec);
    const out = opt.answer === 'lost' ? { status: 503, ambiguous: true } : { status: 201, attempt: this.view(key) };
    if (opt.dispatch !== false) this.dispatch(key);
    if (opt.answer !== 'lost') out.attempt = this.view(key);
    return out;
  }

  /** The Reader-visible attempt. A peer that never accepted it answers from the copies it holds and never from a guess. */
  view(key) {
    const all = [...(this.records.get(key) ?? new Map()).values()];
    if (!all.length) return null;
    const mine = this.own(key);
    const primary = mine ?? all.find((r) => r.state === 'transmitted') ?? all[0];
    const transmissions = all.reduce((n, r) => n + r.transmissions, 0);
    let status;
    if (all.some((r) => r.state === 'transmitted')) status = 'transmitted';
    else if (all.some((r) => r.state === 'conflicted') || all.some((r) => !KNOWN_STATES.includes(r.state))) status = 'unknown';
    else status = mine?.state === 'accepted' ? 'queued' : 'unknown';
    return {
      status, state: primary.state, transmissions, served_from: mine ? 'own' : 'remote',
      duplicate_transmission: all.filter((r) => r.transmissions > 0).length > 1,
      ...(mine?.superseded_by ? { superseded_by: mine.superseded_by } : {}),
    };
  }

  /** The origin the peer would transmit through now, for the attempt's companion. */
  originFor(rec) {
    if (this.companions.has(this.companionOf.get(keyOf(rec)))) return 'companion';
    if (this.gateways.size > 0) return 'gateway';
    return null;
  }

  /** Decides, from this peer's own record and the copies it holds, whether it transmits. Never asks another peer anything. */
  dispatch(key) {
    const rec = this.own(key);
    if (!rec) return { transmitted: false, reason: this.others(key).length ? 'remote_copy' : 'unknown_attempt' };
    if (rec.state === 'transmitted') return { transmitted: false, reason: 'already_transmitted' };
    if (rec.state === 'superseded') return { transmitted: false, reason: rec.superseded_reason };
    const others = this.others(key);
    if (others.some((r) => r.body_digest !== rec.body_digest)) {
      rec.state = 'conflicted';
      this.touch(rec);
      return { transmitted: false, reason: 'conflicted' };
    }
    if (others.some((r) => !compatible(this.version, versionOf(r.contract)))) return { transmitted: false, reason: 'incompatible_peer' };
    if (others.some((r) => !KNOWN_STATES.includes(r.state))) return { transmitted: false, reason: 'unknown_remote_state' };
    const winner = chooseTransmitter([rec, ...others]);
    if (winner && winner.peer_id !== this.id) {
      rec.state = 'superseded';
      rec.superseded_by = winner.peer_id;
      rec.superseded_reason = winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected';
      this.touch(rec);
      return { transmitted: false, reason: rec.superseded_reason };
    }
    const via = this.originFor(rec);
    if (!via) return { transmitted: false, reason: 'no_origin' };
    this.world.rf.push({ peer: this.id, key, via });
    rec.state = 'transmitted';
    rec.transmissions = 1;
    this.touch(rec);
    return { transmitted: true, via };
  }

  /** An origin connection of this peer changed: decide again each own accepted attempt. The published claim does not change. */
  originChanged() {
    const sent = [];
    for (const [key, byPeer] of this.records) {
      const rec = byPeer.get(this.id);
      if (!rec) continue;
      if (this.dispatch(key).transmitted) sent.push(rec.client_attempt_id);
    }
    return sent;
  }

  /** Keeps, per record, the higher revision; an own record is never replaced by a copy. Copies are stored as received, unknown fields included. */
  receive(snapshot) {
    for (const r of snapshot) {
      if (r.peer_id === this.id) continue;
      const held = this.records.get(keyOf(r))?.get(r.peer_id);
      if (!held || (r.rev ?? 0) > (held.rev ?? 0)) this.put(JSON.parse(JSON.stringify(r)));
    }
  }
  snapshot() { return [...this.records.values()].flatMap((m) => [...m.values()]); }
  /** Decides each attempt again after federation brought news. */
  reconcile() {
    const sent = [];
    if (this.inert) return sent;
    for (const key of [...this.records.keys()]) if (this.own(key) && this.dispatch(key).transmitted) sent.push(this.own(key).client_attempt_id);
    return sent;
  }
}

/** Rank of a claim made at acceptance: the Companion's holder, then a gateway's holder, then a peer that held no origin. */
const rank = (tier) => (tier === 0 ? 3 : tier);
/**
 * The deterministic choice, from fields that never change once a record is published. Among records that are `transmitted`,
 * the one with the lowest instance id (the attempt has been sent; nobody else may send it). Otherwise, among `accepted`
 * records, the best `tier_at_accept` (the Companion's holder before a gateway's holder before a peer with no origin),
 * then the lowest instance id. A peer's live connections do not enter. Instance ids are ASCII and compare by code point.
 */
export function chooseTransmitter(records) {
  const byId = (a, b) => (a.peer_id < b.peer_id ? -1 : a.peer_id > b.peer_id ? 1 : 0);
  const sent = records.filter((r) => r.state === 'transmitted').sort(byId);
  if (sent.length) return sent[0];
  const live = records.filter((r) => r.state === 'accepted').sort((a, b) => rank(a.tier_at_accept) - rank(b.tier_at_accept) || byId(a, b));
  return live[0] ?? null;
}

export class World {
  constructor(spec) {
    this.deployment_id = spec.deployment;
    for (const id of Object.keys(spec.peers)) if (!PEER_ID_PATTERN.test(id)) throw new Error(`instance id is not ASCII: ${id}`);
    this.rf = [];
    this.peers = Object.fromEntries(Object.entries(spec.peers).map(([id, p]) => [id, new Peer(id, this, p)]));
    this.links = new Set((spec.links ?? []).map(([a, b]) => linkKey(a, b)));
  }
  cut(a, b) { this.links.delete(linkKey(a, b)); }
  heal(a, b) { this.links.add(linkKey(a, b)); }
  /** One federation exchange: every pair with a link up swaps what it holds, simultaneously; then each peer decides again. */
  sync() {
    const ids = Object.keys(this.peers);
    const snaps = Object.fromEntries(ids.map((i) => [i, this.peers[i].snapshot()]));
    let delivered = 0;
    for (const a of ids) for (const b of ids) if (a !== b && this.links.has(linkKey(a, b))) { this.peers[b].receive(snaps[a]); delivered += snaps[a].length; }
    const sent = {};
    for (const i of ids) sent[i] = this.peers[i].reconcile();
    return { delivered, sent };
  }
  rfOf(key) { return this.rf.filter((t) => t.key === key); }
}
const linkKey = (a, b) => [a, b].sort().join('|');

export const request = (world, spec) => ({ deployment_id: world.deployment_id, identity_id: spec.identity ?? 'ident-1', client_attempt_id: spec.attempt, body: spec.body ?? { text: 'hello' }, companion: spec.companion });
