// A reference model of the Reader API's device assignment offers (reader-api/v1, draft 16): the fake Backend the
// offer cases are executed against in contracts/. It is not an implementation of the Backend and proves only that the
// written rules and the cases agree. It models: the offers made to each account, in the states shared with the offer
// side of device management; the list of the caller's own open offers; an accept, which assigns the device to the
// caller only while the offerer still holds `device.assign` on it; a decline; the replay of an answer by its
// Idempotency-Key; and the two reads an accept changes (`GET /devices`, `GET /identities`). `offers: false` models a
// draft 15 Backend, which a client that gates on the capability still works against. The model has a clock: an offer
// is expired once now >= expires_at, whether or not a sweep (`expire-offers`) has run. A device has at most one
// pending offer (the offering half withdraws the older when it makes a newer one), and an accept of a device another
// account holds is refused with device_assigned. An accept checks the rules of an assignment again (draft 31): the
// caller is still in the device's fleet, holds fewer than five devices, and no update is open on the device. The refusals are checked in the order of the contract text.
// Rule ids (docs/READER_API_CONTRACT.md, "Device assignment offers"): offer-own, offer-authority, offer-idempotent,
// offer-held, offer-recheck, offer-effect, offer-closed, offer-order, offer-capability.
import { createHash } from 'node:crypto';

// The major version only: the draft number is stated in reader-api/v1/openapi.yaml (info.version) and nowhere else.
export const CONTRACT_VERSION = 'mecon-reader-api/1';
/** The operations that change something: they need a valid CSRF token and the Reader's own origin. */
export const OFFER_WRITE_OPERATIONS = ['acceptAssignmentOffer', 'declineAssignmentOffer'];
export const OFFER_OPERATIONS = ['listAssignmentOffers', ...OFFER_WRITE_OPERATIONS];
export const OFFER_STATES = ['pending', 'accepted', 'declined', 'withdrawn', 'expired'];
/** The 409 refusals this extension adds, and the state of the offer each stands for (null: not a state). */
export const OFFER_REFUSALS = { offer_expired: 'expired', offer_answered: 'accepted|declined', offer_withdrawn: 'withdrawn', offer_authority_lost: null, device_assigned: null, user_not_in_fleet: null, assignment_limit: null, device_busy: null };
/** The most devices one account holds (device management's `dm-enrol-limit`). */
export const DEVICE_LIMIT = 5;
/** The name shown for an offerer whose account has no display name: never anything derived from the email address. */
export const NEUTRAL_OFFERER = 'a fleet owner';
export const RULES = ['offer-own', 'offer-authority', 'offer-held', 'offer-recheck', 'offer-idempotent', 'offer-effect', 'offer-closed', 'offer-order', 'offer-capability'];

const NOW = '2030-01-01T00:00:00Z';
const id128 = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 128;
const ok = (status, body) => ({ status, body });
const err = (status, code) => ({ status, body: { code, message: `${code} (synthetic)`, request_id: 'req_synthetic_ref', retryable: false } });

export class OffersBackend {
  constructor(world, { offers = true } = {}) {
    this.world = world; // never changed: every state lives below
    this.served = offers; // false: a Backend without the extension
    this.switches = { assignment_offers: 'on', ...(world.switches ?? {}) };
    this.sessions = new Map(); // client -> user name
    this.n = 0;
    this.ids = new Map(); // symbolic name -> opaque id
    // device -> the account it is assigned to, or null
    this.assignee = new Map(Object.keys(world.devices).map((d) => [d, Object.keys(world.users).find((u) => world.users[u].devices.includes(d)) ?? null]));
    this.initial = new Map(this.assignee);
    this.owns = new Map(Object.entries(world.users).map(([u, x]) => [u, new Set(x.owns ?? [])]));
    this.members = new Map(Object.entries(world.users).map(([u, x]) => [u, new Set([x.fleet])])); // user -> the fleets they are in
    this.updating = new Set(); // the devices an update is open on
    this.offers = new Map(); // symbolic name -> { name, device, to, by, created_at, expires_at, state }
    for (const [name, o] of Object.entries(world.offers ?? {})) this.offers.set(name, { name, ...o, state: 'pending' });
    this.history = new Map([...this.offers.keys()].map((k) => [k, ['pending']])); // every state each offer has been in
    this.keys = new Map(); // `${user}|${key}` -> { operation, offerId, res }
    this.accepted = []; // { name, right }: each accepted offer, in order, and whether its offerer held device.assign then
    this.sent = []; // every answer body, as sent
    this.now = world.now ?? NOW; // the Backend's clock
  }

