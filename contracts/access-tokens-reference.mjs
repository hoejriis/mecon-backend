// Reference model of the access tokens contract (contracts/access-tokens/v1): the three token classes (agent, bridge,
// connector), their minting from a browser session only, the expiry default, floor and cap of each class, the secret
// returned once and stored as its SHA-256 only, the list that never carries either, the revocation and its signals, the
// live check of every use against the tables, the indistinguishable refusals, the audit, the rate limit of an agent token,
// the fleet bound, the revocations that follow an enrolment revoked, a device retired, an account disabled, an owner
// removed and a fleet transferred, and the session lookup of an agent token (session-lookup/v1 draft 9). The validator
// replays every case against it; a future implementation replays the same case files through its own adapter.
// Synthetic: no network, no database, no real clock (the world has a counter of seconds that a case advances), and the
// secrets it makes are counters written as 64 hexadecimal digits, so that no fixture holds anything that looks random.
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0.0-draft.1';
/** The session lookup version an agent token is presented through. */
export const SESSION_LOOKUP_VERSION = '1.0.0-draft.10';
export const CLASSES = ['agent', 'bridge', 'connector'];
/** The default lifetime and the cap of each class, in seconds. A mint above the cap is refused, never clamped. */
export const CLASS_LIFETIMES = {
  agent: { default_s: 2592000, cap_s: 31536000 },
  bridge: { default_s: 86400, cap_s: 604800 },
  connector: { default_s: 7776000, cap_s: 31536000 },
};
/** The shortest lifetime of any token, in seconds. */
export const EXPIRY_FLOOR_S = 60;
/** The areas an agent token may be bound to: the capabilities of a session lookup's Caller. */
export const AREAS = ['devices', 'messaging', 'send', 'events', 'observations', 'fleet', 'admin'];
export const ACCESS = ['read', 'write'];
/** The per-minute request limit of an agent token: its default, and the highest a mint may set. */
export const RATE_DEFAULT_PER_MIN = 120;
export const RATE_CAP_PER_MIN = 600;
/** `last_used_at` moves at most once in this many seconds. */
export const LAST_USED_GRANULARITY_S = 60;
export const SECRET_BITS = 256;
export const SECRET_PATTERN = '^mtk_[0-9a-f]{64}$';
export const LABEL_MAX = 64;
/** The reasons a device token's record no longer shows its device id: the device now answers to someone else. */
export const REDACTED_REASONS = [
  'minter_lost_role',
  'fleet_transferred',
];
export const REVOKE_REASONS = ['revoked', 'enrolment_revoked', 'device_retired', 'account_disabled', 'minter_lost_role', 'fleet_transferred'];
export const AUDIT_ACTIONS = ['token_minted', 'token_revoked', 'token_write'];
export const ERRORS = {
  unauthenticated: 401, token_cannot_mint: 403, forbidden: 403, not_found: 404,
  invalid_value: 422, invalid_expiry: 422, fleet_mismatch: 422, rate_limited: 429,
};
/** What a use of a token is answered: at the facade (`api`), at the hold socket (`hold`) and at the DFU package fetch (`dfu`). */
export const HOLD_ACCEPTED = 101;
export const HOLD_REFUSED = 403;
export const DFU_REFUSED = 404;
export const REVOKED_FRAME = { type: 'refused', reason: 'connector token revoked' };
export const REVOKED_CLOSE = 1008;

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
/** A date-time of the session lookup's Caller, from the world's counter of seconds. */
export const isoOf = (s) => new Date(s * 1000).toISOString();

/** The deep merge a case's `setup` is applied with: objects merge, anything else (arrays included) replaces. */
export function mergeWorld(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
  const out = clone(base ?? {});
  for (const [k, v] of Object.entries(patch)) out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);
  return out;
}

/** Whether a requested lifetime is allowed for a class; an absent one takes the default and is not checked here. */
export function expiryProblem(cls, s) {
  if (!Number.isInteger(s)) return 'not an integer number of seconds';
  if (s < EXPIRY_FLOOR_S) return 'below the floor';
  if (s > CLASS_LIFETIMES[cls].cap_s) return 'above the cap of the class';
  return null;
}

