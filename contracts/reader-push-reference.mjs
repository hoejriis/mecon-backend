// A reference model of the Reader API's Web Push (reader-api/v1, draft 14): the fake Backend the extension's cases are
// executed against in contracts/. It is not an implementation of the Backend and proves only that the written rules and
// the cases agree. It models: the VAPID public key and its rotation; subscriptions bound to the session that registered
// them, following a renewed session and deleted when the session ends (logout, revocation, expiry); one owner per endpoint;
// the endpoint allowlist that keeps the Backend from calling arbitrary hosts; per-user preferences with a revision and a
// list of muted conversations; a test push; and the synthetic push service the Backend hands each push to, which the
// cases observe as `pushes`. Each push record is the payload (`PushPayload`) and the headers the push service sees. It
// extends the chat send reference, so a push is for a conversation and a message of that model. `push: false` models a
// draft 13 Backend, which a client that gates on the capability still works against.
import { createHash, createHmac } from 'node:crypto';
import { ChatBackend } from './reader-chat-send-reference.mjs';

// The major version only: the draft number is stated in reader-api/v1/openapi.yaml (info.version) and nowhere else.
export const CONTRACT_VERSION = 'mecon-reader-api/1';
export const PAYLOAD_MAX = 3000; // UTF-8 bytes of the JSON payload
export const MUTE_MAX = 500;
export const ENDPOINT_MAX = 2048;
export const TOPIC_LENGTH = 32;
export const TTL_MAX = 86400;
/** The operations that change something: they need a valid CSRF token and the Reader's own origin. */
export const PUSH_WRITE_OPERATIONS = ['createPushSubscription', 'deletePushSubscription', 'testPushSubscription', 'updatePushPreferences'];
export const PUSH_OPERATIONS = ['getPushKey', 'listPushSubscriptions', 'createPushSubscription', 'deletePushSubscription', 'testPushSubscription', 'getPushPreferences', 'updatePushPreferences'];
/** The fields of one observed push, as worlds.json declares them for the `pushes` observable. */
export const PUSH_FIELDS = ['/endpoint', '/kind', '/conversation_id', '/conversation_kind', '/sender_label', '/text', '/truncated', '/topic', '/urgency', '/ttl', '/bytes'];

const NOW = '2030-01-01T00:00:00Z';
const B64_87 = /^[A-Za-z0-9_-]{87}$/;
const B64_22 = /^[A-Za-z0-9_-]{22}$/;
// P-256 (SEC 2): the field prime and the curve's b; a is -3.
const P256_P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
/**
 * Whether a `p256dh` (87 base64url characters) is a key a push service can encrypt to (RFC 8291): an uncompressed P-256
 * point, 65 bytes with the prefix 0x04, both coordinates below the field prime, on the curve y^2 = x^3 - 3x + b.
 */
