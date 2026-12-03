// Reference model of the settings and fleet scopes contract (contracts/settings-scopes/v1): the catalogue of settings
// by scope with who may read and who may write each, the authorization rules, the preview and apply of a change, the
// confirmation of a destructive change, write-only secrets, scoped invitations, the owner operations and their
// invariant, the audit, and capability discovery. The validator replays every case against it; a future
// implementation replays the same case files through its own adapter. Synthetic: no network, no database, no real
// clock (the world has a counter of seconds that a case advances).
import { createHash } from 'node:crypto';
import { cmpStamp } from './federation-reference.mjs';

export const CONTRACT_VERSION = '1.0.0-draft.1';
export const SCOPES = ['user', 'application', 'device', 'fleet', 'deployment', 'infrastructure'];
/** What a caller can be to a subject. A role is never a principal by itself: an Instance Admin is `instance_admin` and nothing else. */
export const PRINCIPALS = ['self', 'assigned_user', 'assigned_user_connected', 'fleet_owner', 'instance_admin'];
/** How long a preview may be applied, in seconds. A draft value. */
export const PREVIEW_TTL_S = 300;
/** How long an invitation may be accepted, in seconds. A draft value. */
export const INVITATION_TTL_S = 604800;
/** How long an owned device job may stay queued, in seconds: 7 days, the invitation lifetime. A draft value. */
export const JOB_TTL_S = 604800;
/** The most pending invitations to people with no account that one Fleet Owner may hold, and the most they may create in a rolling day. An operator may lower them (the Deployment keys `invitations.pending_max` and `invitations.daily_max`) and never raise them past these. Reference values. */
export const INVITE_PENDING_MAX = 20;
export const INVITE_DAILY_MAX = 50;
export const INVITE_WINDOW_S = 86400;
export const MAX_SECRET_LENGTH = 256;
export const CONFIRM_MODES = ['never', 'always', 'decrease', 'to_false'];
export const FEATURE_STATES = ['available', 'not_enabled', 'unsupported'];
export const FEATURES = ['co_owners', 'ownership_transfer', 'device_settings', 'secret_provisioning', 'audit', 'retention_settings', 'backup_settings'];
export const INVITATION_KINDS = { deployment_account: 'device_user', fleet_membership: 'device_user', co_owner: 'co_owner' };
export const AUDIT_ACTIONS = ['job_expired', 'setting_conflict', 'setting_changed', 'secret_provisioned', 'changes_applied', 'invitation_created', 'invitation_accepted', 'invitation_revoked', 'owner_removed', 'ownership_transferred'];
export const ERRORS = {
  bad_request: 400, unauthenticated: 401, forbidden: 403, secret_not_readable: 403, self_grant: 403, not_found: 404, preview_not_found: 404,
  version_conflict: 409, preview_required: 409, stale_preview: 409, preview_expired: 409, preview_consumed: 409, confirmation_invalid: 409,
  idempotency_conflict: 409, not_connected: 409, last_owner: 409, invitation_state: 409, already_member: 409,
  invalid_value: 422, field_not_allowed: 422, read_only: 422, use_secret_operation: 422, role_not_grantable: 422,
  confirmation_required: 428, invitation_limit: 429, unsupported: 501, not_enabled: 501, unavailable: 503,
};
export const REASONS = {
  co_owners: 'Co-owner operations are not enabled in this version.',
  device_does_not_advertise: 'The device does not advertise that it can accept this field.',
};