/** Whether an agent binding is well formed: a non-empty set of areas, each named once, and `read` or `write`. */
export function bindingProblem(b) {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return 'not an object';
  if (!Array.isArray(b.areas) || b.areas.length === 0) return 'no areas';
  if (new Set(b.areas).size !== b.areas.length) return 'an area twice';
  if (!b.areas.every((a) => AREAS.includes(a))) return 'an unknown area';
  if (!ACCESS.includes(b.access)) return 'an unknown access';
  return null;
}

export class TokenService {
  constructor(setup) {
    this.id = setup.deployment_id;
    this.now = setup.now ?? 1000000;
    this.users = clone(setup.users);
    this.fleets = clone(setup.fleets);
    this.devices = clone(setup.devices ?? {});
    this.dfuJobs = clone(setup.dfu_jobs ?? {});
    /** id -> the stored row: the record and the SHA-256 of the secret. The secret itself is never stored. */
    this.tokens = new Map();
    this.audit = [];
    /** The revocation feed of session lookup: one item per agent token revoked. */
    this.feed = [];
    /** What an open hold socket received when its token was revoked. */
    this.frames = [];
    /** The hold sockets open now: token id and device id. */
    this.holds = [];
    /** token id -> the minute and the requests counted in it. */
    this.rates = new Map();
    /** Every secret ever returned, so that the invariants can look for it where it must never be. */
    this.issued = [];
    this.counters = { req: 0, aud: 0, tok: 0 };
  }

