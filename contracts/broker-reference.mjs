// Reference models for the broker contract (broker/v1): a fake broker that applies the profile's ACL, transport,
// connection and limit rules, a fake device and a fake Backend that attach to one or two fake brokers. They are a
// harness for replaying broker/v1/cases, not a broker: a future implementation replays the same cases against
// itself. Everything is in memory, synchronous and deterministic.

export const CONTRACT_VERSION = '1.0.0-draft.2';
const SYSTEM_PREFIX = '$';

/** MQTT topic filter match (a `+` matches one level, `#` the rest; a `$` topic is not matched by a leading wildcard). */
export function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  if (t[0].startsWith(SYSTEM_PREFIX) && (f[0] === '+' || f[0] === '#')) return false;
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/** Whether every topic the request filter could match lies inside the ACL pattern. */
export function aclCovers(acl, request) {
  const a = acl.split('/');
  const r = request.split('/');
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '#') return true;
    if (i >= r.length || r[i] === '#') return false;
    if (a[i] === '+') continue;
    if (r[i] !== a[i]) return false;
  }
  return a.length === r.length;
}

/** The ACL a login gets: lists of patterns, from the profile's role tables. */
export function expandAcl(role, login) {
  if (role === 'tap') return { publish: [], subscribe: ['mecon/#'] };
  if (role === 'device') {
    const root = `mecon/${login.device_id}`;
    return { publish: [`${root}/resp`, `${root}/status`, `${root}/probe`, `${root}/ev/+`], subscribe: [`${root}/req`, `${root}/probe`] };
  }
  const ids = login.device_ids ?? [];
  return {
    publish: ids.map((d) => `mecon/${d}/req`),
    subscribe: ids.flatMap((d) => [`mecon/${d}/resp`, `mecon/${d}/status`, `mecon/${d}/ev/+`]),
  };
}

export const REPUBLISH_S = 300;
export const STALE_AFTER_S = 2 * REPUBLISH_S;
const TLS_ORDER = ['1.0', '1.1', '1.2', '1.3'];
const tlsAtLeast = (v, min) => TLS_ORDER.indexOf(v) >= TLS_ORDER.indexOf(min);

export class FakeBroker {
  /** @param {string} name  @param {object} world fixtures world  @param {object} config a profile of broker/v1 */
  constructor(name, world, config) {
    this.name = name;
    this.world = world;
    this.config = config;
    this.conns = new Map(); // client id -> { login, acl, will, subs: [], listener }
    this.retained = new Map();
    this.log = [];
    this.now = 0;
  }

  login(username) { return this.world.logins.find((l) => l.username === username && (!l.brokers || l.brokers.includes(this.name))); }

  connect({ client, username, credential, transport, tls_version: tlsVersion, will, listener, keepalive_s: keepalive = 20 }) {
    const plain = transport === 'tcp_plain' || transport === 'ws_plain';
    if (plain && !this.config.allow_plain) return { accepted: false, reason: 'tls_required', closed: [] };
    if (!plain && !tlsAtLeast(tlsVersion ?? '1.2', this.config.min_tls)) return { accepted: false, reason: 'tls_version', closed: [] };
    const login = this.login(username);
    if (!login || login.credential !== credential) return { accepted: false, reason: 'not_authorized', closed: [] };
    if (client !== username) return { accepted: false, reason: 'client_id_mismatch', closed: [] };
    const acl = expandAcl(login.role, login);
    if (will && !acl.publish.some((p) => topicMatches(p, will.topic))) return { accepted: false, reason: 'will_not_authorized', closed: [] };
    const closed = [];
    const old = this.conns.get(client);
    if (old) { closed.push(client); this.drop(client, false); }
    this.conns.set(client, { login, acl, will, subs: [], listener, transport, keepalive, lostAt: null });
    return { accepted: true, closed };
  }

  /** Remove a connection; an unclean close publishes its will. */
  drop(client, clean) {
    const c = this.conns.get(client);
    if (!c) return { will_published: false };
    this.conns.delete(client);
    if (!clean && c.will) {
      this.deliver(c.will.topic, c.will.payload, c.will.retain);
      return { will_published: true };
    }
    return { will_published: false };
  }

