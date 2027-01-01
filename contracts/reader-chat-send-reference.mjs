// A reference model of the Reader API's chat send extensions (reader-api/v1, draft 12): the fake Backend the
// extension's cases are executed against in contracts/. It is not an implementation of the Backend and proves only that
// the written rules and the cases agree. It models: identities with a primary and a send authorization, the native
// payload budget counted in UTF-8 bytes with its overhead, region scopes (never widened), the Backend path and the
// direct path, a local send report reconciled with the Backend's own record of the same key without a second message
// or a second transmission, and the refusals that record nothing. It also models the relay path: when the sending
// identity's own Companion is offline, the Backend transmits the packet through a repeater of the caller's own fleet,
// never another fleet's, and says which. `extensions: false` models a draft 11 Backend and `relay: false` a Backend
// that serves the extensions without the relay path; the compatibility tests use them to show that a client that gates
// on the capability still works against either.
import { createHash } from 'node:crypto';

// The major version only: the draft number is stated in reader-api/v1/openapi.yaml (info.version) and nowhere else.
export const CONTRACT_VERSION = 'mecon-reader-api/1';
export const SEND_AUTHORIZATIONS = ['authorized', 'receive_only', 'device_absent'];
/** Refusal codes the extensions add, each with the status it is answered with. */
export const REFUSALS = {
  identity_receive_only: 403,
  identity_device_absent: 403,
  over_budget: 422,
  scope_not_available: 422,
  path_conflict: 409,
};
const SEND_MEMBERS = ['client_draft_id', 'client_attempt_id', 'identity_id', 'target', 'content'];
const REPORT_MEMBERS = ['client_draft_id', 'client_attempt_id', 'identity_id', 'target', 'content', 'local_path', 'status', 'sent_at'];
const HASH_IN = /^[0-9A-Fa-f]{16}$/;
const REPORT_STATUSES = ['transmitted', 'acked', 'timed_out', 'failed', 'unknown'];
/** Why a relay is not available for a send, beside the reasons the send itself is refused for. */
export const RELAY_REASONS = ['own_companion_available', 'no_eligible_relay', 'duty_cycle_hold'];

/** The packet hash as the Backend keeps it: exactly 16 uppercase hex digits, whatever case a route reports it in. */
export const normaliseHash = (h) => h.toUpperCase();

/** The payload type of a TRACE packet, the one type whose hash also takes the path length (draft 26). */
export const PAYLOAD_TYPE_TRACE = 0x09;

/**
 * The packet hash of a received packet (draft 26): SHA-256 over the payload type as one byte, then, only for a TRACE
 * packet, the one-byte path length, then the payload bytes (not the header, the transport codes or the path); the first
 * 8 bytes of the digest as 16 uppercase hex digits. The route, the path and the signal do not enter, so one packet
 * heard by several routes has one hash.
 */
export function packetHash(payloadType, payload, pathLen) {
  if (!Number.isInteger(payloadType) || payloadType < 0 || payloadType > 0x0f) throw new RangeError('payload type is 0 to 15');
  if (!(payload instanceof Uint8Array)) throw new TypeError('payload is bytes');
  const parts = [Uint8Array.of(payloadType)];
  if (payloadType === PAYLOAD_TYPE_TRACE) {
    if (!Number.isInteger(pathLen) || pathLen < 0 || pathLen > 0xff) throw new RangeError('a TRACE packet has a path length of 0 to 255');
    parts.push(Uint8Array.of(pathLen));
  }
  parts.push(payload);
  return createHash('sha256').update(Buffer.concat(parts)).digest('hex').slice(0, 16).toUpperCase();
}

/** The bytes a text takes as the native packet counts it: UTF-8. A character is 1 to 4 bytes. */
export const textBytes = (s) => new TextEncoder().encode(s).length;

/** The window within which a report with no packet evidence may be linked to a transmission the Backend observed. */
export const LINK_WINDOW_S = 60;

/**
 * The scopes a world offers for a target kind, narrowest first. The default is the fleet's configured default scope
 * for that kind when the fleet has one and it is offered for the target, and otherwise the narrowest scope offered.
 * `wider_than_default` marks the scopes that are broader than the default.
 */
export function scopesFor(world, kind, fleet) {
  const all = Object.entries(world.scopes).filter(([, s]) => s.targets.includes(kind)).sort((a, b) => a[1].breadth - b[1].breadth);
  const configured = world.fleet_default_scopes?.[fleet]?.[kind];
  const dflt = all.find(([name]) => name === configured) ?? all[0];
  return all.map(([name, s]) => ({ name, ...s, default: name === dflt[0], wider_than_default: s.breadth > dflt[1].breadth }));
}