  // ---- helpers
  fail(code, retryAfter) {
    return { status: ERRORS[code], error: { code, message: code.replaceAll('_', ' '), request_id: `req-${++this.counters.req}`, retryable: code === 'rate_limited' }, ...(retryAfter === undefined ? {} : { retry_after_s: retryAfter }) };
  }
  ok(status, body) { return { status, body }; }
  /** Who is asking. A session of a disabled or unknown account is not a session. */
  session(actor) { return this.users[actor] && this.users[actor].disabled !== true ? actor : null; }
  isAdmin(u) { return this.session(u) !== null && this.users[u].admin === true; }
  owns(u, fleet) { return this.fleets[fleet]?.owners.includes(u) === true; }
  /** Whether a caller may know the device exists: its assigned user, an owner of its fleet, an Instance Admin. */
  related(u, dev) { return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u); }
  /** Who may mint a token of a device class, and whom the live check asks to still hold the device. */
  holdsDevice(u, cls, dev) {
    if (this.session(u) === null) return false;
    if (cls === 'bridge') return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u);
    if (cls === 'connector') return this.owns(u, dev.fleet) || this.isAdmin(u);
    return false;
  }
  /** A token's record as an answer shows it: never the hash; a device token its minter lost access to shows no device id. */
  view(row) {
    const { hash, ...rec } = row;
    void hash;
    const v = clone(rec);
    if (row.class !== 'agent' && REDACTED_REASONS.includes(row.revoked_reason)) v.binding = { device_id: null };
    return v;
  }
  byHash(secret) {
    if (typeof secret !== 'string') return null;
    const h = sha256(secret);
    for (const row of this.tokens.values()) if (row.hash === h) return row;
    return null;
  }
  writeAudit(actor, action, row, extra = {}) {
    const id = `aud-${++this.counters.aud}`;
    this.audit.push({ id, at: this.now, actor_id: actor, action, class: row.class, token_id: row.id, binding: clone(row.binding), fleet_id: row.fleet_id, expires_at: row.expires_at, ...extra });
    return id;
  }

  // ---- the live check, on every use, from the tables as they are now
  /** Whether the binding still holds: the minter still enabled and still holding the role the class needs, the device still there and in the fleet the token names. */
  bindingHolds(row) {
    const m = row.minted_by;
    if (row.class === 'agent') return this.isAdmin(m);
    const dev = this.devices[row.binding.device_id];
    if (!dev || dev.retired === true) return false;
    if (row.fleet_id !== null && dev.fleet !== row.fleet_id) return false;
    return this.holdsDevice(m, row.class, dev);
  }
  alive(row) {
    if (!row) return false;
    if (row.revoked_at !== null) return false;
    if (this.now >= row.expires_at) return false;
    return this.bindingHolds(row);
  }
  touch(row) {
    if (row.last_used_at === null || this.now - row.last_used_at >= LAST_USED_GRANULARITY_S) row.last_used_at = this.now;
  }

  // ---- mint, list, revoke: a browser session only
  mint(actor, body = {}, { bearer } = {}) {
    if (bearer !== undefined) return this.fail('token_cannot_mint');
    if (!this.session(actor)) return this.fail('unauthenticated');
    const cls = body.class;
    if (!CLASSES.includes(cls)) return this.fail('invalid_value');
    let binding;
    let dev = null;
    if (cls === 'agent') {
      if (!this.isAdmin(actor)) return this.fail('forbidden');
      if (bindingProblem(body.binding)) return this.fail('invalid_value');
      if (Object.keys(body.binding).length !== 2) return this.fail('invalid_value');
      binding = { areas: [...body.binding.areas], access: body.binding.access };
    } else {
      const id = body.binding?.device_id;
      dev = typeof id === 'string' ? this.devices[id] : undefined;
      if (!dev || dev.retired === true || !this.related(actor, dev)) return this.fail('not_found');
      if (!this.holdsDevice(actor, cls, dev)) return this.fail('forbidden');
      if (Object.keys(body.binding).length !== 1) return this.fail('invalid_value');
      binding = { device_id: id };
    }
    if (typeof body.label !== 'string' || body.label.length < 1 || body.label.length > LABEL_MAX) return this.fail('invalid_value');
    let fleet = null;
    if (body.fleet_id !== undefined) {
      if (typeof body.fleet_id !== 'string' || !this.fleets[body.fleet_id]) return this.fail('not_found');
      if (dev && dev.fleet !== body.fleet_id) return this.fail('fleet_mismatch');
      fleet = body.fleet_id;
    }
    let rate;
    if (cls === 'agent') {
      rate = body.rate_limit_per_min ?? RATE_DEFAULT_PER_MIN;
      if (!Number.isInteger(rate) || rate < 1 || rate > RATE_CAP_PER_MIN) return this.fail('invalid_value');
    } else if (body.rate_limit_per_min !== undefined) return this.fail('invalid_value');
    let life = CLASS_LIFETIMES[cls].default_s;
    if ('expires_in_s' in body) {
      if (expiryProblem(cls, body.expires_in_s)) return this.fail('invalid_expiry');
      life = body.expires_in_s;
    }
    const n = ++this.counters.tok;
    const secret = `mtk_${n.toString(16).padStart(64, '0')}`;
    const row = {
      id: `tok-${n}`, class: cls, label: body.label, binding, fleet_id: fleet, minted_by: actor,
      created_at: this.now, expires_at: this.now + life, last_used_at: null, revoked_at: null, revoked_reason: null,
      ...(cls === 'agent' ? { rate_limit_per_min: rate } : {}),
      hash: sha256(secret),
    };
    this.tokens.set(row.id, row);
    this.issued.push(secret);
    this.writeAudit(actor, 'token_minted', row);
    return this.ok(201, { token: this.view(row), secret });
  }

  /** Whether a caller sees a token in the list and may revoke it by id: its minter only, whoever the caller is. An owner or an Instance Admin cuts off another person's device token through the device or the person's role (see the changes of the world below), never by its id. */
  visible(actor, row) { return row.minted_by === actor; }
  list(actor, { bearer } = {}) {
    if (bearer !== undefined) return this.fail('token_cannot_mint');
    if (!this.session(actor)) return this.fail('unauthenticated');
    return this.ok(200, { tokens: [...this.tokens.values()].filter((row) => this.visible(actor, row)).map((row) => this.view(row)) });
  }
  revoke(actor, id, { bearer } = {}) {
    if (bearer !== undefined) return this.fail('token_cannot_mint');
    if (!this.session(actor)) return this.fail('unauthenticated');
    const row = this.tokens.get(id);
    if (!row || !this.visible(actor, row)) return this.fail('not_found');
    if (row.revoked_at === null) this.end(row, 'revoked', actor);
    return this.ok(200, this.view(row));
  }
  /** Ends a token at once, with its audit entry and its signal: the revocation feed for an agent token, the refused frame and close 1008 on every hold socket open on a device token. */
  end(row, reason, actor) {
    row.revoked_at = this.now;
    row.revoked_reason = reason;
    this.writeAudit(actor, 'token_revoked', row, { reason });
    if (row.class === 'agent') this.feed.push({ type: 'revocation', session_ref: row.id, reason: 'revoked' });
    for (const h of this.holds.filter((x) => x.token_id === row.id)) this.frames.push({ token_id: row.id, device_id: h.device_id, frame: { ...REVOKED_FRAME }, close: REVOKED_CLOSE });
    this.holds = this.holds.filter((x) => x.token_id !== row.id);
  }
  /** Ends every live token a predicate picks, in one step: the same transaction as the change that caused it. */
  endAll(pick, reason, actor) {
    for (const row of this.tokens.values()) if (row.revoked_at === null && pick(row)) this.end(row, reason, actor);
  }
  deviceOf(row) { return row.class === 'agent' ? null : this.devices[row.binding.device_id] ?? null; }

  // ---- the changes of the world that end tokens
  revokeEnrolment(deviceId, actor) { this.endAll((row) => row.class !== 'agent' && row.binding.device_id === deviceId, 'enrolment_revoked', actor); }
  retireDevice(deviceId, actor) {
    this.devices[deviceId].retired = true;
    this.endAll((row) => row.class !== 'agent' && row.binding.device_id === deviceId, 'device_retired', actor);
  }
  disableAccount(user, actor) {
    this.users[user].disabled = true;
    this.endAll((row) => row.minted_by === user, 'account_disabled', actor);
  }
  removeOwner(fleet, user, actor) {
    this.fleets[fleet].owners = this.fleets[fleet].owners.filter((u) => u !== user);
    this.endAll((row) => row.class !== 'agent' && row.minted_by === user && this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);
  }
  /** The device's assignment changes (user null ends it). The former assignee loses, in the same step, the bridge and connector tokens they minted for the device. */
  assignDevice(deviceId, user, actor) {
    const former = this.devices[deviceId].assigned ?? null;
    this.devices[deviceId].assigned = user;
    if (former !== null && former !== user) this.endAll((row) => row.class !== 'agent' && row.minted_by === former && row.binding.device_id === deviceId, 'minter_lost_role', actor);
  }
  transferFleet(fleet, from, to, actor) {
    this.fleets[fleet].owners = this.fleets[fleet].owners.map((u) => (u === from ? to : u));
    this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);
  }

  // ---- a use of a token
  /** A request to the facade's API with an agent token: the area it is in, whether it writes, and the device it names, if any. */
  useApi(secret, { area, write = false, device } = {}) {
    const row = this.byHash(secret);
    if (!row || row.class !== 'agent' || !this.alive(row)) return this.fail('unauthenticated');
    const minute = Math.floor(this.now / 60);
    const r = this.rates.get(row.id);
    const count = r && r.minute === minute ? r.count : 0;
    if (count >= row.rate_limit_per_min) return this.fail('rate_limited', 60 - (this.now % 60));
    this.rates.set(row.id, { minute, count: count + 1 });
    if (!row.binding.areas.includes(area)) return this.fail('forbidden');
    if (write && row.binding.access !== 'write') return this.fail('forbidden');
    if (device !== undefined && row.fleet_id !== null && this.devices[device]?.fleet !== row.fleet_id) return this.fail('not_found');
    this.touch(row);
    if (write) this.audit.push({ id: `aud-${++this.counters.aud}`, at: this.now, actor_id: row.minted_by, action: 'token_write', class: row.class, token_id: row.id, binding: clone(row.binding), fleet_id: row.fleet_id, expires_at: row.expires_at, area });
    return this.ok(200, { user_id: row.minted_by, token_id: row.id });
  }
  /** Opening a device's hold socket (connector-hold/v1): accepted, or refused before accept. */
  useHold(secret, device) {
    const row = this.byHash(secret);
    if (!row || row.class === 'agent' || !this.alive(row) || row.binding.device_id !== device) return { status: HOLD_REFUSED };
    this.touch(row);
    this.holds.push({ token_id: row.id, device_id: device });
    return { status: HOLD_ACCEPTED };
  }
  /** The DFU package fetch of a job (connector-hold/v1): a connector token of the job's device only, and the same refusal for every other answer. */
  useDfu(secret, jobId) {
    const row = this.byHash(secret);
    const job = this.dfuJobs[jobId];
    if (!row || row.class !== 'connector' || !this.alive(row) || !job || job.open !== true || job.device !== row.binding.device_id) return { status: DFU_REFUSED };
    this.touch(row);
    return { status: 200 };
  }

  // ---- session lookup draft 9: an agent token presented as a bearer
  /** `/lookup` with `credential_kind`. The reference holds no browser sessions, so a cookie is always `unknown` here. */
  lookup({ credential, credential_kind: kind = 'cookie', purpose }) {
    const denied = (reason) => ({ status: 403, body: { reason, retryable: false } });
    if (kind !== 'agent_token') return denied('unknown');
    const row = this.byHash(credential);
    if (!row || row.class !== 'agent' || !this.alive(row)) return denied('unknown');
    if (purpose === 'write' && row.binding.access !== 'write') return denied('out_of_scope');
    this.touch(row);
    const m = row.minted_by;
    return this.ok(200, {
      user_id: m, session_ref: row.id, role: this.isAdmin(m) ? 'instance_admin' : 'user', break_glass: false,
      display_name: this.users[m].display_name ?? `${m} (synthetic)`,
      capabilities: Object.fromEntries(AREAS.map((a) => [a, row.binding.areas.includes(a) ? 'available' : 'forbidden'])),
      expires_at: isoOf(row.expires_at), credential: 'agent_token',
    });
  }

  /** What must hold after every step of every case, whatever the step was. */
  invariants() {
    const bad = [];
    const visible = JSON.stringify([this.audit, this.feed, this.frames, [...this.tokens.values()].map((r) => this.view(r))]);
    for (const s of this.issued) if (visible.includes(s)) bad.push('a secret is in the audit, the feed, a frame or a stored record');
    for (const row of this.tokens.values()) {
      if ('secret' in row) bad.push(`${row.id}: the secret is stored`);
      if (visible.includes(row.hash)) bad.push(`${row.id}: the hash of the secret is in the audit, the feed, a frame or a record`);
      const life = row.expires_at - row.created_at;
      if (life < EXPIRY_FLOOR_S || life > CLASS_LIFETIMES[row.class].cap_s) bad.push(`${row.id}: a lifetime of ${life} s is outside the class's bounds`);
    }
    const minted = this.audit.filter((e) => e.action === 'token_minted').length;
    const revoked = this.audit.filter((e) => e.action === 'token_revoked').length;
    if (minted !== this.tokens.size) bad.push(`${minted} mint entries for ${this.tokens.size} tokens`);
    if (revoked !== [...this.tokens.values()].filter((r) => r.revoked_at !== null).length) bad.push('a revoked token without its one audit entry');
    for (const e of this.audit) if (!AUDIT_ACTIONS.includes(e.action)) bad.push(`audit action ${e.action} is not in the contract`);
    for (const h of this.holds) if (this.tokens.get(h.token_id).revoked_at !== null) bad.push(`a hold socket stays open on revoked ${h.token_id}`);
    return bad;
  }
}
