// Reference model for the broker discovery and failover contract (broker-discovery/v1): the advertisement filter,
// the certificate check, and a selector that chooses the one active broker of a device or a transparent Connector.
// It is a harness for replaying broker-discovery/v1/cases, not an implementation: a future one replays the same
// cases through its own adapter. The selector drives the fake device and fake brokers of broker-reference.mjs, so
// what a Backend sees of a switch is the broker/v1 behaviour, unchanged. Everything is in memory, synchronous and
// deterministic: time moves one second per tick and delays carry no jitter.

import { FakeDevice } from '../broker-reference.mjs';

export const CONTRACT_VERSION = '1.0.0-draft.1';
export const SERVICE = '_secure-mqtt._tcp';
export const SUPPORTED_MAJOR = '1';

/** Values the reference runs with. They are drafts: the contract fixes the rules, not these numbers (open items). */
export const PARAMS = {
  backoff_base_s: 1,
  backoff_max_s: 60,
  cooldown_base_s: 60,
  cooldown_max_s: 3600,
  stable_after_s: 30,
  hold_down_s: 60,
  failback_max_s: 3600,
  max_candidates: 6,
  max_anchors: 6,
  drop_retry_s: 5,
};

/** Link-local or private address: the only addresses a LAN candidate may name. */
export function isLocalAddress(addr) {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const v6 = addr.toLowerCase();
  if (!/^[0-9a-f:]+$/.test(v6) || !v6.includes(':')) return false;
  return /^fe[89ab][0-9a-f]:/.test(v6) || /^f[cd][0-9a-f]{2}:/.test(v6);
}

/** What a client does with one DNS-SD advertisement. Returns { accepted, reason } or { goodbye: true }. */
export function evaluateAdvert(adv, lan) {
  if (!lan) return { accepted: false, reason: 'no_lan_profile' };
  if (adv.service !== SERVICE) return { accepted: false, reason: 'wrong_service' };
  if (adv.v !== undefined && adv.v !== SUPPORTED_MAJOR) return { accepted: false, reason: 'unsupported_version' };
  if (adv.site !== lan.site) return { accepted: false, reason: 'deployment_mismatch' };
  if (!Number.isInteger(adv.port) || adv.port < 1 || adv.port > 65535) return { accepted: false, reason: 'bad_port' };
  if (typeof adv.addr !== 'string' || !isLocalAddress(adv.addr)) return { accepted: false, reason: 'address_not_local' };
  if (adv.ttl === 0) return { goodbye: true };
  return { accepted: true };
}

/** The certificate check. A certificate is { issuer, names, not_before, not_after }; `issuer: 'self'` is self-signed.
 *  The name checked is the one provisioned for the broker, never one the advertisement carries. */
export function verifyCert(cert, expectedName, anchors, now, timeTrusted = true) {
  if (!cert) return { ok: false, reason: 'no_certificate' };
  if (!anchors.includes(cert.issuer)) return { ok: false, reason: 'untrusted_issuer' };
  if (!cert.names.includes(expectedName)) return { ok: false, reason: 'name_mismatch' };
  if (timeTrusted && (now < cert.not_before || now > cert.not_after)) return { ok: false, reason: 'expired' };
  return { ok: true };
}

export class FakeSelector {
  /**
   * @param {object} setup { device, lan: null | { name, site, anchors }, brokers: ['cloud', 'proxy'], time_trusted }
   * @param {object} world the fixtures world
   * @param {object} brokers FakeBroker by name
   * @param {object} params PARAMS
   */
  constructor(setup, world, brokers, params = PARAMS) {
    this.world = world;
    this.p = params;
    this.dev = new FakeDevice(setup.device, world, brokers);
    this.lan = setup.lan ? { name: setup.lan.name, site: setup.lan.site, anchors: [...setup.lan.anchors] } : null;
    this.probe = setup.probe !== false;
    this.retryInPlace = setup.restart_retry === true;
    this.hold = null;
    this.counter = 0;
    this.internet = setup.brokers ?? ['cloud', 'proxy'];
    this.timeTrusted = setup.time_trusted !== false;
    this.now = 0;
    this.candidates = new Map(); // key -> { key, addr, port, host, expires }
    this.ignored = []; // { id, reason }
    this.rejected = {}; // key -> reason, the latest verification refusal
    this.down = new Set(); // endpoint keys the client cannot reach
    this.flaps = []; // { target, up_s, down_s, from }
    this.fails = {};
    this.cool = {};
    this.unstable = {};
    this.active = null; // { key, broker, kind, since }
    this.lastKey = null;
    this.log = []; // { at, kind, to }
    this.inflight = [];
    this.uncertain = 0;
    this.republished = 0;
    this.attempts = {};
    this.endpointCredentials = 0; // credentials a verified-but-not-a-broker endpoint received
    this.rfTx = 0;
    this.seenRequests = 0;
  }