/** The budget of one send: the native payload less the overhead, in UTF-8 bytes. */
export function budgetFor(world, identity, kind, scope) {
  const r = world.radio;
  const overhead = {
    sender_label_bytes: kind === 'channel' ? textBytes(identity.sender_label) + r.label_separator_bytes : 0,
    scope_bytes: scope.scope_bytes,
    framing_bytes: r.framing_bytes,
  };
  const max = r.native_payload_bytes - overhead.sender_label_bytes - overhead.scope_bytes - overhead.framing_bytes;
  return { unit: 'bytes', encoding: 'utf-8', max_bytes: max, native_payload_bytes: r.native_payload_bytes, overhead };
}

const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
const digest = (v) => createHash('sha256').update(canon(v)).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const id64 = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 128;
const validContent = (c) => isObj(c) && Object.keys(c).sort().join() === 'kind,text' && c.kind === 'text' && typeof c.text === 'string' && c.text.length >= 1;
/** The Idempotency-Key header must equal the client attempt id. */
const keyMatches = (req, b) => req.headers?.['Idempotency-Key'] === b.client_attempt_id;
/** The refusal of an identity that may not send: 403, naming why, never retryable. */
const denial = (auth) => err(403, auth === 'receive_only' ? 'identity_receive_only' : 'identity_device_absent');

export class ChatBackend {
  constructor(world, { extensions = true, foldDMs = false, relay = true } = {}) {
    this.world = world;
    this.relay = extensions && relay; // false: a Backend with the extensions and without the relay path
    this.online = new Map(Object.entries(world.devices).map(([n, d]) => [n, d.reachable !== false])); // device -> reachable now
    this.exhausted = new Set(); // repeaters with no duty-cycle time left (the truth)
    this.known = new Set(); // repeaters the Backend has seen refuse for duty, and has not seen regain time
    this.moved = new Map(); // device -> the fleet that owns it now, null when no fleet of the world does
    this.heardOnAir = new Set(); // repeaters whose next relay send is answered "already heard"
    this.foldDMs = foldDMs; // true: one conversation per contact for all of a user's identities; false: one per identity and contact
    this.tick = 0;
    this.extensions = extensions;
    this.sessions = new Map(); // client -> user name
    this.switches = { transmission: 'on', ...world.switches };
    this.n = 0;
    this.ids = new Map(); // symbolic name -> opaque id
    this.names = new Map(); // opaque id -> symbolic name
    this.attempts = new Map(); // `${user}/${client_attempt_id}` -> record
    this.byId = new Map(); // server id -> record
    this.radio = []; // transmissions the Backend made: { key }
    this.messages = new Map(); // conversation key -> [message]
    this.conversations = new Map(); // key -> { id, user, identity, target }
    for (const m of world.messages) {
      const user = Object.keys(world.users).find((u) => world.users[u].identities.includes(m.identity));
      const kind = m.peer ? 'contact' : 'channel';
      const conv = this.conversation(user, m.identity, kind, m.peer ?? m.channel);
      this.addMessage(conv, { direction: m.direction, text: m.text, sourcePath: 'backend', attemptId: null, identity: m.identity });
    }
  }

  mint(prefix) { return `${prefix}_${(++this.n).toString(36)}_${createHash('sha256').update(String(this.n) + prefix).digest('hex').slice(0, 10)}`; }
  idOf(name, prefix = 'ref') {
    if (!this.ids.has(name)) { const id = this.mint(prefix); this.ids.set(name, id); this.names.set(id, name); }
    return this.ids.get(name);
  }
  nameOf(id) { return this.names.get(id); }

  // ---- the world as the caller sees it
  user(name) { return this.world.users[name]; }
  identitiesOf(user) { return this.user(user).identities.map((n) => ({ name: n, ...this.world.identities[n] })); }
  /** The primary identity: the lowest-id sendable identity of the user (the first created, so the first listed). */
  primaryOf(user) { return this.identitiesOf(user).find((i) => this.authorization(i) === 'authorized') ?? null; }
  authorization(identity) {
    if (!this.extensions) return identity.can_send ? 'authorized' : 'receive_only';
    return identity.send_authorization;
  }
  pathsOf(identity) {
    const a = this.authorization(identity);
    const reason = a === 'receive_only' ? 'identity_receive_only' : a === 'device_absent' ? 'identity_device_absent' : null;
    const backend = a !== 'authorized' ? { state: 'unavailable', reason } : this.switches.sending === 'off' ? { state: 'unavailable', reason: 'sending_disabled' } : { state: 'available', reason: null };
    const direct = a !== 'authorized' ? { state: 'not_permitted', device_id: null, reason } : { state: 'permitted', device_id: identity.device ? this.idOf(identity.device, 'dev') : null, reason: null };
    return { backend, direct };
  }
  /** The Companions that hold a contact: only a send through one of them can reach it. */
  holders(name) { const c = this.world.contacts[name]; return [c.held_by, ...(c.also_held_by ?? [])].filter((d) => this.world.devices[d]?.inventory_read !== false); }
  visibleContact(user, name) { const f = this.user(user).fleet; const c = this.world.contacts[name]; return c && Object.values(this.world.users).some((u) => u.fleet === f && this.holders(name).some((d) => u.devices.includes(d))) ? c : null; }
  visibleChannel(user, name) { const c = this.world.channels[name]; return c && c.fleets.includes(this.user(user).fleet) ? c : null; }
  targetName(user, target) {
    const name = this.nameOf(target?.id);
    if (!name) return null;
    if (target.kind === 'contact') return this.visibleContact(user, name) ? name : null;
    if (target.kind === 'channel') return this.visibleChannel(user, name) ? name : null;
    return null;
  }