export function isP256Point(p256dh) {
  const raw = Buffer.from(p256dh, 'base64url');
  if (raw.length !== 65 || raw[0] !== 0x04) return false;
  const x = BigInt(`0x${raw.subarray(1, 33).toString('hex')}`);
  const y = BigInt(`0x${raw.subarray(33).toString('hex')}`);
  if (x >= P256_P || y >= P256_P) return false;
  return (y * y - (x * x * x - 3n * x + P256_B)) % P256_P === 0n;
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameKeys = (o, allowed) => isObj(o) && Object.keys(o).every((k) => allowed.includes(k));
const id128 = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 128;
const bytes = (s) => new TextEncoder().encode(s).length;
const ok = (status, body, headers) => ({ status, body, ...(headers ? { headers } : {}) });
const err = (status, code) => ({ status, body: { code, message: `${code} (synthetic)`, request_id: 'req_synthetic_ref', retryable: false } });
const throttled = () => ({ status: 429, headers: { 'retry-after': '30' }, body: { code: 'throttled', message: 'throttled (synthetic)', request_id: 'req_synthetic_ref', retryable: true } });
const b64 = (buf) => Buffer.from(buf).toString('base64url');

/**
 * Whether the Backend may send to this endpoint: `https`, a host on the allowlist, no user information, no port other
 * than 443, no fragment, at most 2048 characters. Returns the endpoint's origin, or null when it is refused.
 */
export function allowedEndpoint(endpoint, hosts) {
  if (typeof endpoint !== 'string' || endpoint.length > ENDPOINT_MAX) return null;
  let u;
  try { u = new URL(endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || endpoint.includes('#')) return null;
  if (u.port && u.port !== '443') return null;
  if (!hosts.includes(u.hostname)) return null;
  return `https://${u.hostname}`;
}

/** The longest prefix of `text` (whole characters) that keeps the payload within PAYLOAD_MAX bytes. */
export function fitText(base, text) {
  const size = (t) => bytes(JSON.stringify({ ...base, text: t, truncated: true }));
  if (size(text) <= PAYLOAD_MAX) return { text, truncated: false };
  const chars = [...text];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (size(chars.slice(0, mid).join('')) <= PAYLOAD_MAX) lo = mid; else hi = mid - 1; }
  return { text: chars.slice(0, lo).join(''), truncated: true };
}

export class PushBackend extends ChatBackend {
  constructor(world, { push = true, ...rest } = {}) {
    super(structuredClone(world), rest);
    this.push = push;
    this.hosts = this.world.push_hosts ?? [];
    this.sid = new Map(); // client -> session id
    this.sidN = 0;
    this.subs = new Map(); // subscription id -> { id, user, sid, endpoint, origin, keys, created }
    this.prefs = new Map(); // user -> { direct, channels, muted: [conversation id], revision }
    this.pushes = []; // what the push service accepted, in order
    this.gone = new Set(); // endpoints the push service answers 410 for
    this.keyN = 1;
    this.secret = createHash('sha256').update('synthetic topic secret').digest(); // the Backend's own; never sent
    this.sent = []; // every answer body, as sent
    this.pushSwitches = { web_push: 'on', push_throttle: 'off', ...(this.world.push_switches ?? {}) };
  }

  pushOn() { return this.push && this.pushSwitches.web_push === 'on'; }
  newSid() { return `sid_${++this.sidN}`; }
  keyId() { return `vapid_synthetic_${this.keyN}`; }
  publicKey() { return b64(Buffer.concat([Buffer.from([4]), createHash('sha512').update(this.keyId()).digest().subarray(0, 64)])); }
  prefsOf(user) {
    if (!this.prefs.has(user)) this.prefs.set(user, { direct: true, channels: false, muted: [], revision: 0 });
    return this.prefs.get(user);
  }
  endSession(client) {
    const sid = this.sid.get(client);
    for (const [id, s] of this.subs) if (s.sid === sid) this.subs.delete(id);
    this.sid.delete(client);
    this.sessions.delete(client);
  }
  /** The Topic for one user and conversation: a keyed hash under the Backend's secret, cut to 32 base64url characters. */
  topic(user, conv) { return createHmac('sha256', this.secret).update(`${user}|${conv.key}`).digest('base64url').slice(0, TOPIC_LENGTH); }

  deliver(sub, payload, headers) {
    if (this.gone.has(sub.endpoint)) { this.subs.delete(sub.id); return false; }
    const json = JSON.stringify(payload);
    this.pushes.push({ endpoint: sub.endpoint, user: sub.user, ...payload, ...headers, bytes: bytes(json), _keys: sub.keys });
    sub.lastDelivered = NOW;
    return true;
  }

  /** A new inbound message: one push to each live subscription of the user, when the preferences let it through. */
  inbound(user, conv, msg, senderLabel) {
    if (!this.pushOn()) return;
    const p = this.prefsOf(user);
    if (p.muted.includes(conv.id)) return;
    if (conv.kind === 'contact' ? !p.direct : !p.channels) return;
    const base = { v: 1, kind: 'message', conversation_id: conv.id, conversation_kind: conv.kind, sender_label: senderLabel, sent_at: NOW };
    const fit = fitText(base, msg.text);
    const payload = { ...base, text: fit.text, truncated: fit.truncated };
    for (const s of [...this.subs.values()]) if (s.user === user) this.deliver(s, payload, { topic: this.topic(user, conv), urgency: 'high', ttl: TTL_MAX });
  }

  // ---- runner actions
  action(name, args) {
    if (name === 'sign-in') { super.action(name, args); this.sid.set(args.client, this.newSid()); return; }
    if (name === 'renew-session') {
      // The same sign-in under a new session id: the subscriptions bound to the old id follow it.
      const old = this.sid.get(args.client);
      const fresh = this.newSid();
      for (const s of this.subs.values()) if (s.sid === old) s.sid = fresh;
      this.sid.set(args.client, fresh);
      return;
    }
    if (name === 'end-session') { this.endSession(args.client); return; } // revoked, or expired without renewal
    if (name === 'push-service-gone') { this.gone.add(args.endpoint); return; }
    if (name === 'rotate-push-key') { this.keyN += 1; return; }
    if (name === 'set-switch' && ['web_push', 'push_throttle'].includes(args.switch)) { this.pushSwitches[args.switch] = args.value; return; }
    if (name === 'receive-direct' || name === 'receive-channel') {
      const user = Object.keys(this.world.users).find((u) => this.world.users[u].identities.includes(args.identity));
      const kind = name === 'receive-direct' ? 'contact' : 'channel';
      const conv = this.conversation(user, args.identity, kind, args.peer ?? args.channel);
      const msg = this.addMessage(conv, { direction: 'inbound', text: args.text, sourcePath: 'backend', attemptId: null, identity: args.identity });
      const label = kind === 'contact' ? this.world.contacts[args.peer].display_name : args.sender_label;
      this.inbound(user, conv, msg, label);
      return;
    }
    super.action(name, args);
  }

  // ---- operations
  handle(client, req) {
    const mine = {
      getPushKey: (u) => this.getPushKey(u), listPushSubscriptions: (u) => this.listPushSubscriptions(u, client),
      createPushSubscription: (u) => this.createPushSubscription(u, client, req), deletePushSubscription: (u) => this.deletePushSubscription(u, req),
      testPushSubscription: (u) => this.testPushSubscription(u, req), getPushPreferences: (u) => this.getPushPreferences(u),
      updatePushPreferences: (u) => this.updatePushPreferences(u, req),
    };
    const user = this.sessions.get(client);
    let res;
    if (req.operation === 'logout') {
      if (!user) res = err(401, 'unauthenticated');
      else if (['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');
      else if (req.origin === 'foreign') res = err(403, 'origin_rejected');
      else { this.endSession(client); res = { status: 204, body: null }; }
    } else if (!mine[req.operation]) {
      res = super.handle(client, req);
      if (req.operation === 'getSession' && res.status === 200 && this.push) res.body.capabilities.web_push = this.pushOn() ? 'available' : 'unavailable';
    } else if (!user) res = err(401, 'unauthenticated');
    else if (!this.pushOn()) res = err(404, 'not_found');
    else if (PUSH_WRITE_OPERATIONS.includes(req.operation) && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');
    else if (PUSH_WRITE_OPERATIONS.includes(req.operation) && req.origin === 'foreign') res = err(403, 'origin_rejected');
    else res = mine[req.operation](user);
    this.sent.push(JSON.stringify(res.body ?? null));
    return res;
  }

  getPushKey() { return ok(200, { public_key: this.publicKey(), key_id: this.keyId() }); }

  subBody(s, client) {
    return { id: s.id, endpoint_origin: s.origin, current: s.sid === this.sid.get(client), created_at: s.created, last_delivered_at: s.lastDelivered ?? null };
  }
  listPushSubscriptions(user, client) {
    const items = [...this.subs.values()].filter((s) => s.user === user).map((s) => this.subBody(s, client));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  createPushSubscription(user, client, req) {
    const b = req.body;
    if (!sameKeys(b, ['endpoint', 'keys', 'expiration_time', 'key_id']) || typeof b.endpoint !== 'string' || b.endpoint.length < 9) return err(422, 'invalid');
    if (!sameKeys(b.keys, ['p256dh', 'auth']) || !B64_87.test(b.keys.p256dh ?? '') || !B64_22.test(b.keys.auth ?? '')) return err(422, 'invalid');
    if (!isP256Point(b.keys.p256dh)) return err(422, 'invalid');
    if (b.expiration_time !== undefined && b.expiration_time !== null && !(Number.isInteger(b.expiration_time) && b.expiration_time >= 0)) return err(422, 'invalid');
    if (b.key_id !== undefined && b.key_id !== this.keyId()) return err(422, 'invalid');
    const origin = allowedEndpoint(b.endpoint, this.hosts);
    if (!origin) return err(422, 'push_endpoint_rejected');
    const held = [...this.subs.values()].find((s) => s.endpoint === b.endpoint);
    if (held && held.user === user) {
      held.keys = { ...b.keys };
      held.sid = this.sid.get(client);
      return ok(200, this.subBody(held, client));
    }
    if (held) this.subs.delete(held.id); // the browser changed hands: the previous user's subscription goes
    const s = { id: this.mint('psub'), user, sid: this.sid.get(client), endpoint: b.endpoint, origin, keys: { ...b.keys }, created: NOW };
    this.subs.set(s.id, s);
    return ok(201, this.subBody(s, client));
  }
  ownSub(user, req) {
    const id = req.path?.subscription_id;
    if (!id128(id)) return null;
    const s = this.subs.get(id);
    return s && s.user === user ? s : null;
  }
  deletePushSubscription(user, req) {
    const s = this.ownSub(user, req);
    if (!s) return err(404, 'not_found');
    this.subs.delete(s.id);
    return { status: 204, body: null };
  }
  testPushSubscription(user, req) {
    const s = this.ownSub(user, req);
    if (!s) return err(404, 'not_found');
    if (this.pushSwitches.push_throttle === 'on') return throttled();
    this.deliver(s, { v: 1, kind: 'test', sent_at: NOW }, { topic: null, urgency: 'normal', ttl: TTL_MAX });
    return ok(202, { subscription_id: s.id, accepted_at: NOW });
  }
  prefsBody(p) { return { direct: p.direct, channels: p.channels, muted_conversation_ids: [...p.muted], revision: p.revision }; }
  getPushPreferences(user) { return ok(200, this.prefsBody(this.prefsOf(user))); }
  updatePushPreferences(user, req) {
    const b = req.body;
    if (!sameKeys(b, ['direct', 'channels', 'muted_conversation_ids', 'expected_revision'])) return err(422, 'invalid');
    if (!['direct', 'channels', 'muted_conversation_ids'].some((k) => k in b)) return err(422, 'invalid');
    for (const k of ['direct', 'channels']) if (k in b && typeof b[k] !== 'boolean') return err(422, 'invalid');
    if ('expected_revision' in b && !(Number.isInteger(b.expected_revision) && b.expected_revision >= 0)) return err(422, 'invalid');
    if ('muted_conversation_ids' in b) {
      const m = b.muted_conversation_ids;
      if (!Array.isArray(m) || m.length > MUTE_MAX || new Set(m).size !== m.length || !m.every(id128)) return err(422, 'invalid');
      const mine = new Set([...this.conversations.values()].filter((c) => c.user === user).map((c) => c.id));
      if (!m.every((id) => mine.has(id))) return err(422, 'invalid');
    }
    const p = this.prefsOf(user);
    if ('expected_revision' in b && b.expected_revision !== p.revision) return err(409, 'revision_conflict');
    const next = { direct: b.direct ?? p.direct, channels: b.channels ?? p.channels, muted: b.muted_conversation_ids ? [...b.muted_conversation_ids] : p.muted };
    const changed = next.direct !== p.direct || next.channels !== p.channels || next.muted.join('\n') !== p.muted.join('\n');
    if (changed) Object.assign(p, next, { revision: p.revision + 1 });
    return ok(200, this.prefsBody(p));
  }

  // ---- observation
  observe(name) {
    if (name !== 'pushes') throw new Error(`the reference offers no observable ${name}`);
    return this.pushes.map(({ user, _keys, ...rest }) => rest);
  }

  // ---- what no case can forget
  /** Every rule a single push must keep, checked after every step. */
  pushLeaks() {
    const out = [];
    // Every id the Backend minted that a reader could see: users, identities, contacts, conversations, messages.
    const ids = [...this.ids.values(), ...[...this.conversations.values()].map((c) => c.id), ...[...this.messages.values()].flat().map((m) => m.message_id)];
    for (const p of this.pushes) {
      if (p.bytes > PAYLOAD_MAX) out.push(`a push of ${p.bytes} bytes`);
      if (p.topic !== null && (typeof p.topic !== 'string' || p.topic.length > TOPIC_LENGTH || ids.some((id) => p.topic.includes(id)))) out.push('a Topic that is not opaque');
      const body = JSON.stringify({ ...p, endpoint: undefined, _keys: undefined, topic: undefined });
      if (body.includes(p._keys.auth) || body.includes(p._keys.p256dh)) out.push('a push carries a subscription key');
      if (p.kind === 'message') {
        const conv = [...this.conversations.values()].find((c) => c.id === p.conversation_id);
        if (!conv || conv.user !== p.user) out.push('a push for a conversation its user cannot read');
      }
    }
    for (const body of this.sent) for (const s of this.allKeys()) if (body.includes(s.auth)) out.push('a subscription auth secret appears in an answer');
    return out;
  }
  allKeys() { return [...this.subs.values()].map((s) => s.keys); }
  subscriptionInvariants() {
    const out = [];
    const endpoints = new Set();
    const live = new Set(this.sid.values());
    for (const s of this.subs.values()) {
      if (endpoints.has(s.endpoint)) out.push(`two subscriptions for one endpoint ${s.endpoint}`);
      endpoints.add(s.endpoint);
      if (!live.has(s.sid)) out.push(`a subscription outlives its session (${s.id})`);
      if (!allowedEndpoint(s.endpoint, this.hosts)) out.push(`a subscription to an endpoint the Backend may not call (${s.endpoint})`);
    }
    return out;
  }
  invariantErrors() { return [...super.invariantErrors(), ...this.pushLeaks(), ...this.subscriptionInvariants()]; }
}