const C = (scope, key, type, o = {}) => ({
  scope, key, type, default: o.default, min: o.min, max: o.max, values: o.values, pattern: o.pattern,
  read: o.read ?? [], write: o.write ?? [], secret: o.secret === true, readonly: o.readonly === true, confirm: o.confirm ?? 'never', device: o.device === true, cls: o.cls ?? 'config',
});
const U = ['self'];
const DEV_READ = ['assigned_user', 'fleet_owner'];
const DEV_PERSONAL = ['assigned_user_connected', 'fleet_owner'];
const OWN = ['fleet_owner'];
const ADM = ['instance_admin'];
/** What an Instance Admin who is not a Fleet Owner may read of a fleet (decided by the owner, 2026-12-03): its name, its owners and its sharing state, and nothing else. */
export const ADMIN_FLEET_READ = ['fleet.name', 'fleet.owners', 'sharing.observations'];
const OWN_OR_ADM = ['fleet_owner', 'instance_admin'];
/** The allowlist. A key that is not here, in the scope named, is refused with field_not_allowed in every operation, whoever asks and whatever a device advertises. */
export const CATALOGUE = [
  C('user', 'profile.display_name', 'string', { max: 64, default: '', read: U, write: U, cls: 'personal' }),
  C('user', 'notifications.enabled', 'bool', { default: true, read: U, write: U, cls: 'personal' }),
  C('user', 'identity.primary', 'string', { max: 64, default: '', read: U, write: U, cls: 'personal' }),
  C('application', 'ui.theme', 'enum', { values: ['light', 'dark', 'system'], default: 'system', read: U, write: U, cls: 'personal' }),
  C('application', 'ui.language', 'string', { pattern: '^[a-z]{2}(-[A-Z]{2})?$', default: 'en', read: U, write: U, cls: 'personal' }),
  C('application', 'cache.offline_enabled', 'bool', { default: false, read: U, write: U, cls: 'personal' }),
  C('application', 'lease.expires_at', 'int', { min: 0, default: 0, read: U, readonly: true, cls: 'status' }),
  C('device', 'display.brightness', 'int', { min: 0, max: 100, default: 50, read: DEV_READ, write: DEV_PERSONAL, device: true, cls: 'personal' }),
  C('device', 'sound.enabled', 'bool', { default: true, read: DEV_READ, write: DEV_PERSONAL, device: true, cls: 'personal' }),
  C('device', 'bluetooth.discoverable', 'bool', { default: false, read: DEV_READ, write: DEV_PERSONAL, device: true, cls: 'personal' }),
  C('device', 'device.name', 'string', { max: 32, default: '', read: DEV_READ, write: OWN, device: true, cls: 'managed' }),
  C('device', 'radio.preset', 'enum', { values: ['preset-a', 'preset-b'], default: 'preset-a', read: DEV_READ, write: OWN, device: true, cls: 'managed' }),
  C('device', 'radio.region', 'enum', { values: ['region-1', 'region-2'], default: 'region-1', read: DEV_READ, write: OWN, device: true, cls: 'managed' }),
  C('device', 'telemetry.mode', 'enum', { values: ['on', 'reduced', 'off'], default: 'reduced', read: DEV_READ, write: OWN, device: true, cls: 'managed' }),
  C('device', 'broker.primary', 'string', { max: 64, default: '', read: DEV_READ, write: OWN, device: true, cls: 'managed' }),
  C('device', 'wifi.psk', 'secret', { secret: true, read: OWN, write: OWN, device: true, cls: 'managed' }),
  C('device', 'firmware.version', 'string', { max: 32, default: '', read: DEV_READ, readonly: true, cls: 'status' }),
  C('device', 'identity.fingerprint', 'string', { max: 64, default: '', read: DEV_READ, readonly: true, cls: 'status' }),
  C('fleet', 'fleet.name', 'string', { min: 1, max: 64, default: 'fleet', read: OWN_OR_ADM, write: OWN }),
  C('fleet', 'fleet.owners', 'string', { default: '', read: OWN_OR_ADM, readonly: true, cls: 'status' }),
  C('fleet', 'defaults.radio.preset', 'enum', { values: ['preset-a', 'preset-b'], default: 'preset-a', read: OWN, write: OWN }),
  C('fleet', 'defaults.radio.region', 'enum', { values: ['region-1', 'region-2'], default: 'region-1', read: OWN, write: OWN }),
  C('fleet', 'defaults.telemetry.mode', 'enum', { values: ['on', 'reduced', 'off'], default: 'reduced', read: OWN, write: OWN }),
  C('fleet', 'alerts.default_level', 'enum', { values: ['info', 'warning', 'critical'], default: 'warning', read: OWN, write: OWN }),
  C('fleet', 'sharing.observations', 'bool', { default: false, read: OWN_OR_ADM, write: OWN, confirm: 'always' }),
  C('fleet', 'sharing.anonymous', 'bool', { default: false, read: OWN, write: OWN }),
  C('fleet', 'defaults.wifi.psk', 'secret', { secret: true, read: OWN, write: OWN }),
  C('fleet', 'channel.fleet_secret', 'secret', { secret: true, read: OWN, write: OWN }),
  C('deployment', 'deployment.name', 'string', { min: 1, max: 64, default: 'deployment', read: ADM, write: ADM }),
  C('deployment', 'ota.night_window_tz', 'string', { pattern: '^(UTC|[A-Za-z_]+/[A-Za-z_]+)$', default: 'UTC', read: ADM, write: ADM }),
  C('deployment', 'retention.observations_days', 'int', { min: 1, default: 365, read: ADM, write: ADM, confirm: 'decrease' }),
  C('deployment', 'retention.coverage_days', 'int', { min: 1, default: 365, read: ADM, write: ADM, confirm: 'decrease' }),
  C('deployment', 'retention.disabled_user_days', 'int', { min: 1, default: 30, read: ADM, readonly: true, cls: 'status' }),
  C('deployment', 'invitations.pending_max', 'int', { min: 1, max: INVITE_PENDING_MAX, default: INVITE_PENDING_MAX, read: ADM, write: ADM }),
  C('deployment', 'invitations.daily_max', 'int', { min: 1, max: INVITE_DAILY_MAX, default: INVITE_DAILY_MAX, read: ADM, write: ADM }),
  C('deployment', 'repeater.guest_password', 'secret', { secret: true, read: ADM, write: ADM }),
  C('infrastructure', 'status.connectivity', 'enum', { values: ['connected', 'unreachable', 'unknown'], default: 'unknown', read: ['instance_admin', 'fleet_owner'], readonly: true, cls: 'summary' }),
  C('infrastructure', 'status.version', 'string', { max: 32, default: '', read: ['instance_admin', 'fleet_owner'], readonly: true, cls: 'summary' }),
  C('infrastructure', 'status.last_report_at', 'int', { min: 0, default: 0, read: ['instance_admin', 'fleet_owner'], readonly: true, cls: 'summary' }),
  C('infrastructure', 'node.label', 'string', { max: 64, default: '', read: ['instance_admin', 'fleet_owner'], write: ADM, cls: 'summary' }),
  C('infrastructure', 'node.location', 'string', { max: 64, default: '', read: ADM, write: ADM }),
  C('infrastructure', 'broker.local_name', 'string', { max: 64, default: '', read: ADM, write: ADM }),
  C('infrastructure', 'alerts.host_local_enabled', 'bool', { default: true, read: ADM, write: ADM }),
  C('infrastructure', 'backup.enabled', 'bool', { default: true, read: ADM, write: ADM, confirm: 'to_false' }),
  C('infrastructure', 'backup.interval_hours', 'int', { min: 1, max: 720, default: 24, read: ADM, write: ADM }),
  C('infrastructure', 'backup.last_run_at', 'int', { min: 0, default: 0, read: ADM, readonly: true, cls: 'status' }),
  C('infrastructure', 'backup.offhost_credential', 'secret', { secret: true, read: ADM, write: ADM }),
  C('infrastructure', 'broker.local_password', 'secret', { secret: true, read: ADM, write: ADM }),
];
const specOf = (scope, key) => CATALOGUE.find((c) => c.scope === scope && c.key === key);
const forScope = (scope) => CATALOGUE.filter((c) => c.scope === scope);
export const NO_PREVIEW_FOR = (spec) => spec.device || spec.confirm !== 'never';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
/** A stamp is the federation stamp of the event that carries the put: `<lamport>@<origin>:<origin_seq>`. It is ordered by the federation contract's own function: the Lamport clock, then the origin by code point, then the sequence. */
export const stampOf = (s) => { const m = /^(\d+)@([A-Za-z0-9_-]+):(\d+)$/.exec(s); return { lamport: Number(m[1]), origin: m[2], origin_seq: Number(m[3]) }; };
export const compareStamps = (a, b) => cmpStamp(stampOf(a), stampOf(b));
/** A put as the federation contract's event: what its fold orders. */
export const toFederationEvent = (ev, deploymentId) => { const st = stampOf(ev.stamp); return { contract: 'mecon-federation/1.0.0-draft.1', deployment_id: deploymentId, origin: st.origin, origin_seq: st.origin_seq, id: `${st.origin}:${st.origin_seq}`, kind: 'setting', entity_id: ev.entity, op: 'put', lamport: st.lamport, data: ev.data }; };
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));