  /** The fleet a device belongs to: a repeater names it, a Companion has its user's. */
  deviceFleet(name) {
    const d = this.world.devices[name];
    if (this.moved.has(name)) return this.moved.get(name);
    return d.fleet ?? Object.values(this.world.users).find((u) => u.devices.includes(name))?.fleet;
  }
  /** The repeaters that may carry a send of this user: repeaters of the user's own fleet that are online. */
  eligibleRelays(user) {
    return Object.keys(this.world.devices).filter((n) => this.world.devices[n].role === 'repeater' && this.deviceFleet(n) === this.user(user).fleet && this.online.get(n));
  }
  /** How a send of this identity is carried: by its own Companion, by a relay origin, or by nothing that is eligible. */
  route(user, ident) {
    if (!this.relay || this.online.get(ident.device)) return { kind: 'own' };
    // Prefer a repeater not known to be out of duty-cycle time; when none is known to have time, take the first.
    const eligible = this.eligibleRelays(user);
    const origin = eligible.find((n) => !this.known.has(n)) ?? eligible[0];
    return origin ? { kind: 'relay', origin } : { kind: 'none' };
  }
  originBody(name) { return { id: this.idOf(name, 'dev'), label: this.world.devices[name].label }; }

  conversation(user, identity, kind, targetName) {
    // A channel conversation belongs to the caller and is under the caller's primary identity (see `Conversation`).
    const ident = kind === 'channel' ? (this.primaryOf(user)?.name ?? identity) : identity;
    const key = this.foldDMs && kind === 'contact' ? `${user}|${kind}|${targetName}` : `${ident}|${kind}|${targetName}`;
    if (!this.conversations.has(key)) {
      this.conversations.set(key, { key, id: this.mint('cnv'), user, identity: ident, kind, targetName, activity: 0 });
      this.messages.set(key, []);
    }
    return this.conversations.get(key);
  }
  addMessage(conv, m) {
    const msg = { message_id: this.mint('msg'), direction: m.direction, text: m.text, source_path: m.sourcePath, attempt_id: m.attemptId, observed: !!m.observed, observedAt: m.observedAt ?? null, fromReport: !!m.fromReport, sentAt: m.sentAt ?? null, packetHash: m.packetHash ?? null, heard: m.heard ?? null, relay: m.relay };
    msg.identity = m.identity ?? conv.identity;
    conv.activity = ++this.tick;
    this.messages.get(conv.key).unshift(msg);
    return msg;
  }