  publish({ client, topic, payload, bytes, retain = false }) {
    const c = this.conns.get(client);
    if (!c) return { acknowledged: false, delivered_to: [], reason: 'not_connected' };
    if (/[+#]/.test(topic)) return { acknowledged: false, delivered_to: [], reason: 'invalid_topic', closed: [client], ...this.close(client) };
    const size = bytes ?? Buffer.byteLength(payload ?? '');
    if (size > this.config.max_payload_bytes) return { acknowledged: false, delivered_to: [], reason: 'payload_too_large', closed: [client], ...this.close(client) };
    if (!c.acl.publish.some((p) => topicMatches(p, topic))) return { acknowledged: true, delivered_to: [], reason: 'not_authorized' };
    return { acknowledged: true, delivered_to: this.deliver(topic, payload, retain) };
  }

  close(client) { this.drop(client, false); return {}; }

  deliver(topic, payload, retain) {
    if (retain) { if (payload === '' || payload === undefined) this.retained.delete(topic); else this.retained.set(topic, payload); }
    const to = [];
    for (const [id, c] of this.conns) {
      if (c.subs.some((f) => topicMatches(f, topic))) { to.push(id); c.listener?.({ broker: this.name, topic, payload, retained: false }); }
    }
    return to;
  }

  subscribe({ client, filter }) {
    const c = this.conns.get(client);
    if (!c) return { granted: false, reason: 'not_connected' };
    if (!c.acl.subscribe.some((p) => aclCovers(p, filter))) return { granted: false, reason: 'not_authorized' };
    c.subs.push(filter);
    for (const [topic, payload] of this.retained) {
      if (topicMatches(filter, topic)) c.listener?.({ broker: this.name, topic, payload, retained: true });
    }
    return { granted: true };
  }

  /** The client's network link dropped with no DISCONNECT; the broker finds out after 1.5 keepalive intervals. */
  markLost(client) { const c = this.conns.get(client); if (c) c.lostAt = this.now; }

  /** Moves the clock and expires every connection silent for 1.5 keepalive intervals. */
  tick(now) {
    this.now = now;
    const out = [];
    for (const [id, c] of [...this.conns]) {
      if (c.lostAt !== null && now - c.lostAt >= 1.5 * c.keepalive) out.push([id, this.drop(id, false)]);
    }
    return out;
  }

  /** The broker's own keepalive expiry of a connection nobody closed. */
  expire(client) { return this.drop(client, false); }

  /** A restart: connections vanish with no will; retained messages and subscriptions are gone. */
  restart() {
    const closed = [...this.conns.keys()];
    this.conns.clear();
    this.retained.clear();
    return { closed };
  }

  sessionsOf(client) { return this.conns.has(client) ? 1 : 0; }
}

/** A device that holds one broker connection at a time. */
export class FakeDevice {
  constructor(id, world, brokers) {
    this.id = id;
    this.world = world;
    this.brokers = brokers;
    this.spec = world.devices.find((d) => d.id === id);
    this.on = null;
    this.stale = new Set(); // brokers still holding a session the device walked away from
    this.requests = [];
    this.kind = this.spec.kind ?? 'device';
    this.epoch = this.spec.epoch;
    this.seq = {};
  }

  get topicRoot() { return `mecon/${this.spec.device_id}`; }

  connect(brokerName, { transport = 'tls', tls_version: tlsVersion = '1.3' } = {}) {
    if (this.on && this.on !== brokerName) this.disconnect(true);
    const b = this.brokers[brokerName];
    const will = { topic: `${this.topicRoot}/status`, payload: '{"online":false}', retain: true, qos: this.kind === 'device' ? 1 : 0 };
    const r = b.connect({ keepalive_s: this.kind === 'device' ? 20 : 30, client: this.spec.username, username: this.spec.username, credential: this.spec.credential, transport, tls_version: tlsVersion, will, listener: (m) => { if (this.on === m.broker && m.topic.endsWith('/req')) this.requests.push(JSON.parse(m.payload).id); } });
    if (!r.accepted) return r;
    this.on = brokerName;
    this.stale.delete(brokerName);
    b.subscribe({ client: this.spec.username, filter: `${this.topicRoot}/req` });
    this.status(brokerName);
    return r;
  }

  /** The retained online status: the device adds its profile and TLS mode, the Connector sends online only. */
  status(brokerName = this.on) {
    const payload = this.kind === 'device' ? '{"online":true,"profile":1,"tls":"verified"}' : '{"online":true}';
    return this.brokers[brokerName].publish({ client: this.spec.username, topic: `${this.topicRoot}/status`, payload, retain: true });
  }

  /** A deliberate close is a plain DISCONNECT: no will, and a device publishes nothing first, so its retained
   *  online status stays. A Connector releases explicitly: it publishes offline before it disconnects. */
  disconnect(clean) {
    if (!this.on) return {};
    if (clean && this.kind === 'connector') this.brokers[this.on].publish({ client: this.spec.username, topic: `${this.topicRoot}/status`, payload: '{"online":false}', retain: true });
    const r = this.brokers[this.on].drop(this.spec.username, clean);
    this.on = null;
    return r;
  }

  /** The device vanishes from the network: its session stays at the broker until the broker expires it. */
  vanish() {
    if (!this.on) return;
    this.brokers[this.on].markLost(this.spec.username);
    this.stale.add(this.on);
    this.on = null;
  }

  emit(stream, { seq, epoch } = {}) {
    const next = seq ?? (this.seq[stream] = (this.seq[stream] ?? 0) + 1);
    this.seq[stream] = Math.max(this.seq[stream] ?? 0, next);
    const payload = JSON.stringify({ ev: stream, epoch: epoch ?? this.epoch, seq: next, usig: 'synthetic' });
    if (!this.on) return { published: false };
    const r = this.brokers[this.on].publish({ client: this.spec.username, topic: `${this.topicRoot}/ev/${stream}`, payload });
    return { published: true, broker: this.on, delivered_to: r.delivered_to };
  }

  respond(requestId) {
    if (!this.on) return { published: false };
    const payload = JSON.stringify({ id: requestId, usig: 'synthetic' });
    const r = this.brokers[this.on].publish({ client: this.spec.username, topic: `${this.topicRoot}/resp`, payload });
    return { published: true, broker: this.on, delivered_to: r.delivered_to };
  }
}

/** A Backend instance attached to any number of brokers. */
export class FakeBackend {
  constructor(name, world, brokers, clock = () => 0) {
    this.name = name;
    this.world = world;
    this.brokers = brokers;
    this.clock = clock;
    this.spec = world.logins.find((l) => l.username === name);
    this.attached = new Set();
    this.seen = new Set();
    this.observations = [];
    this.duplicates = 0;
    this.presence = {}; // device_id -> { broker: { online, order } }
    this.tick = 0;
    this.commands = {}; // request id -> { published_to: [], device }
    this.requestsReceived = {};
    this.published = [];
  }

  attach(brokerName, opts = {}) {
    const b = this.brokers[brokerName];
    const r = b.connect({ client: this.name, username: this.name, credential: this.spec.credential, transport: opts.transport ?? 'tls', tls_version: opts.tls_version ?? '1.3', listener: (m) => this.onMessage(m) });
    if (!r.accepted) return r;
    this.attached.add(brokerName);
    for (const id of this.spec.device_ids) {
      for (const f of [`mecon/${id}/resp`, `mecon/${id}/status`, `mecon/${id}/ev/+`]) b.subscribe({ client: this.name, filter: f });
    }
    return r;
  }

  closedBy(brokerName) {
    this.attached.delete(brokerName);
    for (const p of Object.values(this.presence)) delete p[brokerName];
  }

  detach(brokerName) {
    this.brokers[brokerName].drop(this.name, true);
    this.attached.delete(brokerName);
    for (const p of Object.values(this.presence)) delete p[brokerName];
  }

  onMessage({ broker, topic, payload, retained }) {
    const [, device, kind, name] = topic.split('/');
    let body;
    try { body = JSON.parse(payload); } catch { return; }
    if (kind === 'status') {
      // A retained copy carries no age and a fresh subscriber is handed the old one as if it were new: it is
      // never a fresh sighting. Only a live status, received while the subscription has been continuous, is.
      const p = (this.presence[device] ??= {});
      const on = body.online === true;
      p[broker] = { online: on, confirmed: on && !retained, fresh_at: on && !retained ? this.clock() : null, retained_at: on && retained ? this.clock() : null, order: ++this.tick };
      return;
    }
    const key = kind === 'ev' ? `${device}|${name}|${body.epoch}|${body.seq}` : `${device}|resp|${body.id}`;
    if (this.seen.has(key)) { this.duplicates++; return; }
    this.seen.add(key);
    this.observations.push({ device, kind, name: name ?? null, broker, key });
  }

  /** Brokers that count the device online: confirmed by a live status, and heard from within twice the 300 s
   *  republish period; and of those only the latest, since a device holds one connection. */
  alive(device) {
    const up = Object.entries(this.presence[device] ?? {}).filter(([b, x]) => this.attached.has(b) && x.online && x.confirmed && this.clock() - x.fresh_at <= STALE_AFTER_S);
    up.sort((a, b) => b[1].fresh_at - a[1].fresh_at || b[1].order - a[1].order);
    return up.slice(0, 1).map(([b]) => b);
  }

  online(device) { return this.alive(device).length > 0; }

  /** online, unknown or offline. Unknown is a device seen only through a retained online status, for as long as a
   *  connected device's next live republish could still be on its way (2 x 300 s from receipt). */
  state(device) {
    if (this.online(device)) return 'online';
    const unknown = Object.entries(this.presence[device] ?? {}).some(([b, x]) => this.attached.has(b) && x.online && !x.confirmed && this.clock() - x.retained_at <= STALE_AFTER_S);
    return unknown ? 'unknown' : 'offline';
  }

  /** The one broker a request for this device goes to, or null. */
  chooseBroker(device) { return this.alive(device)[0] ?? null; }

  sendCommand(device, requestId, { explicit_retry: retry = false } = {}) {
    if (this.commands[requestId] && !retry) return { published: false, reason: 'already_attempted' };
    const target = this.chooseBroker(device);
    if (!target) return { published: false, reason: this.state(device) === 'unknown' ? 'presence_unknown' : 'no_online_broker' };
    const topic = `mecon/${device}/req`;
    const retain = false;
    const r = this.brokers[target].publish({ client: this.name, topic, payload: JSON.stringify({ id: requestId, usig: 'synthetic' }), retain });
    const rec = (this.commands[requestId] ??= { device, published_to: [] });
    rec.published_to.push(target);
    this.published.push({ broker: target, topic, retain });
    return { published: true, broker: target, delivered_to: r.delivered_to };
  }
}