/** Checks one value against its catalogue entry; returns an error message or null. */
export function invalidValue(spec, v) {
  if (spec.type === 'bool') return typeof v === 'boolean' ? null : 'not a boolean';
  if (spec.type === 'enum') return spec.values.includes(v) ? null : 'not one of the values';
  if (spec.type === 'int') {
    if (!Number.isInteger(v)) return 'not an integer';
    if (spec.min !== undefined && v < spec.min) return 'below the minimum';
    if (spec.max !== undefined && v > spec.max) return 'above the maximum';
    return null;
  }
  if (typeof v !== 'string') return 'not a string';
  if (spec.min !== undefined && v.length < spec.min) return 'too short';
  if (spec.max !== undefined && v.length > spec.max) return 'too long';
  if (spec.pattern && !new RegExp(spec.pattern).test(v)) return 'does not match the pattern';
  return null;
}
/** Whether changing a value from `before` to `after` needs the explicit confirmation of the change. */
export function needsConfirmation(spec, before, after) {
  if (before === after) return false;
  if (spec.confirm === 'always') return true;
  if (spec.confirm === 'decrease') return after < before;
  if (spec.confirm === 'to_false') return after === false;
  return false;
}
/** The deep merge a case's `setup` is applied with: objects merge, anything else (arrays included) replaces. */
export function mergeWorld(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
  const out = clone(base ?? {});
  for (const [k, v] of Object.entries(patch)) out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);
  return out;
}

export class Deployment {
  constructor(setup) {
    this.id = setup.deployment_id;
    /** This peer's instance id. A Deployment of several peers is several of these over the same world. */
    this.instance = setup.instance ?? 'peer-a';
    /** The federation event clock of this peer: the Lamport clock and the sequence of the events it originates. There is no other counter. */
    this.lamport = 0;
    this.seq = 0;
    /** entity -> the stamp of the put this peer holds for it. */
    this.applied = new Map();
    this.seenStamps = new Set();
    this.now = setup.now ?? 1000000;
    this.users = clone(setup.users);
    this.fleets = clone(setup.fleets);
    this.devices = clone(setup.devices ?? {});
    this.installations = clone(setup.installations ?? {});
    this.nodes = clone(setup.nodes ?? {});
    this.features = { co_owners: false, ...(setup.features ?? {}) };
    this.store = new Map();
    this.secretValues = new Map();
    this.revs = new Map();
    this.previews = new Map();
    this.idem = new Map();
    this.invitations = new Map();
    this.audit = [];
    this.events = [];
    this.jobs = [];
    this.counters = { req: 0, aud: 0, prv: 0, inv: 0, job: 0 };
    this.auditDown = false;
  }

  // ---- helpers shared by the operations
  next(kind) { return `${kind}-${++this.counters[kind]}`; }
  fail(code, message, retryAfter) {
    return { status: ERRORS[code], error: { code, message: message ?? code.replaceAll('_', ' '), request_id: `req-${++this.counters.req}`, retryable: code === 'unavailable' || code === 'invitation_limit' }, ...(retryAfter === undefined ? {} : { retry_after_s: retryAfter }) };
  }
  ok(status, body) { return { status, body }; }
  revOf(scope, subject) { return this.revs.get(`${scope}/${subject}`) ?? 0; }
  bump(scope, subject) { this.revs.set(`${scope}/${subject}`, this.revOf(scope, subject) + 1); }
  isAdmin(u) { return this.users[u]?.admin === true; }
  owns(u, fleet) { return this.fleets[fleet]?.owners.includes(u) === true; }
  isMember(u, fleet) { return this.fleets[fleet]?.members.includes(u) === true; }
  ownedFleets(u) { return Object.keys(this.fleets).filter((f) => this.owns(u, f)); }
  /** Who is asking. A session of a disabled or unknown user is not a session. */
  session(actor) { return this.users[actor] && this.users[actor].disabled !== true ? actor : null; }