  // ---- runner actions
  action(name, args) {
    if (name === 'sign-in') { this.sessions.set(args.client, args.user); return; }
    if (name === 'set-switch') { this.switches[args.switch] = args.value; return; }
    if (name === 'set-reachability') {
      if (!this.online.has(args.device)) throw new Error(`unknown device ${args.device}`);
      this.online.set(args.device, args.value === 'online');
      this.releaseHeld();
      return;
    }
    if (name === 'set-owner') {
      if (this.world.devices[args.device]?.role !== 'repeater') throw new Error(`${args.device} is not a repeater`);
      this.moved.set(args.device, args.fleet === 'shared' ? null : args.fleet);
      this.releaseHeld();
      return;
    }
    if (name === 'expire-held') { for (const rec of this.byId.values()) if (rec.held) this.lose(rec); return; }
    if (name === 'set-already-heard') {
      if (this.world.devices[args.device]?.role !== 'repeater') throw new Error(`${args.device} is not a repeater`);
      this.heardOnAir.add(args.device);
      return;
    }
    if (name === 'set-duty-cycle') {
      if (this.world.devices[args.device]?.role !== 'repeater') throw new Error(`${args.device} is not a repeater`);
      if (args.value === 'exhausted') { this.exhausted.add(args.device); return; }
      this.exhausted.delete(args.device);
      this.known.delete(args.device);
      this.releaseHeld();
      return;
    }
    if (name === 'transmit-pending') { for (const rec of this.byId.values()) if (rec.pending && !rec.held) this.tryTransmit(rec); return; }
    if (name === 'observe-echo' || name === 'observe-echo-lower' || name === 'observe-ack') {
      // An observed packet is matched to a message by its packet hash, never by its text. A route reports the hash in
      // either case; the Backend normalises it to uppercase before it is the merge key.
      const hash = normaliseHash(name === 'observe-echo-lower' ? args.packet_hash.toLowerCase() : args.packet_hash);
      if (name === 'observe-ack') {
        const rec = [...this.attempts.values()].find((r) => r.path === 'backend' && r.packetHash === hash && !r.pending);
        if (rec && rec.kind === 'contact') rec.acked = true;
        return;
      }
      // Whatever created the message (a transmission, a report or an observation), one message holds this hash.
      const msg = [...this.messages.values()].flat().find((m) => m.direction === 'outbound' && m.packetHash === hash);
      if (!msg) return;
      msg.heard ??= { count: 0, first_heard_at: null };
      msg.heard.count += 1;
      msg.heard.first_heard_at ??= '2030-01-01T00:00:01Z';
      return;
    }
    if (name === 'observe-outbound') {
      const user = Object.keys(this.world.users).find((u) => this.world.users[u].identities.includes(args.identity));
      const conv = this.conversation(user, args.identity, 'contact', args.peer);
      const hash = normaliseHash(args.packet_hash);
      const list = this.messages.get(conv.key);
      // The observation merges into a message that already holds its hash (a transmission, or a report that carried
      // it); the first observation marks it observed, a later one is an echo and raises `heard`. With no hash match, a
      // report that carried none and has the same text inside the window is linked, oldest first. Otherwise it is new.
      const byHash = list.find((m) => m.direction === 'outbound' && m.packetHash === hash);
      const byWindow = byHash ? undefined : [...list].reverse().find((m) => m.fromReport && m.packetHash === null && !m.observed && m.text === args.text
        && Math.abs(Date.parse(m.sentAt) - Date.parse('2030-01-01T00:00:00Z')) <= LINK_WINDOW_S * 1000);
      const hit = byHash ?? byWindow;
      if (hit) {
        hit.packetHash = hash;
        if (!hit.observed) { hit.observed = true; hit.observedAt = '2030-01-01T00:00:00Z'; }
        else { hit.heard ??= { count: 0, first_heard_at: null }; hit.heard.count += 1; hit.heard.first_heard_at ??= '2030-01-01T00:00:01Z'; }
        return;
      }
      this.addMessage(conv, { direction: 'outbound', text: args.text, sourcePath: 'unknown', attemptId: null, identity: args.identity, observed: true, observedAt: '2030-01-01T00:00:00Z', packetHash: hash });
      return;
    }
    throw new Error(`unknown action ${name}`);
  }

  // ---- operations
  handle(client, req) {
    const user = this.sessions.get(client);
    const ops = {
      getSession: () => this.getSession(user), listIdentities: () => this.listIdentities(user), listContacts: () => this.listContacts(user),
      listChannels: () => this.listChannels(user), listConversations: () => this.listConversations(user),
      listMessages: () => this.listMessages(user, req), getSendOptions: () => this.getSendOptions(user, req),
      createSendAttempt: () => this.createSendAttempt(user, req), getSendAttempt: () => this.getSendAttempt(user, req),
      reportLocalSend: () => this.reportLocalSend(user, req),
    };
    const op = ops[req.operation];
    if (!op) throw new Error(`the reference does not serve ${req.operation}`);
    if (!user) return err(401, 'unauthenticated');
    if (!this.extensions && ['getSendOptions', 'reportLocalSend'].includes(req.operation)) return err(404, 'not_found');
    return op();
  }

  getSession(user) {
    const caps = { devices: 'available', messaging: 'available', send: this.switches.sending === 'off' ? 'unavailable' : 'available', events: 'available', observations: 'unavailable' };
    if (this.extensions) caps.send_extensions = 'available';
    return ok(200, { user: { id: this.idOf(user, 'usr'), display_name: this.user(user).display_name }, capabilities: caps, contract_version: '1.0', csrf_token: 'csrf_synthetic_0123456789abcdef', expires_at: '2030-01-31T00:00:00Z' });
  }