  // ---- discovery --------------------------------------------------------------------------------------------

  advertise(adv) {
    const r = evaluateAdvert(adv, this.lan);
    const key = `${adv.addr}:${adv.port}`;
    if (r.goodbye) { this.candidates.delete(key); return { accepted: false, goodbye: true }; }
    if (!r.accepted) { this.ignored.push({ id: adv.id, reason: r.reason }); return r; }
    if (!this.candidates.has(key) && this.candidates.size >= this.p.max_candidates) {
      this.ignored.push({ id: adv.id, reason: 'candidate_limit' });
      return { accepted: false, reason: 'candidate_limit' };
    }
    this.candidates.set(key, { key, addr: adv.addr, port: adv.port, host: adv.host, expires: this.now + adv.ttl });
    return { accepted: true, key };
  }

  withdraw(key) { this.candidates.delete(key); }

  // ---- order and checks -------------------------------------------------------------------------------------

  /** Trusted LAN first, then the configured primary, then the secondary. */
  order() {
    // Candidates exist only for a client with a LAN profile (advertise refuses the rest).
    const lan = [...this.candidates.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).map((c) => ({ key: `lan:${c.key}`, kind: 'lan', broker: 'lan', c }));
    // Among equal LAN candidates the one in use stays first: a client never switches between equals.
    const cur = lan.findIndex((t) => t.key === this.active?.key);
    if (cur > 0) lan.unshift(...lan.splice(cur, 1));
    const net = this.internet.map((n, i) => ({ key: n, kind: i === 0 ? 'primary' : 'secondary', broker: n }));
    return [...lan, ...net];
  }

  isDown(t) { return this.down.has(t.kind === 'lan' ? t.c.addr : t.broker); }

  endpoint(t) { return t.kind === 'lan' ? this.world.endpoints[t.c.addr] : this.world.internet[t.broker]; }

  anchorsFor(t) { return t.kind === 'lan' ? this.lan.anchors : this.world.internet[t.broker].anchors; }

  nameFor(t) { return t.kind === 'lan' ? this.lan.name : this.world.internet[t.broker].name; }

  delay(kind, fails) {
    const tls = kind === 'tls';
    const base = tls ? this.p.cooldown_base_s : this.p.backoff_base_s;
    const cap = tls ? this.p.cooldown_max_s : this.p.backoff_max_s;
    return Math.min(cap, base * 2 ** Math.max(0, fails - 1));
  }

  /** Reachability and the certificate. No MQTT CONNECT and no credential: this is also the failback probe. */
  check(t) {
    this.attempts[t.key] = (this.attempts[t.key] ?? 0) + 1;
    if (this.isDown(t)) return { ok: false, kind: 'network' };
    const ep = this.endpoint(t);
    const v = verifyCert(ep?.cert ? this.world.certs[ep.cert] : null, this.nameFor(t), this.anchorsFor(t), this.now, this.timeTrusted);
    if (!v.ok) { this.rejected[t.key] = v.reason; return { ok: false, kind: 'tls', reason: v.reason }; }
    delete this.rejected[t.key];
    return { ok: true };
  }

  failed(t, r) {
    this.fails[t.key] = (this.fails[t.key] ?? 0) + 1;
    this.cool[t.key] = this.now + this.delay(r.kind, this.fails[t.key]);
  }

  // ---- connecting -------------------------------------------------------------------------------------------