  /** Whether the subject exists, whether the caller has any relation to it, and which principals the caller holds toward it. */
  standing(actor, scope, subject) {
    const held = new Set();
    let exists = false;
    let related = false;
    if (scope === 'user') {
      exists = this.users[subject] !== undefined;
      related = actor === subject || this.isAdmin(actor);
      if (actor === subject) held.add('self');
    } else if (scope === 'application') {
      const inst = this.installations[subject];
      exists = inst !== undefined;
      related = exists && inst.user === actor;
      if (related) held.add('self');
    } else if (scope === 'device') {
      const dev = this.devices[subject];
      exists = dev !== undefined;
      if (exists) {
        related = dev.assigned === actor || dev.connected_by === actor || this.owns(actor, dev.fleet) || this.isMember(actor, dev.fleet) || this.isAdmin(actor);
        if (dev.assigned === actor) held.add('assigned_user');
        if (dev.assigned === actor && dev.connected_by === actor) held.add('assigned_user_connected');
        if (this.owns(actor, dev.fleet)) held.add('fleet_owner');
      }
    } else if (scope === 'fleet') {
      exists = this.fleets[subject] !== undefined;
      related = exists && (this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor));
      if (this.owns(actor, subject)) held.add('fleet_owner');
      if (this.isAdmin(actor)) held.add('instance_admin');
    } else if (scope === 'deployment') {
      exists = subject === this.id;
      related = exists;
      if (this.isAdmin(actor)) held.add('instance_admin');
    } else if (scope === 'infrastructure') {
      const node = this.nodes[subject];
      exists = node !== undefined;
      if (exists) {
        const serving = node.serves.some((f) => this.owns(actor, f));
        related = this.isAdmin(actor) || serving;
        if (this.isAdmin(actor)) held.add('instance_admin');
        if (serving) held.add('fleet_owner');
      }
    }
    return { exists, related, held };
  }
  /** The common start of every operation on a subject: a session, then a subject the caller may know of. */
  open(actor, scope, subject) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    const s = this.standing(actor, scope, subject);
    if (!s.exists || !s.related) return { err: this.fail('not_found') };
    return { s };
  }
  holds(held, list) { return list.some((p) => held.has(p)); }
  /** Whether the caller holds a principal that may write any key of the scope; a caller who does not is refused before the key is looked at. */
  mayWriteAny(held, scope) { return forScope(scope).some((c) => this.holds(held, c.write)); }
  /** Whether the caller may try a write at all: a principal that writes some key, or an assigned user of a device, who is then told whether they hold the connection. */
  mayAttempt(held, scope) { return this.mayWriteAny(held, scope) || (scope === 'device' && held.has('assigned_user')); }
  fleetOf(scope, subject) { return scope === 'device' ? this.devices[subject].fleet : scope === 'fleet' ? subject : null; }
  stored(scope, subject, key) { return this.store.get(`${scope}/${subject}/${key}`); }
  effective(spec, subject) {
    if (spec.scope === 'fleet' && spec.key === 'fleet.owners') return this.fleets[subject].owners.join(',');
    const rec = this.stored(spec.scope, subject, spec.key);
    return rec && rec.removed !== true ? rec.value : spec.default;
  }
  availability(spec, subject) {
    if (spec.scope === 'device' && spec.device && !this.devices[subject].capabilities.includes(spec.key)) return 'unsupported';
    return 'available';
  }
  writeAudit(actor, action, scope, subject, keys, extra = {}) {
    const entry = { id: `aud-${++this.counters.aud}`, at: this.now, actor_id: actor, action, scope, subject_id: subject, keys, request_id: `req-${++this.counters.req}`, ...extra };
    if (scope === 'device' || scope === 'fleet') entry.fleet_id = this.fleetOf(scope, subject);
    this.audit.push(entry);
    return entry.id;
  }
  /** One federated put: stamped by this peer, and based on the stamp of the version its writer saw (null if none). */
  emit(scope, subject, key, data, basedOn) {
    const entity = `${scope}/${subject}/${key}`;
    const stamp = `${++this.lamport}@${this.instance}:${++this.seq}`;
    this.events.push({ kind: 'setting', entity, stamp, data: { scope, subject_id: subject, key, ...data, based_on: basedOn === undefined ? this.applied.get(entity) ?? null : basedOn } });
    this.applied.set(entity, stamp);
  }
  /** A put received through federation: it changes the state of its subject like a local write, the later stamp wins, and a put based on a version older than the one this peer holds is recorded as a conflict. */
  receive(ev) {
    if (this.seenStamps.has(ev.stamp) || stampOf(ev.stamp).origin === this.instance) return { received: false };
    this.seenStamps.add(ev.stamp);
    this.lamport = Math.max(this.lamport, stampOf(ev.stamp).lamport);
    const { scope, subject_id: subject, key } = ev.data;
    const spec = specOf(scope, key);
    const held = this.applied.get(ev.entity);
    let conflict = false;
    if (held !== undefined && (ev.data.based_on === null || compareStamps(ev.data.based_on, held) < 0)) {
      conflict = true;
      this.writeAudit(stampOf(ev.stamp).origin, 'setting_conflict', scope, subject, [key], { stamp: ev.stamp, applied_stamp: held });
    }
    const wins = held === undefined || compareStamps(ev.stamp, held) > 0;
    if (wins) {
      const prev = this.stored(scope, subject, key);
      const removed = ev.data.removed === true;
      const rec = spec.secret ? { removed, version: (prev?.version ?? 0) + 1, ...(removed ? {} : { set_at: ev.data.value.set_at }) } : { value: ev.data.value, removed, version: (prev?.version ?? 0) + 1, acknowledged: prev?.acknowledged ?? null };
      this.store.set(`${scope}/${subject}/${key}`, rec);
      this.applied.set(ev.entity, ev.stamp);
    }
    this.bump(scope, subject);
    return { received: true, conflict, applied: wins };
  }
  /** An owned job that has stayed queued for the job lifetime becomes expired, with an audit entry, and is never delivered afterwards. */
  sweepJobs() {
    let expired = 0;
    for (const job of this.jobs) {
      if (job.peer_id === this.instance && job.state === 'queued' && this.now >= job.created_at + JOB_TTL_S) {
        job.state = 'expired';
        this.writeAudit(this.instance, 'job_expired', job.scope, job.subject_id, job.keys, { target_id: job.id });
        expired++;
      }
    }
    return { expired };
  }
  /** The peer that accepted an apply owns its jobs and is the only one that delivers them, and only while it holds a connection to the device. */
  deliver(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || job.peer_id !== this.instance) return { delivered: false, reason: 'not_owner' };
    this.sweepJobs();
    if (job.state === 'expired') return { delivered: false, reason: 'expired' };
    if (this.devices[job.subject_id].connection_peer !== this.instance) return { delivered: false, reason: 'no_connection' };
    if (job.state !== 'queued') return { delivered: false, reason: 'already_sent' };
    job.state = 'sent';
    return { delivered: true };
  }
  view(spec, subject) {
    const rec = this.stored(spec.scope, subject, spec.key);
    const availability = this.availability(spec, subject);
    const out = { key: spec.key, kind: spec.secret ? 'secret' : spec.readonly ? 'status' : 'value', version: rec?.version ?? 0, availability };
    if (availability === 'unsupported') { out.reason = REASONS.device_does_not_advertise; return out; }
    if (spec.secret) { out.secret = rec && rec.removed !== true ? { state: 'set', set_at: rec.set_at } : { state: 'unset' }; return out; }
    out.value = this.effective(spec, subject);
    out.source = rec && rec.removed !== true ? 'override' : 'default';
    if (spec.scope === 'device' && spec.device) {
      out.acknowledged = rec?.acknowledged ?? null;
      const job = this.jobs.filter((j) => j.scope === 'device' && j.subject_id === subject && j.keys.includes(spec.key)).at(-1);
      if (job) out.job = { id: job.id, peer_id: job.peer_id, state: job.state };
    }
    return out;
  }

  // ---- reads
  readSettings(actor, scope, subject) {
    const o = this.open(actor, scope, subject);
    if (o.err) return o.err;
    const visible = forScope(scope).filter((c) => this.holds(o.s.held, c.read));
    if (visible.length === 0) return this.fail('forbidden');
    return this.ok(200, { scope, subject_id: subject, subject_rev: this.revOf(scope, subject), settings: visible.map((c) => this.view(c, subject)) });
  }
  readSecretStatus(actor, scope, subject, key, { reveal } = {}) {
    const o = this.open(actor, scope, subject);
    if (o.err) return o.err;
    const spec = specOf(scope, key);
    if (!spec || !this.holds(o.s.held, spec.read)) return this.fail('forbidden');
    if (!spec.secret) return this.fail('field_not_allowed');
    if (reveal === true) return this.fail('secret_not_readable');
    const v = this.view(spec, subject);
    if (v.availability === 'unsupported') return this.fail('unsupported');
    return this.ok(200, { key, state: v.secret.state, ...(v.secret.set_at !== undefined ? { set_at: v.secret.set_at } : {}) });
  }

  // ---- the checks a write of one key goes through, shared by the direct write, the preview and the apply
  checkKey(actor, scope, subject, held, key) {
    const spec = specOf(scope, key);
    if (!spec) return { err: this.fail('field_not_allowed') };
    if (spec.readonly) return { err: this.fail('read_only') };
    if (!this.holds(held, spec.write)) {
      if (spec.write.includes('assigned_user_connected') && held.has('assigned_user')) return { err: this.fail('not_connected') };
      return { err: this.fail('forbidden') };
    }
    if (spec.secret) return { err: this.fail('use_secret_operation') };
    return { spec };
  }
  checkValue(spec, change) {
    if (change.reset === true) return null;
    return invalidValue(spec, change.value) ? this.fail('invalid_value') : null;
  }
  checkSupported(spec, subject) {
    return this.availability(spec, subject) === 'unsupported' ? this.fail('unsupported') : null;
  }

  // ---- a direct write of one value
  writeSetting(actor, scope, subject, key, body) {
    const o = this.open(actor, scope, subject);
    if (o.err) return o.err;
    if (!this.mayAttempt(o.s.held, scope)) return this.fail('forbidden');
    const k = this.checkKey(actor, scope, subject, o.s.held, key);
    if (k.err) return k.err;
    const bad = this.checkValue(k.spec, body);
    if (bad) return bad;
    const unsupported = this.checkSupported(k.spec, subject);
    if (unsupported) return unsupported;
    if (NO_PREVIEW_FOR(k.spec)) return this.fail('preview_required');
    const rec = this.stored(scope, subject, key);
    if ((rec?.version ?? 0) !== body.expected_version) return this.fail('version_conflict');
    if (this.auditDown) return this.fail('unavailable');
    const written = this.put(scope, subject, k.spec, body);
    const audit_id = this.writeAudit(actor, 'setting_changed', scope, subject, [key]);
    this.bump(scope, subject);
    return this.ok(200, { key, scope, subject_id: subject, version: written.version, value: this.effective(k.spec, subject), source: body.reset === true ? 'default' : 'override', audit_id, subject_rev: this.revOf(scope, subject) });
  }
  /** One versioned put: a reset is a put with removed true, never a deletion. */
  put(scope, subject, spec, change, basedOn) {
    const prev = this.stored(scope, subject, spec.key);
    const rec = { value: change.reset === true ? spec.default : change.value, removed: change.reset === true, version: (prev?.version ?? 0) + 1, acknowledged: prev?.acknowledged ?? null };
    this.store.set(`${scope}/${subject}/${spec.key}`, rec);
    this.emit(scope, subject, spec.key, { value: rec.value, ...(rec.removed ? { removed: true } : {}) }, basedOn);
    return rec;
  }

  // ---- secrets
  provisionSecret(actor, scope, subject, key, body) {
    const o = this.open(actor, scope, subject);
    if (o.err) return o.err;
    if (!this.mayWriteAny(o.s.held, scope)) return this.fail('forbidden');
    const spec = specOf(scope, key);
    if (!spec || !spec.secret) return this.fail('field_not_allowed');
    if (!this.holds(o.s.held, spec.write)) return this.fail('forbidden');
    if (body.action === 'set' && (typeof body.value !== 'string' || body.value.length < 1 || body.value.length > MAX_SECRET_LENGTH)) return this.fail('invalid_value');
    if (body.action === 'clear' && body.value !== undefined) return this.fail('invalid_value');
    const unsupported = this.checkSupported(spec, subject);
    if (unsupported) return unsupported;
    const prev = this.stored(scope, subject, key);
    const wasSet = prev !== undefined && prev.removed !== true;
    if (body.action === 'clear' && !wasSet) return this.ok(200, { key, scope, subject_id: subject, state: 'unset', replaced: false, delivery: 'stored' });
    if (this.auditDown) return this.fail('unavailable');
    const set = body.action === 'set';
    const rec = { removed: !set, version: (prev?.version ?? 0) + 1, ...(set ? { set_at: this.now } : {}) };
    this.store.set(`${scope}/${subject}/${key}`, rec);
    if (set) this.secretValues.set(`${scope}/${subject}/${key}`, body.value); else this.secretValues.delete(`${scope}/${subject}/${key}`);
    this.emit(scope, subject, key, set ? { value: { state: 'set', set_at: this.now } } : { value: { state: 'unset' }, removed: true });
    const out = { key, scope, subject_id: subject, state: set ? 'set' : 'unset', ...(set ? { set_at: this.now } : {}), replaced: set && wasSet, delivery: spec.device ? 'queued' : 'stored' };
    if (spec.device) { out.job_id = this.next('job'); out.peer_id = this.instance; this.jobs.push({ id: out.job_id, scope, subject_id: subject, keys: [key], state: 'queued', peer_id: this.instance, created_at: this.now }); }
    out.audit_id = this.writeAudit(actor, 'secret_provisioned', scope, subject, [key]);
    this.bump(scope, subject);
    return this.ok(200, out);
  }

  // ---- preview and apply
  previewChanges(actor, scope, subject, body) {
    const o = this.open(actor, scope, subject);
    if (o.err) return o.err;
    if (!this.mayAttempt(o.s.held, scope)) return this.fail('forbidden');
    const list = body.changes;
    if (!Array.isArray(list) || list.length < 1) return this.fail('invalid_value');
    if (new Set(list.map((c) => c.key)).size !== list.length) return this.fail('invalid_value');
    const changes = [];
    for (const change of list) {
      const k = this.checkKey(actor, scope, subject, o.s.held, change.key);
      if (k.err) return k.err;
      const bad = this.checkValue(k.spec, change);
      if (bad) return bad;
      const unsupported = this.checkSupported(k.spec, subject);
      if (unsupported) return unsupported;
      const before = this.effective(k.spec, subject);
      const after = change.reset === true ? k.spec.default : change.value;
      // a device value whose job expired was never delivered: the same value is a change again, and makes a new job
      const resend = k.spec.device && this.jobs.filter((j) => j.scope === scope && j.subject_id === subject && j.keys.includes(change.key)).at(-1)?.state === 'expired';
      changes.push({
        key: change.key, effect: before === after && !resend ? 'unchanged' : change.reset === true ? 'reset' : 'set', before, after,
        requires_confirmation: needsConfirmation(k.spec, before, after), delivery: k.spec.device ? 'device_job' : 'backend', ...(change.reset === true ? { reset: true } : {}),
      });
    }
    const id = this.next('prv');
    const requires = changes.some((c) => c.requires_confirmation);
    const p = { id, actor, scope, subject, rev: this.revOf(scope, subject), expires_at: this.now + PREVIEW_TTL_S, changes, requires_confirmation: requires, consumed: false };
    if (requires) p.confirm_token = `ct_${sha(`${id}|${actor}|${canon(changes)}`).slice(0, 32)}`;
    this.previews.set(id, p);
    return this.ok(200, { preview_id: id, scope, subject_id: subject, subject_rev: p.rev, expires_at: p.expires_at, requires_confirmation: requires, ...(requires ? { confirm_token: p.confirm_token } : {}), changes });
  }
  applyChanges(actor, previewId, { idempotency_key: idem, confirm_token: token } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const p = this.previews.get(previewId);
    if (!p || p.actor !== actor) return this.fail('preview_not_found');
    const o = this.open(actor, p.scope, p.subject);
    if (o.err) return o.err;
    for (const c of p.changes) {
      const k = this.checkKey(actor, p.scope, p.subject, o.s.held, c.key);
      if (k.err) return k.err;
      const unsupported = this.checkSupported(k.spec, p.subject);
      if (unsupported) return unsupported;
    }
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    if (p.consumed) return this.fail('preview_consumed');
    if (this.now >= p.expires_at) return this.fail('preview_expired');
    if (this.revOf(p.scope, p.subject) !== p.rev) return this.fail('stale_preview');
    if (p.requires_confirmation) {
      if (token === undefined) return this.fail('confirmation_required');
      if (token !== p.confirm_token) return this.fail('confirmation_invalid');
    }
    const changed = p.changes.filter((c) => c.effect !== 'unchanged');
    if (changed.length > 0 && this.auditDown) return this.fail('unavailable');
    const results = [];
    for (const c of p.changes) {
      if (c.effect === 'unchanged') { results.push({ key: c.key, result: 'unchanged' }); continue; }
      const spec = specOf(p.scope, c.key);
      const rec = this.put(p.scope, p.subject, spec, c.reset === true ? { reset: true } : { value: c.after });
      if (spec.device) {
        const job = { id: this.next('job'), scope: p.scope, subject_id: p.subject, keys: [c.key], state: 'queued', version: rec.version, peer_id: this.instance, created_at: this.now };
        this.jobs.push(job);
        results.push({ key: c.key, result: 'queued', job_id: job.id, peer_id: this.instance, version: rec.version });
      } else results.push({ key: c.key, result: 'applied', version: rec.version });
    }
    let audit_id = null;
    if (changed.length > 0) {
      audit_id = this.writeAudit(actor, 'changes_applied', p.scope, p.subject, changed.map((c) => c.key), { preview_id: p.id });
      this.bump(p.scope, p.subject);
    }
    p.consumed = true;
    const body = { preview_id: p.id, scope: p.scope, subject_id: p.subject, audit_id, subject_rev: this.revOf(p.scope, p.subject), results };
    this.idem.set(`${actor}|${idem}`, { preview: previewId, body });
    return this.ok(200, body);
  }
  /** The device confirms a job: what it acknowledged is now the desired value, and the state of the subject has changed. */
  acknowledge(deviceId, key) {
    const rec = this.stored('device', deviceId, key);
    rec.acknowledged = rec.value;
    this.bump('device', deviceId);
  }

  // ---- invitations
  inviteStanding(actor, kind, subject) {
    if (kind === 'deployment_account') return subject === this.id ? { ok: true, mayInvite: this.isAdmin(actor) } : { ok: false };
    const f = this.fleets[subject];
    if (!f || !(this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor))) return { ok: false };
    return { ok: true, mayInvite: this.owns(actor, subject) };
  }
  createInvitation(actor, body) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (!(body.kind in INVITATION_KINDS)) return this.fail('invalid_value');
    const st = this.inviteStanding(actor, body.kind, body.subject_id);
    if (!st.ok) return this.fail('not_found');
    if (!st.mayInvite) return this.fail('forbidden');
    if (body.role !== INVITATION_KINDS[body.kind]) return this.fail('role_not_grantable');
    if (body.kind === 'co_owner' && !this.features.co_owners) return this.fail('not_enabled', REASONS.co_owners);
    if (body.kind === 'deployment_account' && this.users[body.invitee]) return this.fail('already_member');
    if (body.kind !== 'deployment_account') {
      const u = this.users[body.invitee];
      // A Fleet Owner may invite a person who has no account straight into the fleet (decided by the owner, 2026-12-03). The role is the kind's and the fleet is the one named; a co-owner is always an existing account.
      const newPerson = !u && body.kind === 'fleet_membership';
      if (!newPerson && (!u || u.disabled === true)) return this.fail('invalid_value');
      if (!newPerson && (this.owns(body.invitee, body.subject_id) || (body.kind === 'fleet_membership' && this.isMember(body.invitee, body.subject_id)))) return this.fail('already_member');
    }
    if ([...this.invitations.values()].some((i) => i.state === 'pending' && i.kind === body.kind && i.subject_id === body.subject_id && i.invitee === body.invitee)) return this.fail('invitation_state');
    if (!this.users[body.invitee] && body.kind === 'fleet_membership') {
      // the Deployment sends the mail, so what one owner may send is bounded
      const mine = [...this.invitations.values()].filter((i) => i.created_by === actor && i.kind === 'fleet_membership' && !this.users[i.invitee]);
      const pendingMax = this.effective(specOf('deployment', 'invitations.pending_max'), this.id);
      const dailyMax = this.effective(specOf('deployment', 'invitations.daily_max'), this.id);
      if (mine.filter((i) => i.state === 'pending' && this.now < i.expires_at).length >= pendingMax) return this.fail('invitation_limit', 'too many invitations are pending');
      const day = mine.filter((i) => i.created_at > this.now - INVITE_WINDOW_S).map((i) => i.created_at).sort((a, b) => a - b);
      if (day.length >= dailyMax) return this.fail('invitation_limit', 'too many invitations in a day', day[day.length - dailyMax] + INVITE_WINDOW_S - this.now);
    }
    if (this.auditDown) return this.fail('unavailable');
    const inv = { id: this.next('inv'), kind: body.kind, subject_id: body.subject_id, invitee: body.invitee, role: body.role, state: 'pending', created_by: actor, created_at: this.now, expires_at: this.now + INVITATION_TTL_S };
    this.invitations.set(inv.id, inv);
    inv.audit_id = this.writeAudit(actor, 'invitation_created', body.kind === 'deployment_account' ? 'deployment' : 'fleet', body.subject_id, [], { target_id: inv.id });
    return this.ok(201, { ...inv });
  }
  listInvitations(actor, { subject_id: subject, kind } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const k = kind ?? (subject === this.id ? 'deployment_account' : 'fleet_membership');
    const st = this.inviteStanding(actor, k, subject);
    if (!st.ok) return this.fail('not_found');
    if (!st.mayInvite) return this.fail('forbidden');
    return this.ok(200, { invitations: [...this.invitations.values()].filter((i) => i.subject_id === subject).map((i) => ({ ...i })) });
  }
  acceptInvitation(actor, id) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const inv = this.invitations.get(id);
    if (!inv || inv.invitee !== actor) return this.fail('not_found');
    if (inv.state !== 'pending') return this.fail('invitation_state');
    if (this.now >= inv.expires_at) { inv.state = 'expired'; return this.fail('invitation_state'); }
    if (this.auditDown) return this.fail('unavailable');
    const f = this.fleets[inv.subject_id];
    if (inv.kind === 'co_owner') f.owners.push(actor); else f.members.push(actor);
    inv.state = 'accepted';
    this.bump('fleet', inv.subject_id);
    this.writeAudit(actor, 'invitation_accepted', 'fleet', inv.subject_id, [], { target_id: inv.id });
    return this.ok(200, { ...inv });
  }
  revokeInvitation(actor, id) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const inv = this.invitations.get(id);
    if (!inv) return this.fail('not_found');
    const st = this.inviteStanding(actor, inv.kind, inv.subject_id);
    if (!st.ok) return this.fail('not_found');
    if (!st.mayInvite) return this.fail('forbidden');
    if (inv.state !== 'pending') return this.fail('invitation_state');
    if (this.auditDown) return this.fail('unavailable');
    inv.state = 'revoked';
    this.writeAudit(actor, 'invitation_revoked', inv.kind === 'deployment_account' ? 'deployment' : 'fleet', inv.subject_id, [], { target_id: inv.id });
    return this.ok(200, { ...inv });
  }

  // ---- owner operations: always a preview first, then an execution that names the preview and carries its confirmation
  ownershipPlan(actor, fleetId, op, args) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    const f = this.fleets[fleetId];
    if (!f || !(this.owns(actor, fleetId) || this.isMember(actor, fleetId) || this.isAdmin(actor))) return { err: this.fail('not_found') };
    const owner = this.owns(actor, fleetId);
    if (op === 'remove') {
      if (!owner) return { err: this.fail('forbidden') };
      if (!this.features.co_owners) return { err: this.fail('not_enabled', REASONS.co_owners) };
      if (!f.owners.includes(args.user_id)) return { err: this.fail('invalid_value') };
      if (f.owners.length === 1) return { err: this.fail('last_owner') };
      return { owners: f.owners.filter((u) => u !== args.user_id), action: 'owner_removed' };
    }
    if (!owner && !this.isAdmin(actor)) return { err: this.fail('forbidden') };
    if (args.to_user_id === actor && !owner) return { err: this.fail('self_grant') };
    const to = this.users[args.to_user_id];
    if (!to || to.disabled === true || f.owners.includes(args.to_user_id)) return { err: this.fail('invalid_value') };
    if (!f.owners.includes(args.from_user_id)) return { err: this.fail('invalid_value') };
    return { owners: [...f.owners.filter((u) => u !== args.from_user_id), args.to_user_id], action: 'ownership_transferred' };
  }
  ownership(actor, fleetId, op, body) {
    const plan = this.ownershipPlan(actor, fleetId, op, body);
    if (plan.err) return plan.err;
    // the arguments of the two operations have different names, so a preview of one is never the preview of the other
    const args = op === 'remove' ? { user_id: body.user_id } : { from_user_id: body.from_user_id, to_user_id: body.to_user_id };
    if (body.dry_run === true) {
      const id = this.next('prv');
      const p = { id, actor, scope: 'fleet', subject: fleetId, rev: this.revOf('fleet', fleetId), expires_at: this.now + PREVIEW_TTL_S, args, consumed: false };
      p.confirm_token = `ct_${sha(`${id}|${actor}|${op}|${canon(args)}`).slice(0, 32)}`;
      this.previews.set(id, p);
      return this.ok(200, { preview_id: id, fleet_id: fleetId, operation: op, owners_before: [...this.fleets[fleetId].owners], owners_after: plan.owners, subject_rev: p.rev, expires_at: p.expires_at, requires_confirmation: true, confirm_token: p.confirm_token });
    }
    const p = this.previews.get(body.preview_id);
    if (body.preview_id === undefined) return this.fail('preview_required');
    if (!p || p.actor !== actor || p.subject !== fleetId || canon(p.args) !== canon(args)) return this.fail('preview_not_found');
    if (p.consumed) return this.fail('preview_consumed');
    if (this.now >= p.expires_at) return this.fail('preview_expired');
    if (this.revOf('fleet', fleetId) !== p.rev) return this.fail('stale_preview');
    if (body.confirm_token === undefined) return this.fail('confirmation_required');
    if (body.confirm_token !== p.confirm_token) return this.fail('confirmation_invalid');
    if (this.auditDown) return this.fail('unavailable');
    this.fleets[fleetId].owners = plan.owners;
    p.consumed = true;
    this.bump('fleet', fleetId);
    const audit_id = this.writeAudit(actor, plan.action, 'fleet', fleetId, [], { target_id: op === 'remove' ? args.user_id : args.to_user_id });
    return this.ok(200, { fleet_id: fleetId, owners: [...plan.owners], audit_id, subject_rev: this.revOf('fleet', fleetId) });
  }

  // ---- audit
  auditVisible(actor, e) {
    if (e.scope === 'fleet' || e.scope === 'device') return this.owns(actor, e.fleet_id) || (this.isAdmin(actor) && e.action === 'ownership_transferred');
    return true;
  }
  readAudit(actor, { scope, subject_id: subject, after } = {}) {
    const o = this.open(actor, scope, subject);
    if (o.err) return o.err;
    const may = { user: false, application: false, deployment: this.isAdmin(actor), infrastructure: this.isAdmin(actor), fleet: this.owns(actor, subject) || this.isAdmin(actor), device: o.s.held.has('fleet_owner') };
    if (!may[scope]) return this.fail('forbidden');
    const from = after === undefined ? 0 : Number(after.replace('aud-', ''));
    const entries = this.audit.filter((e) => e.scope === scope && e.subject_id === subject && Number(e.id.replace('aud-', '')) > from && this.auditVisible(actor, e));
    return this.ok(200, { entries: entries.map((e) => ({ ...e })) });
  }

  // ---- capability discovery
  capabilities(actor, { scope, subject_id: subject } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const scopes = [{ scope: 'user', subject_id: actor, read: true, write: true }];
    for (const [id, inst] of Object.entries(this.installations)) if (inst.user === actor) scopes.push({ scope: 'application', subject_id: id, read: true, write: true });
    for (const id of Object.keys(this.devices)) {
      const s = this.standing(actor, 'device', id);
      if (s.held.size > 0) scopes.push({ scope: 'device', subject_id: id, read: true, write: this.mayWriteAny(s.held, 'device') });
    }
    for (const f of Object.keys(this.fleets)) if (this.owns(actor, f) || this.isAdmin(actor)) scopes.push({ scope: 'fleet', subject_id: f, read: true, write: this.owns(actor, f) });
    scopes.push({ scope: 'deployment', subject_id: this.id, read: this.isAdmin(actor), write: this.isAdmin(actor) });
    for (const id of Object.keys(this.nodes)) {
      const s = this.standing(actor, 'infrastructure', id);
      if (s.held.size > 0) scopes.push({ scope: 'infrastructure', subject_id: id, read: true, write: s.held.has('instance_admin') });
    }
    const features = FEATURES.map((name) => (name === 'co_owners' && !this.features.co_owners ? { name, state: 'not_enabled', reason: REASONS.co_owners } : { name, state: 'available' }));
    const body = { contract: `mecon-settings-scopes/${CONTRACT_VERSION}`, caller: { user_id: actor, is_admin: this.isAdmin(actor), owned_fleets: this.ownedFleets(actor) }, scopes, features };
    if (scope !== undefined) {
      const o = this.open(actor, scope, subject);
      if (o.err) return o.err;
      body.subject = {
        scope, subject_id: subject,
        keys: forScope(scope).filter((c) => this.holds(o.s.held, c.read) || this.holds(o.s.held, c.write)).map((c) => ({
          key: c.key, read: this.holds(o.s.held, c.read), write: this.holds(o.s.held, c.write) && this.availability(c, subject) === 'available', availability: this.availability(c, subject),
        })),
      };
    }
    return this.ok(200, body);
  }

  /** What must hold after every step of every case, whatever the step was. */
  invariants(planted) {
    const bad = [];
    for (const [id, f] of Object.entries(this.fleets)) if (f.owners.length < 1) bad.push(`fleet ${id} has no owner`);
    const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()], this.jobs, [...this.invitations.values()]]);
    for (const s of planted) if (visible.includes(s)) bad.push(`a secret literal is in the audit, an event, a preview, a job or an invitation`);
    for (const e of this.audit) if (!AUDIT_ACTIONS.includes(e.action)) bad.push(`audit action ${e.action} is not in the contract`);
    return bad;
  }
}