  identityBody(i, user) {
    const out = { id: this.idOf(i.name, 'idn'), display_name: i.display_name, public_key_prefix: i.public_key_prefix, device_id: i.device ? this.idOf(i.device, 'dev') : null, can_send: this.authorization(i) === 'authorized' && this.switches.sending !== 'off' };
    if (this.extensions) {
      out.primary = this.primaryOf(user)?.name === i.name;
      out.send_authorization = this.authorization(i);
      const p = this.pathsOf(i);
      out.paths = { backend: p.backend.state, direct: p.direct.state };
    }
    return out;
  }
  listIdentities(user) { return ok(200, { items: this.identitiesOf(user).map((i) => this.identityBody(i, user)), next_cursor: null, as_of: '2030-01-01T00:00:00Z' }); }
  listContacts(user) {
    const items = Object.keys(this.world.contacts).filter((n) => this.visibleContact(user, n)).map((n) => ({ id: this.idOf(n, 'cnt'), display_name: this.world.contacts[n].display_name, public_key_prefix: this.world.contacts[n].public_key_prefix, kind: this.world.contacts[n].kind, last_heard_at: null }));
    return ok(200, { items, next_cursor: null, as_of: '2030-01-01T00:00:00Z' });
  }
  listChannels(user) {
    const items = Object.keys(this.world.channels).filter((n) => this.visibleChannel(user, n)).map((n) => ({ id: this.idOf(n, 'chn'), name: this.world.channels[n].name, visibility: this.world.channels[n].visibility }));
    return ok(200, { items, next_cursor: null, as_of: '2030-01-01T00:00:00Z' });
  }
  listConversations(user) {
    const items = [...this.conversations.values()].filter((c) => c.user === user).map((c) => ({
      id: c.id, identity_id: this.idOf(c.identity, 'idn'), target: { kind: c.kind, id: c.kind === 'contact' ? this.idOf(c.targetName, 'cnt') : this.idOf(c.targetName, 'chn') },
      title: c.targetName, unread_count: 0, last_activity_at: '2030-01-01T00:00:00Z', activity: c.activity }));
    items.sort((a, b) => b.activity - a.activity);
    for (const x of items) delete x.activity;
    return ok(200, { items, next_cursor: null, as_of: '2030-01-01T00:00:00Z' });
  }
  listMessages(user, req) {
    const c = [...this.conversations.values()].find((x) => x.id === req.path?.conversation_id && x.user === user);
    if (!c) return err(404, 'not_found');
    const items = this.messages.get(c.key).map((m) => ({
      message_id: m.message_id, conversation_id: c.id, identity_id: c.kind === 'contact' ? this.idOf(m.identity, 'idn') : null, direction: m.direction,
      source_path: m.source_path, observed_at: '2030-01-01T00:00:00Z', content: { kind: 'text', text: m.text }, attempt_id: m.attempt_id, sender_label: null,
      ...(this.extensions && m.packetHash ? { packet_hash: m.packetHash, ...(m.heard ? { heard: { ...m.heard } } : {}) } : {}),
      ...(this.relay && m.relay !== undefined ? { relay_origin: m.relay ? this.originBody(m.relay) : null } : {}) }));
    return ok(200, { items, next_cursor: null, as_of: '2030-01-01T00:00:00Z' });
  }

  /** Resolves the identity and target of a request, or the 404 that hides them. */
  resolve(user, identityId, target) {
    const ident = this.identitiesOf(user).find((i) => this.idOf(i.name, 'idn') === identityId);
    if (!ident) return { fail: err(404, 'not_found') };
    const tname = this.targetName(user, target);
    if (!tname) return { fail: err(404, 'not_found') };
    return { ident, tname };
  }