  mint(prefix) { return `${prefix}_${(++this.n).toString(36)}_${createHash('sha256').update(String(this.n) + prefix).digest('hex').slice(0, 10)}`; }
  idOf(name, prefix) {
    if (!this.ids.has(name)) this.ids.set(name, this.mint(prefix));
    return this.ids.get(name);
  }
  on() { return this.served && this.switches.assignment_offers === 'on'; }
  deviceFleet(device) { return this.world.devices[device].fleet; }
  /** Whether `user` holds device.assign on `device` now: they own the device's fleet. */
  holdsAssign(user, device) { return this.owns.get(user)?.has(this.deviceFleet(device)) ?? false; }
  inFleet(user, device) { return this.members.get(user)?.has(this.deviceFleet(device)) ?? false; }
  held(user) { return [...this.assignee.values()].filter((u) => u === user).length; }
  record(offer, state) { offer.state = state; this.history.get(offer.name).push(state); }
  /** A pending offer is expired once the clock reaches expires_at, with or without a sweep. */
  settle() { for (const o of this.offers.values()) if (o.state === 'pending' && this.now >= o.expires_at) this.record(o, 'expired'); }

  // ---- runner actions
  action(name, args) {
    if (name === 'sign-in') { this.sessions.set(args.client, args.user); return; }
    if (name === 'end-session') { this.sessions.delete(args.client); return; }
    if (name === 'set-switch') { this.switches[args.switch] = args.value; return; }
    if (name === 'expire-offers') { for (const o of this.offers.values()) if (o.state === 'pending') this.record(o, 'expired'); return; }
    if (name === 'withdraw-offer') {
      const o = this.offers.get(args.offer);
      if (!o) throw new Error(`unknown offer ${args.offer}`);
      if (o.state === 'pending') this.record(o, 'withdrawn');
      return;
    }
    if (name === 'advance-clock') {
      if (!(args.to >= this.now)) throw new Error(`the clock does not go back (${args.to})`);
      this.now = args.to; // no sweep: an answer or a list compares the clock itself
      return;
    }
    if (name === 'lose-assign-right') { this.owns.get(args.user)?.delete(args.fleet); return; }
    if (name === 'leave-fleet') { this.members.get(args.user)?.delete(args.fleet); return; }
    if (name === 'set-update') {
      if (!this.world.devices[args.device] || !['open', 'ended'].includes(args.state)) throw new Error(`unknown update ${args.device} ${args.state}`);
      if (args.state === 'open') this.updating.add(args.device); else this.updating.delete(args.device);
      return;
    }
    throw new Error(`unknown action ${name}`);
  }