  open(t, kind) {
    const ep = this.endpoint(t);
    if (!ep.broker) { this.endpointCredentials++; return { ok: false, kind: 'refused' }; }
    const r = this.dev.connect(ep.broker);
    if (!r.accepted) return { ok: false, kind: 'auth', reason: r.reason };
    this.dropInflight();
    this.active = { key: t.key, broker: ep.broker, kind: t.kind, since: this.now, anchor: t.kind === 'lan' ? this.world.certs[ep.cert].issuer : null };
    this.log.push({ at: this.now, kind, to: t.key });
    this.lastKey = t.key;
    return { ok: true };
  }

  dropInflight() {
    // An unacknowledged publish has an unknown outcome. It is counted and forgotten, never published again.
    this.uncertain += this.inflight.length;
    this.inflight = [];
  }

  /** The connection to the active broker ended without a DISCONNECT from this client (broker restart or lost link). */
  lost(cause) {
    const a = this.active;
    if (!a) return;
    if (cause === 'restart') this.dev.on = null; else this.dev.vanish();
    this.dropInflight();
    const heldFor = this.now - a.since;
    if (heldFor >= this.p.stable_after_s) {
      this.cool[a.key] = this.now + this.p.backoff_base_s; // stable: its counts were reset by the tick
      if (this.retryInPlace && cause === 'restart') this.hold = { key: a.key, until: this.now + this.p.drop_retry_s };
    }
    else { this.fails[a.key] = (this.fails[a.key] ?? 0) + 1; this.unstable[a.key] = (this.unstable[a.key] ?? 0) + 1; this.cool[a.key] = this.now + this.delay('network', this.fails[a.key]); }
    this.active = null;
  }

  connectNext() {
    let list = this.order();
    if (this.hold) {
      if (this.now < this.hold.until) return; // retry the same broker in place first
      const i = list.findIndex((t) => t.key === this.hold.key);
      this.cool[this.hold.key] = 0;
      if (i > 0) list.unshift(...list.splice(i, 1));
      this.hold = null;
    }
    for (const t of list) {
      if ((this.cool[t.key] ?? 0) > this.now) continue;
      const r = this.check(t);
      if (r.ok) {
        const o = this.open(t, this.lastKey === null ? 'initial' : this.lastKey === t.key ? 'reconnect' : 'failover');
        if (o.ok) return;
        this.failed(t, o);
        continue;
      }
      this.failed(t, r);
    }
  }

  holdFor(t) { return Math.min(this.p.failback_max_s, this.p.hold_down_s * 2 ** (this.unstable[t.key] ?? 0)); }

  failback() {
    const order = this.order();
    const here = order.findIndex((t) => t.key === this.active.key);
    for (const t of order.slice(0, Math.max(here, 0))) {
      if ((this.cool[t.key] ?? 0) > this.now) continue;
      if (this.now - this.active.since < this.holdFor(t)) continue;
      if (!this.probe) {
        // Break before make: close cleanly, try the better broker; on failure it cools down and the next connects.
        this.dev.disconnect(true);
        this.dropInflight();
        this.active = null;
        const r = this.check(t);
        if (!r.ok) { this.failed(t, r); this.connectNext(); return; }
        const o = this.open(t, 'failback');
        if (!o.ok) { this.failed(t, o); this.connectNext(); }
        return;
      }
      const r = this.check(t);
      if (!r.ok) { this.failed(t, r); return; }
      const o = this.open(t, 'failback');
      if (!o.ok) { this.failed(t, o); this.active = null; }
      return;
    }
  }

  // ---- time -------------------------------------------------------------------------------------------------

  tick() {
    this.now += 1;
    for (const [k, c] of this.candidates) if (c.expires <= this.now) this.candidates.delete(k);
    for (const f of this.flaps) {
      const phase = (this.now - f.from) % (f.up_s + f.down_s);
      if (phase < f.up_s) this.down.delete(f.target); else this.down.add(f.target);
    }
    if (this.active) {
      const t = this.order().find((x) => x.key === this.active.key);
      const gone = t ? this.isDown(t) : this.down.has(this.active.broker);
      if (gone) this.lost('link');
    }
    if (!this.active) this.connectNext(); else this.failback();
    if (this.active && this.now - this.active.since === this.p.stable_after_s) { this.fails[this.active.key] = 0; this.unstable[this.active.key] = 0; }
  }