  getSendOptions(user, req) {
    const q = req.query ?? {};
    if (!id64(q.identity_id) || !['contact', 'channel'].includes(q.target_kind) || !id64(q.target_id) || ('scope_id' in q && !id64(q.scope_id))) return err(422, 'invalid');
    const target = { kind: q.target_kind, id: q.target_id };
    const r = this.resolve(user, q.identity_id, target);
    if (r.fail) return r.fail;
    const { ident } = r;
    const auth = this.authorization(ident);
    const paths = this.pathsOf(ident);
    // The read is per target: a contact the identity's Companion does not hold cannot be sent to by either path.
    if (auth === 'authorized' && target.kind === 'contact' && !this.holders(r.tname).includes(ident.device)) {
      paths.direct = { state: 'not_permitted', device_id: paths.direct.device_id, reason: 'contact_not_held' };
      if (paths.backend.state === 'available') paths.backend = { state: 'unavailable', reason: 'contact_not_held' };
    }
    if (this.relay) {
      const route = this.route(user, ident);
      const refused = paths.backend.state === 'unavailable' ? paths.backend.reason : null;
      if (route.kind === 'none' && !refused) paths.backend = { state: 'unavailable', reason: 'no_eligible_relay' };
      paths.relay = refused ? { state: 'unavailable', reason: refused }
        : route.kind === 'own' ? { state: 'unavailable', reason: 'own_companion_available' }
          : route.kind === 'relay' ? { state: 'available', reason: this.known.has(route.origin) ? 'duty_cycle_hold' : null } : { state: 'unavailable', reason: 'no_eligible_relay' };
    }
    const base = { identity_id: q.identity_id, target, send_authorization: auth, paths, as_of: '2030-01-01T00:00:00Z' };
    if (auth !== 'authorized') return ok(200, { ...base, scope_id: null, scopes: [], budget: null });
    const scopes = scopesFor(this.world, target.kind, this.user(user).fleet);
    const chosen = q.scope_id === undefined ? scopes.find((s) => s.default) : scopes.find((s) => this.idOf(`scope/${s.name}`, 'scp') === q.scope_id);
    if (!chosen) return err(422, 'scope_not_available');
    return ok(200, { ...base, scope_id: this.idOf(`scope/${chosen.name}`, 'scp'), scopes: scopes.map((s) => ({ id: this.idOf(`scope/${s.name}`, 'scp'), label: s.label, breadth: s.breadth, default: s.default, wider_than_default: s.wider_than_default })), budget: budgetFor(this.world, ident, target.kind, chosen) });
  }

  validSend(b) {
    if (!isObj(b)) return false;
    const allowed = this.extensions ? [...SEND_MEMBERS, 'scope_id'] : SEND_MEMBERS;
    if (!SEND_MEMBERS.every((k) => k in b) || !Object.keys(b).every((k) => allowed.includes(k))) return false;
    if (![b.client_draft_id, b.client_attempt_id, b.identity_id].every(id64) || !isObj(b.target) || !['contact', 'channel'].includes(b.target.kind) || !id64(b.target.id)) return false;
    if ('scope_id' in b && !id64(b.scope_id)) return false;
    return validContent(b.content);
  }