  // ---- operations
  handle(client, req) {
    const user = this.sessions.get(client);
    const read = { getSession: () => this.getSession(user), listDevices: () => this.listDevices(user), listIdentities: () => this.listIdentities(user) };
    const mine = {
      listAssignmentOffers: () => this.listAssignmentOffers(user),
      acceptAssignmentOffer: () => this.answer(user, req, 'accepted'),
      declineAssignmentOffer: () => this.answer(user, req, 'declined'),
    };
    let res;
    this.settle();
    if (!read[req.operation] && !mine[req.operation]) throw new Error(`the reference does not serve ${req.operation}`);
    if (!user) res = err(401, 'unauthenticated');
    else if (read[req.operation]) res = read[req.operation]();
    else if (!this.on()) res = err(404, 'not_found');
    else if (OFFER_WRITE_OPERATIONS.includes(req.operation) && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');
    else if (OFFER_WRITE_OPERATIONS.includes(req.operation) && req.origin === 'foreign') res = err(403, 'origin_rejected');
    else res = mine[req.operation]();
    this.sent.push(JSON.stringify(res.body ?? null));
    return res;
  }

  getSession(user) {
    const caps = { devices: 'available', messaging: 'available', send: 'available', events: 'available', observations: 'unavailable' };
    if (this.served) caps.assignment_offers = this.on() ? 'available' : 'unavailable';
    return ok(200, { user: { id: this.idOf(user, 'usr'), display_name: this.world.users[user].display_name }, capabilities: caps, contract_version: '1.0', csrf_token: 'csrf_synthetic_0123456789abcdef', expires_at: '2030-01-31T00:00:00Z' });
  }
  listDevices(user) {
    const items = Object.keys(this.world.devices).filter((d) => this.assignee.get(d) === user).map((d) => ({
      id: this.idOf(d, 'dev'), role: this.world.devices[d].role, label: this.world.devices[d].label,
      capability_evidence: {}, battery_pct: null, reachability: 'unknown', observed_at: NOW }));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  /** The caller's identities: those linked to a device assigned to the caller. */
  listIdentities(user) {
    const items = Object.entries(this.world.identities).filter(([, i]) => i.device && this.assignee.get(i.device) === user).map(([n, i]) => ({
      id: this.idOf(n, 'idn'), display_name: i.display_name, public_key_prefix: i.public_key_prefix, device_id: this.idOf(i.device, 'dev'), can_send: !!i.can_send }));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }

  offerBody(o) {
    const d = this.world.devices[o.device];
    return { id: this.idOf(o.name, 'aoff'), device: { id: this.idOf(o.device, 'dev'), role: d.role, label: d.label },
      offered_by: { display_name: this.world.users[o.by].display_name || NEUTRAL_OFFERER }, created_at: o.created_at, expires_at: o.expires_at, state: o.state };
  }
  listAssignmentOffers(user) {
    const items = [...this.offers.values()].filter((o) => o.to === user && o.state === 'pending').sort((x, y) => y.created_at.localeCompare(x.created_at)).map((o) => this.offerBody(o));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  /** The offer this id names, only when it was made to `user`: another account's offer is one that does not exist. */
  ownOffer(user, id) { return [...this.offers.values()].find((o) => o.to === user && this.idOf(o.name, 'aoff') === id) ?? null; }

  /**
   * Accept or decline, refused in the order of the contract text (capability, CSRF and origin are checked before):
   * the key's form, not found, the replay or conflict of a key, expired, answered, withdrawn, the offerer's authority,
   * a device another account holds, the caller's fleet, the caller's five devices, an open update.
   */
  answer(user, req, outcome) {
    const key = req.headers?.['Idempotency-Key'];
    if (!id128(key)) return err(422, 'invalid');
    const offerId = req.path?.offer_id;
    const o = id128(offerId) ? this.ownOffer(user, offerId) : null;
    if (!o) return err(404, 'not_found');
    const held = this.keys.get(`${user}|${key}`);
    if (held) return held.operation === req.operation && held.offerId === offerId ? structuredClone(held.res) : err(409, 'conflict');
    if (o.state === 'expired') return err(409, 'offer_expired');
    if (o.state === 'accepted' || o.state === 'declined') return err(409, 'offer_answered');
    if (o.state === 'withdrawn') return err(409, 'offer_withdrawn');
    if (outcome === 'accepted') {
      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');
      const holder = this.assignee.get(o.device);
      if (holder !== null && holder !== user) return err(409, 'device_assigned');
      if (!this.inFleet(user, o.device)) return err(409, 'user_not_in_fleet');
      if (holder === null && this.held(user) >= DEVICE_LIMIT) return err(409, 'assignment_limit');
      if (this.updating.has(o.device)) return err(409, 'device_busy');
      this.accepted.push({ name: o.name, right: this.holdsAssign(o.by, o.device), holder, member: this.inFleet(user, o.device), updating: this.updating.has(o.device) });
      this.assignee.set(o.device, user);
    }
    this.record(o, outcome);
    const res = ok(200, this.offerBody(o));
    this.keys.set(`${user}|${key}`, { operation: req.operation, offerId, res: structuredClone(res) });
    return res;
  }

  // ---- what no case can forget
  invariantErrors() {
    const out = [];
    // An assignment changes only by an accepted offer, and the last accepted offer of a device names its assignee.
    const expected = new Map(this.initial);
    for (const { name } of this.accepted) { const o = this.offers.get(name); expected.set(o.device, o.to); }
    for (const [d, u] of this.assignee) if (expected.get(d) !== u) out.push(`the device ${d} is assigned to ${u} without an accepted offer`);
    // Every accepted offer is in the state accepted, and was accepted while its offerer held device.assign.
    for (const { name, right, holder, member, updating } of this.accepted) {
      if (this.offers.get(name).state !== 'accepted') out.push(`the accepted offer ${name} is ${this.offers.get(name).state}`);
      if (!right) out.push(`the offer ${name} was accepted after its offerer lost device.assign`);
      if (holder !== null && holder !== this.offers.get(name).to) out.push(`the offer ${name} took a device another account held`);
      if (!member) out.push(`the offer ${name} was accepted by an account outside the fleet`);
      if (updating) out.push(`the offer ${name} was accepted while an update was open on the device`);
    }
    for (const u of Object.keys(this.world.users)) if (this.held(u) > DEVICE_LIMIT) out.push(`the account ${u} holds more than ${DEVICE_LIMIT} devices`);
    // A state other than pending is final.
    for (const [n, h] of this.history) {
      const firstFinal = h.findIndex((s) => s !== 'pending');
      if (firstFinal >= 0 && h.slice(firstFinal).some((s) => s !== h[firstFinal])) out.push(`the offer ${n} left its final state: ${h.join(' -> ')}`);
      if (!h.every((s) => OFFER_STATES.includes(s))) out.push(`the offer ${n} is in an unknown state`);
    }
    // A device has at most one pending offer.
    const pendingDevices = [...this.offers.values()].filter((o) => o.state === 'pending').map((o) => o.device);
    if (new Set(pendingDevices).size !== pendingDevices.length) out.push('a device has two pending offers');
    // No answer carries an account's email address, and no offerer is named by anything of it.
    for (const body of this.sent) for (const u of Object.values(this.world.users)) if (body.includes(u.email)) out.push('an answer carries an email address');
    const locals = Object.values(this.world.users).map((u) => u.email.split('@')[0].toLowerCase());
    for (const body of this.sent) {
      const b = JSON.parse(body);
      for (const x of [b, ...(Array.isArray(b?.items) ? b.items : [])]) {
        const n = x?.offered_by?.display_name;
        if (typeof n === 'string' && (n.includes('@') || locals.includes(n.trim().toLowerCase()))) out.push('an offerer is named by their email address');
      }
    }
    return out;
  }
  duplicateMessages() { return []; }
}