  /** The broker the client is on restarted: every connection closed with no will. */
  brokerRestarted(name) {
    if (this.active?.broker !== name) return;
    this.lost('restart');
    this.connectNext(); // the lost broker is cooling down, so the next in order is tried at once
  }

  // ---- trust management -------------------------------------------------------------------------------------

  /** The signed management path: possible only through a live broker connection, never from the LAN advertisement. */
  provisionTrust({ add = [], remove = [], replace = null, signature = 'valid', counter } = {}) {
    if (!this.lan) return { accepted: false, reason: 'no_lan_profile' };
    if (!this.active) return { accepted: false, reason: 'no_management_path' };
    if (signature !== 'valid') return { accepted: false, reason: 'bad_signature' };
    const n = counter ?? this.counter + 1;
    if (n <= this.counter) return { accepted: false, reason: 'replayed_update' };
    const inUse = this.active.kind === 'lan' ? this.active.anchor : null;
    if (inUse && (remove.includes(inUse) || replace?.old === inUse)) return { accepted: false, reason: 'profile_in_use' };
    let next;
    if (replace) {
      if (!this.lan.anchors.includes(replace.old)) return { accepted: false, reason: 'unknown_anchor' };
      next = [...new Set(this.lan.anchors.map((a) => (a === replace.old ? replace.new : a)))];
    } else {
      next = [...new Set([...this.lan.anchors, ...add])].filter((a) => !remove.includes(a));
    }
    if (next.length > this.p.max_anchors) return { accepted: false, reason: 'trust_set_full' };
    if (next.length === 0) return { accepted: false, reason: 'last_anchor' };
    this.lan.anchors = next;
    this.counter = n;
    return { accepted: true };
  }

  // ---- publishing and requests -------------------------------------------------------------------------------

  emit(stream, { seq, epoch, ack = true } = {}) {
    const r = this.dev.emit(stream, { seq, epoch });
    if (r.published && !ack) this.inflight.push({ stream, seq: this.dev.seq[stream] });
    return r;
  }

  ack() { this.inflight = []; }

  /** Each request delivered to the device is run once and transmits once. Whether the real request id cache survives a
   *  switch is not modelled: the contract asserts only that a switch itself transmits nothing. */
  processRequests() {
    const reqs = this.dev.requests;
    while (this.seenRequests < reqs.length) { this.seenRequests++; this.rfTx++; }
  }

  view() {
    const sessions = this.dev.brokers ? Object.keys(this.dev.brokers).filter((n) => this.dev.brokers[n].sessionsOf(this.dev.spec.username)).sort() : [];
    const gaps = [];
    const sw = this.log.filter((l) => l.kind === 'failback' || l.kind === 'failover');
    const fb = this.log.filter((l) => l.kind === 'failback');
    for (let i = 1; i < fb.length; i++) gaps.push(fb[i].at - fb[i - 1].at);
    const spaced = this.log.every((l, i) => l.kind !== 'failback' || l.at - this.log[i - 1].at >= this.p.hold_down_s);
    return {
      now: this.now,
      active: this.active?.key ?? null,
      active_kind: this.active?.kind ?? null,
      candidates: [...this.candidates.keys()].sort(),
      ignored: Object.fromEntries(this.ignored.map((i) => [i.id, i.reason])),
      rejected: { ...this.rejected },
      switches: this.log.map((l) => `${l.kind}:${l.to}`),
      switch_count: sw.length,
      gaps_nondecreasing: gaps.every((g, i) => i === 0 || g >= gaps[i - 1]),
      failbacks_after_hold_down: spaced,
      failback_count: fb.length,
      client_session: this.dev.on,
      sessions,
      credentials_leaked: this.endpointCredentials,
      uncertain: this.uncertain,
      republished: this.republished,
      attempts: { ...this.attempts },
      fails: { ...this.fails },
      unstable: { ...this.unstable },
      lan_anchors: this.lan ? [...this.lan.anchors] : null,
      lan_profile: this.active?.anchor ?? null,
      rf_tx: this.rfTx,
      epoch: this.dev.epoch,
      topic_root: this.dev.topicRoot,
      emitted: { ...this.dev.seq },
    };
  }
}