  createSendAttempt(user, req) {
    const b = req.body;
    if (!this.validSend(b) || !keyMatches(req, b)) return err(422, 'invalid');
    // The caller's own attempt under this key first: a repeat of an accepted send is never refused for what changed since.
    const key = `${user}/${b.client_attempt_id}`;
    const held = this.attempts.get(key);
    const d = digest(b);
    if (held) {
      if (held.path !== 'backend') return err(409, 'path_conflict');
      return held.digest === d ? ok(200, this.attemptBody(held)) : err(409, 'conflict');
    }
    const r = this.resolve(user, b.identity_id, b.target);
    if (r.fail) return r.fail;
    if (this.switches.sending === 'off') return err(403, 'sending_disabled');
    const { ident } = r;
    if (this.extensions) {
      const auth = this.authorization(ident);
      if (auth !== 'authorized') return denial(auth);
    } else if (!ident.can_send) return err(403, 'forbidden');
    let scope = null;
    if (this.extensions) {
      const scopes = scopesFor(this.world, b.target.kind, this.user(user).fleet);
      scope = b.scope_id === undefined ? scopes.find((s) => s.default) : scopes.find((s) => this.idOf(`scope/${s.name}`, 'scp') === b.scope_id);
      if (!scope) return err(422, 'scope_not_available');
      const budget = budgetFor(this.world, ident, b.target.kind, scope);
      const used = textBytes(b.content.text);
      if (used > budget.max_bytes) return err(422, 'over_budget', { budget, used_bytes: used });
    }
    const rec = { path: 'backend', key, kind: b.target.kind, convArgs: [user, ident.name, b.target.kind, r.tname], text: b.content.text, packetHash: normaliseHash(createHash('sha256').update(key).digest('hex').slice(0, 16)), pending: true, acked: false, held: false, relay: null, id: this.mint('att'), digest: d, identity: ident.name, clientAttemptId: b.client_attempt_id, scope: scope ? this.idOf(`scope/${scope.name}`, 'scp') : null };
    this.attempts.set(key, rec);
    this.byId.set(rec.id, rec);
    // Everything above is checkable before the attempt row exists and is a 4xx with no row. A refusal at dispatch is a
    // recorded failed attempt answered 201: a direct message goes only through a Companion that holds the contact.
    if (this.extensions && b.target.kind === 'contact' && !this.holders(r.tname).includes(ident.device)) {
      rec.pending = false;
      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;
      return ok(201, this.attemptBody(rec));
    }
    // The relay path: when the identity's own Companion cannot send, the Backend carries the attempt through a
    // repeater of the caller's own fleet, by itself, or ends it failed when there is none. A repeater with no duty-cycle
    // time left holds the attempt; it is transmitted when the repeater has time again, never through another one.
    const route = this.route(user, ident);
    rec.ownUp = route.kind === 'own';
    if (route.kind === 'none') {
      rec.pending = false;
      rec.failed = `no_eligible_relay: ${ident.display_name}`;
      return ok(201, this.attemptBody(rec));
    }
    if (route.kind === 'relay') {
      rec.relay = route.origin;
    }
    if (this.switches.transmission === 'on') this.tryTransmit(rec);
    return ok(201, this.attemptBody(rec));
  }
  /**
   * The Backend sends the attempt. A repeater with no duty-cycle time left refuses it and the attempt is held for that
   * repeater: the Backend learns this from the refusal (it may also learn it from the repeater's own reports), never
   * before the attempt exists.
   */
  tryTransmit(rec) {
    if (rec.relay && this.exhausted.has(rec.relay)) { rec.held = true; this.known.add(rec.relay); return; }
    this.transmit(rec);
  }
  /** A held attempt is released only when its repeater is still owned by the sender's fleet, online and has time. */
  releaseHeld() {
    for (const rec of this.byId.values()) {
      if (!rec.held) continue;
      if (this.deviceFleet(rec.relay) !== this.user(rec.convArgs[0]).fleet) { this.fail(rec, `relay_no_longer_eligible: ${this.world.devices[rec.relay].label}`); continue; }
      if (!this.online.get(rec.relay) || this.exhausted.has(rec.relay)) continue;
      rec.held = false;
      if (this.switches.transmission === 'on') this.transmit(rec);
    }
  }
  fail(rec, detail) { rec.held = false; rec.pending = false; rec.failed = detail; }
  /** A held attempt whose hold outlived its lifetime ends failed, and is never sent through another origin. */
  lose(rec) { this.fail(rec, `relay_lost: ${this.world.devices[rec.relay].label}`); }
  /** The Backend transmits the attempt: one transmission, and from this moment one history message, heard or not. */
  transmit(rec) {
    rec.pending = false;
    rec.convKey = this.conversation(...rec.convArgs).key;
    this.radio.push({ key: rec.key, via: rec.relay, fleet: this.user(rec.convArgs[0]).fleet });
    this.addMessage(this.conversations.get(rec.convKey), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: rec.id, identity: rec.identity, packetHash: rec.packetHash, heard: this.takeAlreadyHeard(rec) ? { count: 1, first_heard_at: '2030-01-01T00:00:01Z' } : { count: 0, first_heard_at: null }, relay: this.relay ? rec.relay : undefined });
  }
  /** The repeater answered "already heard": the packet's hash is on air. The attempt is still transmitted; the hash is heard. */
  takeAlreadyHeard(rec) { return !!rec.relay && this.heardOnAir.delete(rec.relay); }
  attemptBody(rec) {
    const out = { id: rec.id, client_attempt_id: rec.clientAttemptId, path: 'backend', identity_id: this.idOf(rec.identity, 'idn'), status: rec.failed ? 'failed' : rec.held ? 'duty_held' : rec.pending ? 'queued' : rec.acked ? 'acked' : 'transmitted',
      status_evidence: { accepted_at: '2030-01-01T00:00:00Z', source: 'device', ...(rec.failed ? { detail: rec.failed } : {}),
        ...(rec.held ? { detail: `duty_cycle_hold: ${this.world.devices[rec.relay].label}` } : {}),
        ...(this.relay ? { relay_origin: rec.relay ? this.originBody(rec.relay) : null } : {}) }, created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:00Z' };
    if (this.extensions && rec.scope) out.scope_id = rec.scope;
    if (this.relay && rec.held) out.expires_at = '2030-01-01T01:00:00Z'; // the attempt's lifetime while it is held
    return out;
  }
  getSendAttempt(user, req) {
    const rec = this.byId.get(req.path?.attempt_id);
    if (!rec || rec.path !== 'backend' || this.user(user).identities.indexOf(rec.identity) < 0) return err(404, 'not_found');
    return ok(200, this.attemptBody(rec));
  }

  validReport(b) {
    if (!isObj(b) || !REPORT_MEMBERS.every((k) => k in b) || !Object.keys(b).every((k) => [...REPORT_MEMBERS, 'scope_id', 'packet_hash'].includes(k))) return false;
    if (![b.client_draft_id, b.client_attempt_id, b.identity_id].every(id64) || !isObj(b.target) || !['contact', 'channel'].includes(b.target.kind) || !id64(b.target.id)) return false;
    if ('packet_hash' in b && !HASH_IN.test(b.packet_hash)) return false;
    if (!['ble', 'usb'].includes(b.local_path) || !REPORT_STATUSES.includes(b.status) || typeof b.sent_at !== 'string' || Number.isNaN(Date.parse(b.sent_at))) return false;
    return validContent(b.content);
  }
  reportLocalSend(user, req) {
    const b = req.body;
    if (!this.validReport(b) || !keyMatches(req, b)) return err(422, 'invalid');
    const r = this.resolve(user, b.identity_id, b.target);
    if (r.fail) return r.fail;
    const { ident } = r;
    const key = `${user}/${b.client_attempt_id}`;
    const held = this.attempts.get(key);
    const d = digest(b);
    if (held) {
      if (held.path === 'backend') return err(409, 'path_conflict');
      return held.digest === d ? ok(200, this.recordBody(held)) : err(409, 'conflict');
    }
    const auth = this.authorization(ident);
    if (auth !== 'authorized') return denial(auth);
    const conv = this.conversation(user, ident.name, b.target.kind, r.tname);
    const list = this.messages.get(conv.key);
    // Only a send that went out (transmitted or acknowledged) is part of the history; a failed, timed-out or unknown
    // one is recorded and listed nowhere. A report is linked to a transmission the Backend observed only on packet
    // evidence: its packet hash, or without one the same text within a bounded window of its device time, oldest
    // unlinked first. Never by text alone.
    const wentOut = b.status === 'transmitted' || b.status === 'acked';
    const unlinked = [...list].reverse().filter((m) => m.observed && m.direction === 'outbound' && m.attempt_id === null);
    const seen = !wentOut ? undefined : 'packet_hash' in b ? unlinked.find((m) => m.packetHash === normaliseHash(b.packet_hash))
      : unlinked.find((m) => m.text === b.content.text && Math.abs(Date.parse(b.sent_at) - Date.parse(m.observedAt)) <= LINK_WINDOW_S * 1000);
    const rec = { path: b.local_path, key, id: this.mint('lsr'), digest: d, identity: ident.name, clientAttemptId: b.client_attempt_id, status: b.status, matched: !!seen, messageId: null };
    if (seen) { seen.attempt_id = rec.id; rec.messageId = seen.message_id; }
    else if (wentOut) { rec.messageId = this.addMessage(conv, { direction: 'outbound', text: b.content.text, sourcePath: b.local_path === 'ble' ? 'ble' : 'unknown', attemptId: rec.id, identity: ident.name, fromReport: true, sentAt: b.sent_at, packetHash: 'packet_hash' in b ? normaliseHash(b.packet_hash) : null }).message_id; }
    this.attempts.set(key, rec);
    this.byId.set(rec.id, rec);
    return ok(201, this.recordBody(rec));
  }
  recordBody(rec) {
    return { id: rec.id, client_attempt_id: rec.clientAttemptId, path: rec.path, identity_id: this.idOf(rec.identity, 'idn'), status: rec.status, matched: rec.matched, message_id: rec.messageId,
      backend_transmissions: 0, created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:00Z' };
  }

  /** The no-duplicate-RF invariant (cross-peer-sends xp-invariant), over every path: a key is transmitted at most once, and never when it holds a local report. */
  invariantErrors() {
    const out = [];
    const counts = new Map();
    for (const t of this.radio) counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
    for (const [key, n] of counts) {
      if (n > 1) out.push(`${key} was transmitted ${n} times`);
      if (this.attempts.get(key)?.path !== 'backend') out.push(`${key} holds a local report and the Backend transmitted it`);
    }
    // Only a repeater of the caller's own fleet ever relays, and only when the own Companion could not send.
    for (const t of this.radio) {
      if (t.via && (this.world.devices[t.via].role !== 'repeater' || this.deviceFleet(t.via) !== t.fleet)) out.push(`${t.key} was relayed through ${t.via}, which is not a repeater of the sender's fleet`);
      if (!t.via && this.relay && this.attempts.get(t.key)?.ownUp === false) out.push(`${t.key} was sent through an own Companion that was offline`);
    }
    for (const [key, rec] of this.attempts) if (rec.path === 'backend' && !rec.pending && !rec.failed && !counts.has(key)) out.push(`${key} is a Backend attempt that was never queued for transmission`);
    return out;
  }
  /** Messages in all conversations that share one attempt key more than once. */
  duplicateMessages() {
    const out = [];
    for (const [key, list] of this.messages) {
      const seen = new Map();
      for (const m of list) if (m.attempt_id) seen.set(m.attempt_id, (seen.get(m.attempt_id) ?? 0) + 1);
      for (const [a, n] of seen) if (n > 1) out.push(`${key}: attempt ${a} appears in ${n} messages`);
    }
    return out;
  }
}

const ok = (status, body) => ({ status, body });
const err = (status, code, extra = {}) => ({ status, body: { code, message: `${code} (synthetic)`, request_id: 'req_synthetic_ref', retryable: false, ...extra } });
