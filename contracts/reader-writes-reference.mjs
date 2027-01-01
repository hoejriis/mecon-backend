// A reference model of the Reader API's contact and channel writes (reader-api/v1, draft 13): the fake Backend the
// extension's cases are executed against in contracts/. It is not an implementation of the Backend and proves only that
// the written rules and the cases agree. It models: contacts added from a node, a key or a link and removed per identity,
// each through a device write that is queued while the Companion is offline or its inventory has not been read (draft
// 21), and applied or failed once it is reached and read;
// the caller's own label and favourite with a revision; channels joined from a catalogue, added by name and key (the key
// is write-only) or from an invite, shared as an invite that carries no key, and left, through the Companion's channel
// slots (slot 0 is the public channel and is never written); and the refusals that record nothing. It extends the chat
// send reference, so a contact or channel written here is the one a send then uses. `writes: false` models a draft 12
// Backend, which a client that gates on the capability still works against.
import { createHash } from 'node:crypto';
import { ChatBackend } from './reader-chat-send-reference.mjs';

// The major version only: the draft number is stated in reader-api/v1/openapi.yaml (info.version) and nowhere else.
export const CONTRACT_VERSION = 'mecon-reader-api/1';
/** Refusal codes the writes add (or reuse), each with the status it is answered with. */
export const REFUSALS = {
  invalid_link: 422,
  already_held: 409,
  already_member: 409,
  not_held: 409,
  not_member: 409,
  revision_conflict: 409,
  channel_not_shareable: 403,
  public_channel_fixed: 403,
  identity_receive_only: 403,
  identity_device_absent: 403,
};
/** Why a device write fails, as the code its `detail` starts with. */
export const FAILURES = ['device_full', 'no_free_slot', 'queue_expired'];
export const LABEL_MAX = 64; // UTF-8 bytes
export const NAME_MAX = 32; // UTF-8 bytes
/** The longest an invite may live, whatever a Backend would allow: 7 days. */
export const INVITE_MAX_LIFETIME_S = 604800;
export const CONTACT_LINK_PREFIX = 'mecon-contact:v1?';
export const CHANNEL_LINK_PREFIX = 'mecon-channel:v1?invite=';
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;
const KINDS = ['companion', 'repeater', 'room_server'];
const NOW = '2030-01-01T00:00:00Z';
/** The operations that change something: they need a valid CSRF token and the Reader's own origin. */
export const WRITE_OPERATIONS = ['addContact', 'updateContact', 'removeContact', 'addChannel', 'leaveChannel', 'createChannelInvite'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const id128 = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 128;
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
const digest = (v) => createHash('sha256').update(canon(v)).digest('hex');
/** The bytes a name or label takes in UTF-8, which is how the firmware field counts. */
const bytes = (s) => new TextEncoder().encode(s).length;
const ok = (status, body) => ({ status, body });
const err = (status, code, extra = {}) => ({ status, body: { code, message: `${code} (synthetic)`, request_id: 'req_synthetic_ref', retryable: false, ...extra } });
const throttled = () => ({ status: 429, headers: { 'retry-after': '30' }, body: { code: 'throttled', message: 'throttled (synthetic)', request_id: 'req_synthetic_ref', retryable: true } });
/** An object with no member beyond those allowed; whether each member is there and well formed is checked beside it. */
const sameKeys = (o, allowed) => isObj(o) && Object.keys(o).every((k) => allowed.includes(k));

/** The one-byte channel hash: the first byte of the SHA-256 of the 16 key bytes, two lowercase hex digits. */
export const channelHash = (secretHex) => createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest()[0].toString(16).padStart(2, '0');

/**
 * A contact link: `mecon-contact:v1?key=<64 lowercase hex>&name=<percent-encoded UTF-8, 1 to 32 characters>` with an
 * optional `&kind=`. Any other prefix or version, an unknown or repeated parameter, a bad key, name or kind is not a link.
 */
export function parseContactLink(link) {
  if (typeof link !== 'string' || !link.startsWith(CONTACT_LINK_PREFIX)) return null;
  const seen = {};
  for (const part of link.slice(CONTACT_LINK_PREFIX.length).split('&')) {
    const at = part.indexOf('=');
    if (at < 0) return null;
    const k = part.slice(0, at);
    if (!['key', 'name', 'kind'].includes(k) || k in seen) return null;
    seen[k] = part.slice(at + 1);
  }
  if (!HEX64.test(seen.key ?? '')) return null;
  let name;
  try { name = decodeURIComponent(seen.name ?? ''); } catch { return null; }
  if (bytes(name) < 1 || bytes(name) > NAME_MAX) return null;
  if ('kind' in seen && !KINDS.includes(seen.kind)) return null;
  return { key: seen.key, name, kind: seen.kind ?? 'unknown' };
}

/** An invite link: `mecon-channel:v1?invite=<token>`. Returns the token, or null for anything else. */
export function parseInviteLink(link) {
  if (typeof link !== 'string' || !link.startsWith(CHANNEL_LINK_PREFIX)) return null;
  const token = link.slice(CHANNEL_LINK_PREFIX.length);
  return TOKEN.test(token) ? token : null;
}

export class WritesBackend extends ChatBackend {
  constructor(world, { writes = true, ...rest } = {}) {
    super(structuredClone(world), rest);
    this.writes = writes; // false: a draft 12 Backend
    this.held = new Map(Object.entries(this.world.contacts).map(([n, c]) => [n, new Set([c.held_by, ...(c.also_held_by ?? [])].filter((d) => d && this.world.devices[d]))]));
    this.slots = new Map(Object.entries(this.world.devices).filter(([, d]) => d.slots).map(([n, d]) => [n, [...d.slots]]));
    this.overlay = new Map(); // `${user}|${contact}` -> { label, favourite, revision }
    this.queue = []; // device writes waiting for their Companion
    this.deviceWrites = new Map(); // server id -> record
    this.keys = new Map(); // `${user}|${op}|${key}` -> { digest, writeId, name }
    this.invites = new Map(); // token -> { channel, creator, expired, uses, max_uses }
    this.sent = []; // every answer body, as text
    this.audit = []; // what the Backend logs about a request: never a key
    this.secrets = new Set(Object.values(this.world.channels).map((c) => c.secret).filter(Boolean));
    this.created = 0;
  }

  // ---- what a caller sees
  writesOn() { return this.writes && this.switches.contact_channel_writes !== 'off'; }
  fleetOf(user) { return this.user(user).fleet; }
  /** The Companions of a user, as a set of device names. */
  devicesOf(user) { return this.user(user).devices; }
  /** What a Companion holds once every write waiting for it has been applied. */
  desiredContacts(device) {
    const set = new Set([...this.held].filter(([, ds]) => ds.has(device)).map(([n]) => n));
    for (const w of this.queue) if (w.device === device) { if (w.kind === 'contact_add') set.add(w.name); if (w.kind === 'contact_remove') set.delete(w.name); }
    return set;
  }
  desiredSlots(device) {
    const slots = [...(this.slots.get(device) ?? [])];
    for (const w of this.queue) {
      if (w.device !== device) continue;
      if (w.kind === 'channel_add') slots.push(w.name);
      if (w.kind === 'channel_leave') { const i = slots.indexOf(w.name); if (i > 0) slots[i] = null; }
    }
    return slots;
  }
  holders(name) { return Object.keys(this.world.devices).filter((d) => this.world.devices[d].role === 'companion' && this.world.devices[d]?.inventory_read !== false && this.desiredContacts(d).has(name)); }
  visibleContact(user, name) {
    const c = this.world.contacts[name];
    if (!c) return null;
    const f = this.fleetOf(user);
    const held = Object.values(this.world.users).some((u) => u.fleet === f && this.holders(name).some((d) => u.devices.includes(d)));
    return held || c.heard_by_fleets?.includes(f) || this.isPeer(user, name) ? c : null;
  }
  /** The peer of one of the caller's own conversations stays listed, whoever holds it (the listing rule of 2026-11-18). */
  isPeer(user, name) { return [...this.conversations.values()].some((v) => v.user === user && v.kind === 'contact' && v.targetName === name); }
  carries(device, name) { return this.desiredSlots(device).includes(name); }
  visibleChannel(user, name) {
    const c = this.world.channels[name];
    return c && this.devicesOf(user).some((d) => this.carries(d, name)) ? c : null;
  }
  inCatalogue(user, name) { return !!this.world.channels[name]?.fleets.includes(this.fleetOf(user)); }

  contactBody(user, name) {
    const c = this.world.contacts[name];
    const out = { id: this.idOf(name, 'cnt'), display_name: c.display_name, public_key_prefix: c.public_key_prefix, kind: c.kind, last_heard_at: null };
    if (this.writesOn()) {
      const o = this.overlay.get(`${user}|${name}`);
      out.favourite = o?.favourite ?? false;
      out.label = o?.label ?? null;
      out.revision = o?.revision ?? 0;
    }
    return out;
  }
  channelBody(user, name) {
    const c = this.world.channels[name];
    const out = { id: this.idOf(name, 'chn'), name: c.name, visibility: c.visibility };
    if (this.writesOn()) { out.hash = c.secret ? channelHash(c.secret) : null; out.can_share = c.sharers.includes(user); }
    return out;
  }
  listContacts(user) {
    const items = Object.keys(this.world.contacts).filter((n) => this.visibleContact(user, n)).map((n) => this.contactBody(user, n));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  /**
   * The title of a conversation (draft 23). A contact conversation is titled with the caller's own label for the contact
   * when it has one, else the contact's display_name as the caller's contact list shows it; the Backend's own fallback (the
   * key prefix) only when the contact is no longer listed for the caller. A channel conversation's title is unchanged.
   */
  titleOf(user, c) {
    if (c.kind !== 'contact') return c.targetName;
    const contact = this.world.contacts[c.targetName];
    if (!this.visibleContact(user, c.targetName)) return contact.public_key_prefix;
    return this.overlay.get(`${user}|${c.targetName}`)?.label ?? contact.display_name;
  }
  listConversations(user) {
    const res = super.listConversations(user);
    for (const item of res.body.items) item.title = this.titleOf(user, [...this.conversations.values()].find((c) => c.id === item.id));
    return res;
  }
  getConversation(user, req) {
    const c = [...this.conversations.values()].find((x) => x.id === req.path?.conversation_id && x.user === user);
    if (!c) return err(404, 'not_found');
    return ok(200, this.listConversations(user).body.items.find((i) => i.id === c.id));
  }
  listChannels(user) {
    const items = Object.keys(this.world.channels).filter((n) => this.visibleChannel(user, n)).map((n) => this.channelBody(user, n));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  getSession(user) {
    const res = super.getSession(user);
    if (this.writes) res.body.capabilities.contact_channel_writes = this.writesOn() ? 'available' : 'unavailable';
    return res;
  }

  // ---- the Companion
  /** Applies a write to its Companion: it succeeds or fails as the Companion's room allows. */
  apply(w) {
    const d = this.world.devices[w.device];
    w.updated = NOW;
    if (w.kind === 'contact_add') {
      const held = [...this.held].filter(([, ds]) => ds.has(w.device)).length;
      if (held >= d.contact_capacity) { w.status = 'failed'; w.detail = `device_full: ${this.world.contacts[w.name].display_name}`; return; }
      this.held.get(w.name).add(w.device);
    } else if (w.kind === 'contact_remove') {
      this.held.get(w.name).delete(w.device);
      for (const key of [...this.overlay.keys()]) {
        const [u, n] = key.split('|');
        if (n === w.name && !this.visibleContact(u, n)) this.overlay.delete(key);
      }
    } else if (w.kind === 'channel_add') {
      const slots = this.slots.get(w.device);
      let slot = slots.findIndex((s, i) => i > 0 && s === null);
      if (slot < 0 && slots.length < d.channel_capacity) slot = slots.length;
      if (slot < 0) { w.status = 'failed'; w.detail = `no_free_slot: ${this.world.channels[w.name].name}`; return; }
      slots[slot] = w.name;
      w.slot = slot;
    } else if (w.kind === 'channel_leave') {
      const slots = this.slots.get(w.device);
      slots[slots.indexOf(w.name)] = null;
      while (slots.length && slots.at(-1) === null) slots.pop();
    }
    w.status = 'applied';
  }
  /** Whether the Backend has read the Companion's contacts and channel slots (draft 21: never write what was not read). */
  inventoryRead(device) { return this.world.devices[device]?.inventory_read !== false; }
  /** A write reaches its Companion at once when it is online and its inventory has been read, and otherwise waits for it. */
  dispatch(w) {
    if (this.online.get(w.device) && this.inventoryRead(w.device)) this.apply(w); else { w.status = 'queued'; this.queue.push(w); }
  }
  drain(device) {
    if (!this.online.get(device) || !this.inventoryRead(device)) return;
    const mine = this.queue.filter((w) => w.device === device);
    this.queue = this.queue.filter((w) => w.device !== device);
    for (const w of mine) this.apply(w);
  }
  expireWrites() {
    for (const w of this.queue) { w.status = 'failed'; w.detail = `queue_expired: ${w.kind.startsWith('contact') ? this.world.contacts[w.name].display_name : this.world.channels[w.name].name}`; }
    this.queue = [];
  }
  deviceWriteBody(w) {
    return { id: w.id, kind: w.kind, identity_id: this.idOf(w.identity, 'idn'), target: { kind: w.kind.startsWith('contact') ? 'contact' : 'channel', id: this.idOf(w.name, w.kind.startsWith('contact') ? 'cnt' : 'chn') },
      status: w.status, detail: w.detail ?? null, slot: w.slot ?? null, created_at: NOW, updated_at: w.updated ?? NOW };
  }
  newWrite(user, kind, ident, name) {
    const w = { id: this.mint('dwr'), user, kind, identity: ident.name, device: ident.device, name, status: 'queued', detail: null, slot: null, updated: NOW };
    this.deviceWrites.set(w.id, w);
    this.dispatch(w);
    return w;
  }

  action(name, args) {
    if (name === 'set-reachability') {
      super.action(name, args);
      if (args.value === 'online') this.drain(args.device);
      return;
    }
    if (name === 'read-inventory') {
      if (!this.world.devices[args.device]) throw new Error(`unknown device ${args.device}`);
      this.world.devices[args.device].inventory_read = true;
      this.drain(args.device);
      return;
    }
    if (name === 'expire-device-writes') { this.expireWrites(); return; }
    if (name === 'expire-invites') { for (const i of this.invites.values()) i.expired = true; return; }
    super.action(name, args);
  }

  // ---- operations
  handle(client, req) {
    const mine = {
      addContact: (u) => this.addContact(u, req), updateContact: (u) => this.updateContact(u, req), removeContact: (u) => this.removeContact(u, req),
      listChannelCatalogue: (u) => this.listChannelCatalogue(u), addChannel: (u) => this.addChannel(u, req), leaveChannel: (u) => this.leaveChannel(u, req),
      createChannelInvite: (u) => this.createChannelInvite(u, req), getDeviceWrite: (u) => this.getDeviceWrite(u, req),
    };
    const user = this.sessions.get(client);
    let res;
    if (req.operation === 'getConversation') res = user ? this.getConversation(user, req) : err(401, 'unauthenticated');
    else if (!mine[req.operation]) res = super.handle(client, req);
    else if (!user) res = err(401, 'unauthenticated');
    else if (!this.writesOn()) res = err(404, 'not_found');
    else if (WRITE_OPERATIONS.includes(req.operation) && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');
    else if (WRITE_OPERATIONS.includes(req.operation) && req.origin === 'foreign') res = err(403, 'origin_rejected');
    else res = mine[req.operation](user);
    this.sent.push(JSON.stringify(res.body));
    // What the Backend logs of a request: the operation, who, the answer and what kind of source; never the request body.
    this.audit.push({ operation: req.operation, user: user ?? null, status: res.status, source: req.body?.source?.kind ?? null });
    return res;
  }

  /** The answer of a write: the contact or channel as the caller now sees it (`null` when it is no longer listed) and the device write. */
  answer(status, user, kind, name, w) {
    const shown = kind === 'contact' ? this.visibleContact(user, name) && this.contactBody(user, name) : this.visibleChannel(user, name) && this.channelBody(user, name);
    return ok(status, { [kind]: shown || null, device_write: this.deviceWriteBody(w) });
  }
  /** The idempotency record of a write, if the caller already made it. Returns a refusal, a repeat, or null. */
  repeatOf(user, op, req, fingerprint) {
    const held = this.keys.get(`${user}|${op}|${req.headers['Idempotency-Key']}`);
    if (!held) return null;
    return held.digest === digest(fingerprint) ? { repeat: held } : { fail: err(409, 'conflict') };
  }
  remember(user, op, req, fingerprint, w, name) {
    this.keys.set(`${user}|${op}|${req.headers['Idempotency-Key']}`, { digest: digest(fingerprint), writeId: w.id, name });
  }
  ident(user, id) { return this.identitiesOf(user).find((i) => this.idOf(i.name, 'idn') === id); }
  /** The refusal of an identity that may not use its Companion. */
  usable(ident) {
    const a = this.authorization(ident);
    return a === 'authorized' ? null : err(403, a === 'receive_only' ? 'identity_receive_only' : 'identity_device_absent');
  }

  // ---- contacts
  validContactAdd(b) {
    if (!sameKeys(b, ['identity_id', 'source']) || !id128(b.identity_id)) return false;
    const s = b.source;
    if (!isObj(s)) return false;
    if (s.kind === 'contact') return sameKeys(s, ['kind', 'contact_id']) && id128(s.contact_id);
    if (s.kind === 'public_key') return sameKeys(s, ['kind', 'public_key', 'name']) && typeof s.public_key === 'string' && HEX64.test(s.public_key) && typeof s.name === 'string' && bytes(s.name) >= 1 && bytes(s.name) <= NAME_MAX;
    if (s.kind === 'link') return sameKeys(s, ['kind', 'link']) && typeof s.link === 'string' && s.link.length >= 1 && s.link.length <= 512;
    return false;
  }
  addContact(user, req) {
    const b = req.body;
    if (!this.validContactAdd(b) || !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');
    let link = null;
    if (b.source.kind === 'link') { link = parseContactLink(b.source.link); if (!link) return err(422, 'invalid_link'); }
    const again = this.repeatOf(user, 'contact_add', req, b);
    if (again?.fail) return again.fail;
    if (again) return this.answer(200, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));
    const ident = this.ident(user, b.identity_id);
    if (!ident) return err(404, 'not_found');
    // Where the contact comes from: a contact the caller can see, or a key (by itself or from a link) the caller supplied.
    let name; let fresh = null;
    if (b.source.kind === 'contact') {
      name = this.nameOf(b.source.contact_id);
      if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');
    } else {
      const key = link ? link.key : b.source.public_key;
      const shown = link ? link.name : b.source.name;
      const kind = link ? link.kind : 'unknown';
      // A key of a contact the caller can already see is that contact; otherwise it is the caller's own record, with the
      // name the caller gave and never the advertised name of a contact the caller cannot see.
      name = Object.keys(this.world.contacts).find((n) => this.world.contacts[n].public_key === key && this.visibleContact(user, n));
      if (!name) {
        name = `own_${user}_${key.slice(0, 16)}`;
        fresh = { display_name: shown, public_key: key, public_key_prefix: key.slice(0, 8), kind, made_by: user };
      }
    }
    const denied = this.usable(ident);
    if (denied) return denied;
    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');
    if (fresh) { this.world.contacts[name] ??= fresh; this.held.set(name, this.held.get(name) ?? new Set()); }
    const w = this.newWrite(user, 'contact_add', ident, name);
    this.remember(user, 'contact_add', req, b, w, name);
    return this.answer(201, user, 'contact', name, w);
  }
  validContactUpdate(b) {
    if (!sameKeys(b, ['label', 'favourite', 'expected_revision']) || !('label' in b || 'favourite' in b)) return false;
    if ('label' in b && b.label !== null && !(typeof b.label === 'string' && bytes(b.label) >= 1 && bytes(b.label) <= LABEL_MAX)) return false;
    if ('favourite' in b && typeof b.favourite !== 'boolean') return false;
    return !('expected_revision' in b) || (Number.isInteger(b.expected_revision) && b.expected_revision >= 0);
  }
  updateContact(user, req) {
    const b = req.body;
    if (!this.validContactUpdate(b) || !id128(req.path?.contact_id)) return err(422, 'invalid');
    const name = this.nameOf(req.path.contact_id);
    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');
    const label = typeof b.label === 'string' ? b.label.trim() : b.label;
    if (label === '') return err(422, 'invalid');
    const key = `${user}|${name}`;
    const was = this.overlay.get(key) ?? { label: null, favourite: false, revision: 0 };
    if ('expected_revision' in b && b.expected_revision !== was.revision) return err(409, 'revision_conflict');
    const next = { label: 'label' in b ? label : was.label, favourite: 'favourite' in b ? b.favourite : was.favourite, revision: was.revision };
    if (next.label !== was.label || next.favourite !== was.favourite) { next.revision += 1; this.overlay.set(key, next); }
    return ok(200, this.contactBody(user, name));
  }
  removeContact(user, req) {
    const id = req.query?.identity_id;
    if (!id128(id) || !id128(req.path?.contact_id) || !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');
    const fp = { contact_id: req.path.contact_id, identity_id: id };
    const again = this.repeatOf(user, 'contact_remove', req, fp);
    if (again?.fail) return again.fail;
    if (again) return this.answer(200, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));
    const ident = this.ident(user, id);
    if (!ident) return err(404, 'not_found');
    const name = this.nameOf(req.path.contact_id);
    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');
    const denied = this.usable(ident);
    if (denied) return denied;
    if (!this.desiredContacts(ident.device).has(name)) return err(409, 'not_held');
    const w = this.newWrite(user, 'contact_remove', ident, name);
    this.remember(user, 'contact_remove', req, fp, w, name);
    return this.answer(201, user, 'contact', name, w);
  }

  // ---- channels
  validChannelAdd(b) {
    if (!sameKeys(b, ['identity_id', 'source']) || !id128(b.identity_id) || !isObj(b.source)) return false;
    const s = b.source;
    if (s.kind === 'catalogue') return sameKeys(s, ['kind', 'channel_id']) && id128(s.channel_id);
    if (s.kind === 'key') return sameKeys(s, ['kind', 'name', 'key']) && typeof s.name === 'string' && bytes(s.name) >= 1 && bytes(s.name) <= NAME_MAX && typeof s.key === 'string' && HEX32.test(s.key);
    if (s.kind === 'invite') return sameKeys(s, ['kind', 'invite']) && typeof s.invite === 'string' && s.invite.length >= 1 && s.invite.length <= 512;
    return false;
  }
  listChannelCatalogue(user) {
    const items = Object.keys(this.world.channels).filter((n) => this.inCatalogue(user, n)).map((n) => {
      const c = this.world.channels[n];
      return { id: this.idOf(n, 'chn'), name: c.name, visibility: c.visibility, joined: !!this.visibleChannel(user, n), hash: c.secret ? channelHash(c.secret) : null };
    });
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  addChannel(user, req) {
    const b = req.body;
    if (!this.validChannelAdd(b) || !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');
    if (b.source.kind === 'key') this.secrets.add(b.source.key);
    let token = null;
    if (b.source.kind === 'invite') { token = parseInviteLink(b.source.invite); if (!token) return err(422, 'invalid_link'); }
    const again = this.repeatOf(user, 'channel_add', req, b);
    if (again?.fail) return again.fail;
    if (again) return this.answer(200, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));
    const ident = this.ident(user, b.identity_id);
    if (!ident) return err(404, 'not_found');
    let name; let fresh = null; let inv = null;
    if (b.source.kind === 'catalogue') {
      name = this.nameOf(b.source.channel_id);
      if (!name || !this.inCatalogue(user, name)) return err(404, 'not_found');
    } else if (b.source.kind === 'invite') {
      inv = this.invites.get(token);
      if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');
      name = inv.channel;
    } else {
      // A key the caller already carries or made is that channel (under its own name); otherwise it is a new private
      // channel of the caller's, who may share it. A key of a channel the caller cannot see is never resolved to it.
      name = Object.keys(this.world.channels).find((n) => this.world.channels[n].secret === b.source.key && (this.world.channels[n].made_by === user || this.visibleChannel(user, n)));
      if (!name) {
        this.created += 1;
        name = `own_${user}_${this.created}`;
        fresh = { name: b.source.name, visibility: 'private', fleets: [], secret: b.source.key, sharers: [user], made_by: user };
      }
    }
    const denied = this.usable(ident);
    if (denied) return denied;
    if (this.desiredSlots(ident.device).includes(name)) return err(409, 'already_member');
    if (fresh) this.world.channels[name] = fresh;
    const w = this.newWrite(user, 'channel_add', ident, name);
    if (inv) inv.uses += 1;
    this.remember(user, 'channel_add', req, b, w, name);
    return this.answer(201, user, 'channel', name, w);
  }
  leaveChannel(user, req) {
    const id = req.query?.identity_id;
    if (!id128(id) || !id128(req.path?.channel_id) || !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');
    const fp = { channel_id: req.path.channel_id, identity_id: id };
    const again = this.repeatOf(user, 'channel_leave', req, fp);
    if (again?.fail) return again.fail;
    if (again) return this.answer(200, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));
    const ident = this.ident(user, id);
    if (!ident) return err(404, 'not_found');
    const name = this.nameOf(req.path.channel_id);
    if (!name || !this.visibleChannel(user, name)) return err(404, 'not_found');
    const denied = this.usable(ident);
    if (denied) return denied;
    const slots = this.desiredSlots(ident.device);
    if (slots.indexOf(name) === 0) return err(403, 'public_channel_fixed');
    if (!slots.includes(name)) return err(409, 'not_member');
    const w = this.newWrite(user, 'channel_leave', ident, name);
    this.remember(user, 'channel_leave', req, fp, w, name);
    return this.answer(201, user, 'channel', name, w);
  }
  createChannelInvite(user, req) {
    if (!id128(req.path?.channel_id)) return err(422, 'invalid');
    const name = this.nameOf(req.path.channel_id);
    if (!name || !this.visibleChannel(user, name)) return err(404, 'not_found');
    if (!this.world.channels[name].sharers.includes(user)) return err(403, 'channel_not_shareable');
    if (this.switches.invite_throttle === 'on') return throttled();
    const ask = req.body ?? {};
    if (!sameKeys(ask, ['expires_in_s', 'max_uses']) || ['expires_in_s', 'max_uses'].some((k) => k in ask && !(Number.isInteger(ask[k]) && ask[k] >= 1))) return err(422, 'invalid');
    if (ask.expires_in_s > INVITE_MAX_LIFETIME_S) return err(422, 'invalid');
    // The Backend chooses the limits; a request may ask for a shorter life or fewer uses, never more.
    const limits = this.world.invite_limits;
    const cap = Number(this.switches.invite_max_uses ?? limits.max_uses);
    const lifetime = Math.min(ask.expires_in_s ?? limits.max_lifetime_s, limits.max_lifetime_s);
    const maxUses = Math.min(ask.max_uses ?? cap, cap);
    const token = createHash('sha256').update(`invite ${this.mint('inv')}`).digest('base64url');
    this.invites.set(token, { channel: name, creator: user, expired: false, uses: 0, max_uses: maxUses });
    return ok(201, { channel_id: req.path.channel_id, invite: `${CHANNEL_LINK_PREFIX}${token}`, expires_at: new Date(Date.parse(NOW) + lifetime * 1000).toISOString().replace('.000Z', 'Z'), max_uses: maxUses });
  }
  getDeviceWrite(user, req) {
    const w = this.deviceWrites.get(req.path?.write_id);
    if (!w || w.user !== user) return err(404, 'not_found');
    return ok(200, this.deviceWriteBody(w));
  }

  // ---- invariants checked after every step
  /** Everything the replay checks after each step, on top of the chat send reference's. */
  invariantErrors() { return [...super.invariantErrors(), ...this.leaks(), ...this.deviceInvariants(), ...this.routingErrors()]; }
  /** A key the Backend was given or holds appears in no answer and no log line. */
  leaks() {
    const out = [];
    const logs = JSON.stringify(this.audit);
    for (const s of this.secrets) {
      if (this.sent.some((t) => t.includes(s))) out.push(`a key appears in an answer`);
      if (logs.includes(s)) out.push('a key appears in the log');
    }
    return [...new Set(out)];
  }
  /** What a Companion keeps: slot 0 stays the public channel, no channel or contact twice, nothing past its room, and only an offline Companion has waiting writes. */
  deviceInvariants() {
    const out = [];
    for (const [d, slots] of this.slots) {
      const cap = this.world.devices[d].channel_capacity;
      if (slots[0] !== 'public') out.push(`${d}: slot 0 is not the public channel`);
      if (slots.length > cap) out.push(`${d}: ${slots.length} slots, room for ${cap}`);
      const named = slots.filter(Boolean);
      if (new Set(named).size !== named.length) out.push(`${d}: a channel in two slots`);
    }
    for (const [d, dev] of Object.entries(this.world.devices)) {
      if (dev.contact_capacity === undefined) continue;
      const n = [...this.held].filter(([, ds]) => ds.has(d)).length;
      if (n > dev.contact_capacity) out.push(`${d}: ${n} contacts, room for ${dev.contact_capacity}`);
    }
    for (const w of this.queue) if (this.online.get(w.device) && this.inventoryRead(w.device)) out.push(`${w.id} waits for ${w.device}, which is online and read`);
    for (const w of this.deviceWrites.values()) if (w.status === 'queued' && !this.queue.includes(w)) out.push(`${w.id} is queued and not waiting`);
    return out;
  }
  /** What a Companion that is not the identity's own never receives: a write lands only on the Companion of the identity it names. */
  routingErrors() {
    const out = [];
    for (const w of this.deviceWrites.values()) {
      const ident = this.world.identities[w.identity];
      if (w.device !== ident.device) out.push(`${w.id} was dispatched to ${w.device}, not ${ident.device}`);
      if (!this.user(w.user).identities.includes(w.identity)) out.push(`${w.id} was written as an identity of another user`);
    }
    return out;
  }
}
