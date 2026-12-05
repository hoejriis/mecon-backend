// Reference model of the Device Management API contract (contracts/device-management/v1): the caller-facing operations on a
// device (enrolment and first pairing, assignment and unassignment, a firmware update, health, diagnostics and log reads,
// capability discovery), the per-role allowlist of those operations, the preview and apply with a confirmation token, every
// operation as a job in the states of the job lifecycle contract, owned by the peer that accepted it and expiring after the
// job lifetime of the settings and fleet scopes contract, the audit with ids only, and the one federated fact (an assignment).
// The validator replays every case against it; a future implementation replays the same case files through its own adapter.
// Synthetic: no network, no database, no device, no real clock (the world has a counter of seconds that a case advances).
import { createHash } from 'node:crypto';
import { cmpStamp } from './federation-reference.mjs';

export const CONTRACT_VERSION = '1.0.0-draft.3';
/** What a caller can be to a device. A role is never a principal by itself: an Instance Admin holds `instance_admin` and no device operation. */
export const PRINCIPALS = ['assigned_user', 'enrolee', 'fleet_owner', 'instance_admin'];
/** How long a preview may be applied, in seconds. A draft value. */
export const PREVIEW_TTL_S = 300;
/** How long a job may stay queued before it expires, in seconds: 7 days, the job lifetime of the settings and fleet scopes contract. A request may ask for less and never for more. */
export const JOB_TTL_S = 604800;
/** The default lifetime of an enrolment, in seconds. A draft value. */
export const ENROLMENT_TTL_S = 900;
/** The default lifetime of a read job, in seconds (the job lifecycle default). */
export const READ_TTL_S = 600;
/** How long a dispatched job may stay unsettled, counted from the last thing the device reported about it (its dispatch when it reported nothing), before it ends `unknown` (the job lifecycle's abandon deadline). An enrolment has the window of its provisioning instead: ENROLMENT_TTL_S from the bind. */
export const ABANDON_S = 3600;
export const MAX_DEVICES_PER_USER = 5;
/** The most read jobs that may be open on one device at once. */
export const MAX_OPEN_READS = 3;
export const LOG_LINES_DEFAULT = 50;
export const LOG_LINES_MAX = 200;
export const JOB_STATES = ['accepted', 'dispatched', 'running', 'succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown'];
export const TERMINAL = ['succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown'];
/** The moves of the job lifecycle contract. A terminal state never changes. */
export const TRANSITIONS = {
  accepted: ['dispatched', 'cancelled', 'expired', 'refused'],
  dispatched: ['running', 'succeeded', 'failed', 'refused', 'cancelled', 'unknown'],
  running: ['succeeded', 'failed', 'cancelled', 'unknown'],
};
/** Which reasons fit which terminal state: the job lifecycle's, less the two it has for a device that lost a job, plus `agent_reported`, which this contract adds for an end that an agent and not the device reports. */
export const OUTCOME_REASONS = {
  succeeded: ['device_final'], failed: ['device_final', 'agent_reported'], refused: ['authority', 'nothing_ran'],
  cancelled: ['caller_before_dispatch', 'device_confirmed'], expired: ['expiry'], unknown: ['abandon_deadline', 'device_reported_unknown'],
};
export const JOB_OPERATIONS = ['device.enrol', 'device.assign', 'device.unassign', 'firmware.update', 'health.read', 'diagnostics.read', 'logs.read'];
export const UPDATE_METHODS = ['ota', 'serial_dfu'];
/** The phases of an update as the device (or the agent that holds it) reports them, in order. A phase never moves back. */
export const UPDATE_PHASES = ['queued', 'offered', 'fetching', 'ready', 'transferring', 'rebooting', 'installed_pending_hello'];
export const UPDATE_FINAL_PHASES = ['confirmed', 'reverted', 'failed', 'needs_recovery', 'cancelled', 'unknown'];
/** The phases in which an update can still be cancelled: nothing has been written to the device yet. */
export const CANCELLABLE_PHASES = ['queued', 'offered', 'fetching', 'ready'];
export const ENROLMENT_STATES = ['open', 'bound', 'completed', 'failed', 'cancelled', 'expired'];
export const FEATURE_STATES = ['available', 'not_enabled', 'unsupported'];
export const FEATURES = ['enrolment', 'assignment', 'firmware_update', 'health_read', 'diagnostics_read', 'log_read', 'downgrade'];
export const AUDIT_ACTIONS = ['enrolment_created', 'enrolment_bound', 'enrolment_completed', 'enrolment_failed', 'device_assigned', 'device_unassigned', 'update_started', 'update_finished', 'job_requested', 'job_cancelled', 'job_expired', 'job_refused', 'recovery_flagged', 'recovery_cleared'];
export const ERRORS = {
  bad_request: 400, unauthenticated: 401, forbidden: 403, not_found: 404, preview_not_found: 404,
  already_enrolled: 409, wrong_fleet: 409, enrolment_state: 409, device_assigned: 409, not_assigned: 409, assignment_limit: 409,
  device_busy: 409, needs_recovery: 409, not_reachable: 409, not_cancellable: 409,
  stale_preview: 409, preview_expired: 409, preview_consumed: 409, confirmation_invalid: 409, idempotency_conflict: 409,
  invalid_value: 422, user_not_in_fleet: 422, role_mismatch: 422, proof_invalid: 422, release_not_published: 422, release_incompatible: 422,
  confirmation_required: 428, unsupported: 501, not_enabled: 501, unavailable: 503,
};
export const REASONS = {
  downgrade: 'Installing an older release is not enabled in this version.',
  no_capability: 'The device does not advertise that it can do this.',
  role: 'This operation does not apply to a device of this role.',
};
/** The actor of a change the contract makes by itself. It is not an account and holds no session: no request is ever made as `system`. */
export const SYSTEM = 'system';
/** What the system does by itself, each triggered by an event on the accepting peer and never asked for by any principal: `callable_by` is empty for every row. */
export const SYSTEM_OPERATIONS = {
  'system.device.unassign': { actor: SYSTEM, trigger: 'account_disabled', job_operation: 'device.unassign', audit_action: 'device_unassigned', needs_preview: false, callable_by: [] },
};
const READ_OPS = { 'health.read': 'health.read', 'diagnostics.read': 'diagnostics.read', 'logs.read': 'logs.read' };

/**
 * The per-role allowlist: for each caller-facing operation, the principals that may ask for it. An Instance Admin who does not
 * own the fleet is in none of them, and no row grants more than the roles and permissions document does.
 */
export const OPERATIONS = {
  'enrolment.create': { allow: ['fleet_owner'], kind: 'enrol' },
  'enrolment.complete': { allow: ['enrolee'], kind: 'enrol' },
  'device.read': { allow: ['assigned_user', 'fleet_owner'], kind: 'direct' },
  'releases.list': { allow: ['fleet_owner'], kind: 'direct' },
  'audit.read': { allow: ['fleet_owner'], kind: 'direct' },
  'health.read': { allow: ['assigned_user', 'fleet_owner'], kind: 'read', capability: 'health.read' },
  'diagnostics.read': { allow: ['fleet_owner'], kind: 'read', capability: 'diagnostics.read' },
  'logs.read': { allow: ['fleet_owner'], kind: 'read', capability: 'logs.read' },
  'firmware.update': { allow: ['fleet_owner'], kind: 'change' },
  'device.assign': { allow: ['fleet_owner'], kind: 'change' },
  'device.unassign': { allow: ['fleet_owner'], kind: 'change' },
};

const sha = (text) => createHash('sha256').update(text).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
/** A stamp is the federation stamp of the event that carries the put: `<lamport>@<origin>:<origin_seq>`, ordered by the federation contract's own function. */
export const stampOf = (s) => { const m = /^(\d+)@([A-Za-z0-9_-]+):(\d+)$/.exec(s); return { lamport: Number(m[1]), origin: m[2], origin_seq: Number(m[3]) }; };
export const compareStamps = (a, b) => cmpStamp(stampOf(a), stampOf(b));
/** An assignment put as the federation contract's event. */
export const toFederationEvent = (ev, deploymentId) => { const st = stampOf(ev.stamp); return { contract: 'mecon-federation/1.0.0-draft.1', deployment_id: deploymentId, origin: st.origin, origin_seq: st.origin_seq, id: `${st.origin}:${st.origin_seq}`, kind: 'assignment', entity_id: ev.entity, op: 'put', lamport: st.lamport, data: ev.data }; };
/** Compares two dotted versions of three numbers. */
export const cmpVersion = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
/** The deep merge a case's `setup` is applied with: objects merge, anything else (arrays included) replaces. */
export function mergeWorld(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
  const out = clone(base ?? {});
  for (const [k, v] of Object.entries(patch)) out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);
  return out;
}
/** The proof a device gives after it was provisioned: what the Backend expects to read back from its own `deployment.get` answer. A stand-in for a signature. */
export const proofFor = (enrolmentId, fingerprint, deploymentId) => `pf_${sha(`${enrolmentId}|${fingerprint}|${deploymentId}`).slice(0, 24)}`;

const FP = /^fp-[a-z0-9-]{4,32}$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const ID = /^[A-Za-z0-9._-]{1,64}$/;

export class Backend {
  constructor(setup) {
    this.id = setup.deployment_id;
    /** This peer's instance id. A Deployment of several peers is several of these over the same world. */
    this.instance = setup.instance ?? 'peer-a';
    this.lamport = 0;
    this.seq = 0;
    this.applied = new Map();
    this.seenStamps = new Set();
    this.now = setup.now ?? 1000000;
    this.users = clone(setup.users);
    this.fleets = clone(setup.fleets);
    this.devices = clone(setup.devices ?? {});
    this.releases = clone(setup.releases ?? {});
    this.features = { downgrade: false, ...(setup.features ?? {}) };
    this.revs = new Map();
    this.previews = new Map();
    this.enrolments = new Map();
    this.idem = new Map();
    this.jobs = [];
    this.audit = [];
    this.events = [];
    this.counters = { req: 0, aud: 0, prv: 0, job: 0, enr: 0, dev: 0 };
    this.auditDown = false;
    this.ignored = 0;
  }

  // ---- helpers shared by the operations
  next(kind) { return `${kind}-${++this.counters[kind]}`; }
  fail(code, message) {
    return { status: ERRORS[code], error: { code, message: message ?? code.replaceAll('_', ' '), request_id: `req-${++this.counters.req}`, retryable: code === 'unavailable' } };
  }
  ok(status, body) { return { status, body }; }
  revOf(device) { return this.revs.get(device) ?? 0; }
  bump(device) { this.revs.set(device, this.revOf(device) + 1); }
  isAdmin(u) { return this.users[u]?.admin === true; }
  owns(u, fleet) { return this.fleets[fleet]?.owners.includes(u) === true; }
  isMember(u, fleet) { return this.fleets[fleet]?.members.includes(u) === true; }
  ownedFleets(u) { return Object.keys(this.fleets).filter((f) => this.owns(u, f)); }
  enabled(u) { return u !== SYSTEM && this.users[u] !== undefined && this.users[u].disabled !== true; }
  /** Who is asking. A session of a disabled or unknown user is not a session. */
  session(actor) { return this.enabled(actor) ? actor : null; }
  assignedCount(user) { return Object.values(this.devices).filter((d) => d.assigned === user).length; }
  allowed(operation, held) { return OPERATIONS[operation].allow.some((p) => held.has(p)); }

  /** Whether the device exists, whether the caller has any relation to it, and which principals the caller holds toward it. */
  standing(actor, deviceId) {
    const dev = this.devices[deviceId];
    const held = new Set();
    if (!dev) return { exists: false, related: false, held };
    if (dev.assigned === actor) held.add('assigned_user');
    if (this.owns(actor, dev.fleet)) held.add('fleet_owner');
    if (this.isAdmin(actor)) held.add('instance_admin');
    const related = held.size > 0 || this.isMember(actor, dev.fleet);
    return { exists: true, related, held, dev };
  }
  /** The common start of every operation on a device: a session, then a device the caller may know of. */
  open(actor, deviceId) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    const s = this.standing(actor, deviceId);
    if (!s.exists || !s.related) return { err: this.fail('not_found') };
    return { s, dev: s.dev };
  }
  /** The same for a fleet: its owners, its members and an Instance Admin know it exists. */
  openFleet(actor, fleetId) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    const f = this.fleets[fleetId];
    if (!f || !(this.owns(actor, fleetId) || this.isMember(actor, fleetId) || this.isAdmin(actor))) return { err: this.fail('not_found') };
    return { fleet: f };
  }
  availability(operation, dev) {
    if (READ_OPS[operation]) return dev.capabilities.includes(READ_OPS[operation]) ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_capability };
    if (operation === 'firmware.update') return dev.capabilities.some((c) => c === 'update.ota' || c === 'update.serial_dfu') ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_capability };
    if (operation === 'device.assign' || operation === 'device.unassign') return dev.role === 'companion' ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.role };
    return { availability: 'available' };
  }
  writeAudit(actor, action, ids = {}) {
    const entry = { id: `aud-${++this.counters.aud}`, at: this.now, actor_id: actor, action, ...Object.fromEntries(Object.entries(ids).filter(([, v]) => v !== undefined && v !== null)), request_id: `req-${++this.counters.req}` };
    this.audit.push(entry);
    return entry.id;
  }
  /** One federated assignment put: the device's one assignee, stamped by this peer. */
  emitAssignment(deviceId, userId) {
    const dev = this.devices[deviceId];
    const stamp = `${++this.lamport}@${this.instance}:${++this.seq}`;
    this.events.push({ kind: 'assignment', entity: deviceId, stamp, data: { device_id: deviceId, fleet_id: dev.fleet, user_id: userId } });
    this.applied.set(deviceId, stamp);
  }
  /** Whether this peer holds the connection to the device: the only peer that can deliver the device-side step. */
  holds(dev) { return dev.connection_peer === this.instance; }
  /**
   * The system-initiated unassignment: an account of this Deployment was disabled on this peer (the Admin API's confirmed disable, whose
   * federated revocation is `revocation_id`). Every device assigned to the account is unassigned at once, with the same job, states, lifetime
   * and audit entry as an owner's unassignment, made by `system` and with no preview or confirmation token: the disable was already
   * confirmed. Nothing waits for the device. It is not an operation of the API: no request reaches it. A device being updated is
   * unassigned all the same. The identity-retirement job is made here only when this peer holds the device's connection; otherwise the
   * assignment put carries the unassignment and the peer that holds the connection (now or later) makes the job (`retirePending`).
   * The Admin API refuses a disable with 503 while the audit is down, so this is never reached then; a call anyway changes nothing
   * (`deferred` names the devices) and the disable is made again by the Admin API when it can.
   */
  accountDisabled(userId, { revocation_id: revocationId } = {}) {
    const unassigned = [];
    const deferred = [];
    if (this.users[userId] === undefined || typeof revocationId !== 'string') return { unassigned, deferred };
    this.users[userId].disabled = true;
    for (const [deviceId, dev] of Object.entries(this.devices)) {
      if (dev.assigned !== userId) continue;
      if (this.auditDown) { deferred.push(deviceId); continue; }
      dev.assigned = null;
      dev.identity_sync = 'pending';
      this.emitAssignment(deviceId, null);
      const stamp = this.applied.get(deviceId);
      const ids = { device_id: deviceId, fleet_id: dev.fleet, target_user_id: userId, revocation_id: revocationId };
      if (this.holds(dev)) {
        const job = this.makeJob('device.unassign', SYSTEM, dev, deviceId, { user_id: userId }, JOB_TTL_S);
        job.assignment_stamp = stamp;
        ids.job_id = job.id;
      }
      // the debt stays until a job for this put has left `accepted`: one that expires undelivered does not pay it
      dev.retire = { stamp, was: userId };
      this.bump(deviceId);
      this.writeAudit(SYSTEM, 'device_unassigned', ids);
      unassigned.push(deviceId);
    }
    return { unassigned, deferred };
  }
  /**
   * The identity-retirement jobs this peer owes: for each device it holds the connection to, whose unassignment put is still the current
   * assignment and for which no job was made for that put (at this peer, by an owner's apply or earlier), one `device.unassign` job by
   * `system`, audited as a job requested. A put that is no longer current (the device was assigned again) is dropped. With the audit
   * down nothing is made and the debt stays: the peer runs this again when the audit is back and whenever a device connects.
   */
  retirePending(deviceId) {
    const retired = [];
    for (const id of deviceId === undefined ? Object.keys(this.devices) : [deviceId]) {
      const dev = this.devices[id];
      if (!dev?.retire) continue;
      if (dev.retire.stamp !== this.applied.get(id)) { dev.retire = null; continue; }
      if (!this.holds(dev)) continue;
      const prior = this.identityJob(id, 'device.unassign', dev.retire.stamp);
      if (prior) { if (prior.state !== 'accepted') dev.retire = null; continue; }
      if (this.auditDown) continue;
      const job = this.makeJob('device.unassign', SYSTEM, dev, id, { user_id: dev.retire.was }, JOB_TTL_S);
      job.assignment_stamp = dev.retire.stamp;
      this.writeAudit(SYSTEM, 'job_requested', { device_id: id, fleet_id: dev.fleet, job_id: job.id, target_user_id: dev.retire.was });
      retired.push(id);
    }
    return { retired };
  }
  /**
   * The identity jobs of assignments this peer owes: for each device it holds the connection to, whose assignment put is still the
   * current assignment and for which no `device.assign` job names that put at this peer (an owner's apply here, or an earlier one), one
   * `device.assign` job by `system` that gives the device the assignee's identity, audited as a job requested. A put that is no longer
   * current is dropped. With the audit down nothing is made and the debt stays, as for a retirement.
   */
  assignPending(deviceId) {
    const assigned = [];
    for (const id of deviceId === undefined ? Object.keys(this.devices) : [deviceId]) {
      const dev = this.devices[id];
      if (!dev?.grant) continue;
      if (dev.grant.stamp !== this.applied.get(id)) { dev.grant = null; continue; }
      if (!this.holds(dev)) continue;
      const prior = this.identityJob(id, 'device.assign', dev.grant.stamp);
      if (prior) { if (prior.state !== 'accepted') dev.grant = null; continue; }
      if (this.auditDown) continue;
      const job = this.makeJob('device.assign', SYSTEM, dev, id, { user_id: dev.grant.user }, JOB_TTL_S);
      job.assignment_stamp = dev.grant.stamp;
      this.writeAudit(SYSTEM, 'job_requested', { device_id: id, fleet_id: dev.fleet, job_id: job.id, target_user_id: dev.grant.user });
      assigned.push(id);
    }
    return { assigned };
  }
  /**
   * This peer's identity job for one assignment put, unless it expired: a job that expired was never delivered (only an `accepted`
   * job expires), so it paid nothing and the debt is still owed. Any other job for the put, waiting or settled, is the one job.
   */
  identityJob(deviceId, operation, stamp) {
    return this.jobs.find((j) => j.device_id === deviceId && j.operation === operation && j.assignment_stamp === stamp && j.state !== 'expired');
  }
  /** The device is now connected to this peer. It may owe the identity job of an assignment or an unassignment made while no peer held the connection. */
  deviceConnected(deviceId) {
    const dev = this.devices[deviceId];
    if (!dev) return { retired: [], assigned: [] };
    dev.connection_peer = this.instance;
    dev.online = true;
    return { ...this.retirePending(deviceId), ...this.assignPending(deviceId) };
  }
  /** An assignment received through federation changes the state of its device like a local change: the later stamp wins and a preview made before it is stale. */
  receive(ev) {
    if (this.seenStamps.has(ev.stamp) || stampOf(ev.stamp).origin === this.instance) return { received: false };
    this.seenStamps.add(ev.stamp);
    this.lamport = Math.max(this.lamport, stampOf(ev.stamp).lamport);
    const dev = this.devices[ev.entity];
    if (!dev) return { received: true, applied: false, reason: 'unknown_device' };
    const held = this.applied.get(ev.entity);
    const wins = held === undefined || compareStamps(ev.stamp, held) > 0;
    if (wins) {
      const was = dev.assigned;
      dev.assigned = ev.data.user_id;
      this.applied.set(ev.entity, ev.stamp);
      this.bump(ev.entity);
      // an unassignment owes the device a retirement of its identity; the peer that holds the connection makes the job, now or when it gets it
      if (ev.data.user_id === null && was) { dev.identity_sync = 'pending'; dev.retire = { stamp: ev.stamp, was }; this.retirePending(ev.entity); }
      // an assignment owes the device the assignee's identity, made by the peer that holds the connection in the same way
      if (ev.data.user_id !== null) { dev.identity_sync = 'pending'; dev.grant = { stamp: ev.stamp, user: ev.data.user_id }; this.assignPending(ev.entity); }
    }
    return { received: true, applied: wins };
  }

  // ---- jobs, in the states of the job lifecycle contract
  makeJob(operation, actor, dev, deviceId, args, ttl) {
    const job = {
      id: this.next('job'), operation, device_id: deviceId, fleet_id: dev.fleet, caller: actor, state: 'accepted', created_at: this.now, updated_at: this.now,
      expires_at: this.now + ttl, peer_id: this.instance, outcome: null, cancel_requested_at: null, args, deliveries: 0, dispatched_at: null, last_event_at: null, result: null, history: ['accepted'], progress: null, update: null,
    };
    this.jobs.push(job);
    return job;
  }
  move(job, to, reason) {
    job.state = to;
    job.updated_at = this.now;
    job.history.push(to);
    if (TERMINAL.includes(to)) job.outcome = { reason, device_status: null, at: this.now };
  }
  /** The job as its creator reads it. The result is the creator's while they still hold the right to the device; after that it is withheld. */
  jobView(job) {
    const dev = this.devices[job.device_id];
    const still = dev ? this.standing(job.caller, job.device_id).held : new Set();
    const mayRead = OPERATIONS[job.operation]?.allow.some((p) => still.has(p)) === true;
    const v = {
      id: job.id, operation: job.operation, device_id: job.device_id, fleet_id: job.fleet_id, state: job.state, created_at: job.created_at, updated_at: job.updated_at, expires_at: job.expires_at,
      peer_id: job.peer_id, caller_id: job.caller, outcome: job.outcome ? { ...job.outcome } : null, cancel_requested_at: job.cancel_requested_at, args: clone(job.args),
    };
    if (job.progress) v.progress = clone(job.progress);
    if (job.update) v.update = clone(job.update);
    if (job.enrolment_id) v.enrolment_id = job.enrolment_id;
    if (job.result !== null) { v.result = mayRead ? clone(job.result) : null; if (!mayRead) v.result_withheld = true; }
    return v;
  }
  /** An owned job that has stayed queued for the job lifetime becomes expired, and one that was dispatched and never settled becomes unknown at the abandon deadline. */
  sweepJobs() {
    let expired = 0;
    let abandoned = 0;
    for (const job of this.jobs) {
      if (job.state === 'accepted' && this.now >= job.expires_at) {
        this.move(job, 'expired', 'expiry');
        if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'expired';
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');
        this.writeAudit(this.instance, 'job_expired', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
        expired++;
      } else if ((job.state === 'dispatched' || job.state === 'running') && this.now >= (job.last_event_at ?? job.dispatched_at) + (job.enrolment_id ? ENROLMENT_TTL_S : ABANDON_S)) {
        this.move(job, 'unknown', 'abandon_deadline');
        if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'failed';
        // the Backend does not know what the device did, so the device stays busy until it says hello or its agent reports
        if (job.operation === 'firmware.update') { job.update.phase = 'unknown'; this.devices[job.device_id].update.phase = 'unknown'; this.bump(job.device_id); }
        abandoned++;
      }
    }
    return { expired, abandoned };
  }
  closeUpdate(job, phase) {
    if (job.update) job.update.phase = phase;
    const dev = this.devices[job.device_id];
    if (dev?.update?.job_id === job.id) { dev.update = null; this.bump(job.device_id); }
  }
  /** The peer that accepted a job owns it and is the only one that delivers it, and only while it holds a connection to the device and a route to it. The authority of the caller is checked again first. */
  deliver(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { delivered: false, reason: 'not_owner' };
    this.sweepJobs();
    if (job.state === 'expired') return { delivered: false, reason: 'expired' };
    if (job.operation === 'device.enrol') return { delivered: false, reason: 'not_deliverable' };
    if (job.state !== 'accepted') return { delivered: false, reason: TERMINAL.includes(job.state) ? 'terminal' : 'already_sent' };
    const dev = this.devices[job.device_id];
    const identityJob = job.operation === 'device.assign' || job.operation === 'device.unassign';
    if (!identityJob) {
      const held = this.standing(job.caller, job.device_id).held;
      if (!this.session(job.caller) || !dev || dev.fleet !== job.fleet_id || !this.allowed(job.operation, held)) {
        this.move(job, 'refused', 'authority');
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');
        this.writeAudit(this.instance, 'job_refused', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
        return { delivered: false, reason: 'authority' };
      }
    }
    if (dev.connection_peer !== this.instance || dev.online !== true) return { delivered: false, reason: 'no_connection' };
    if (identityJob && job.assignment_stamp !== this.applied.get(job.device_id)) {
      // the put this job carries is no longer the device's assignment: delivering it would give the device an identity it must not hold
      this.move(job, 'refused', 'nothing_ran');
      this.writeAudit(this.instance, 'job_refused', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
      return { delivered: false, reason: 'superseded' };
    }
    if (job.operation === 'firmware.update' && job.args.method === 'serial_dfu' && dev.hold?.serial_dfu !== true) return { delivered: false, reason: 'no_route' };
    job.deliveries++;
    job.dispatched_at = this.now;
    this.move(job, 'dispatched');
    return { delivered: true };
  }
  /**
   * What the device (or the agent that holds it) reports about a job: `open`, `result`, `failed`, `refused`, `unknown`, `cancelled`,
   * an update `phase`, the `hello` that attests the version it now runs, and `needs_recovery`. A result for a job that is already terminal is ignored and counted.
   */
  deviceEvent(jobId, ev) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { applied: false, reason: 'not_owner' };
    const ignore = (reason) => { this.ignored++; return { applied: false, reason }; };
    const dev = this.devices[job.device_id];
    if (job.state === 'unknown' && job.operation === 'firmware.update' && dev.update?.job_id === job.id && ev.kind === 'needs_recovery') {
      // an agent's report that the transfer was cut after the erase: the job stays unknown, the device is marked and is no longer waited for
      job.update.recovery = { required: true, method: 'uf2_copy' };
      dev.update = null;
      dev.needs_recovery = true;
      this.bump(job.device_id);
      this.writeAudit(this.instance, 'recovery_flagged', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
      return { applied: true, state: job.state };
    }
    if (TERMINAL.includes(job.state)) return ignore('terminal');
    if (job.state === 'accepted') return ignore('not_dispatched');
    const settle = (to, reason) => { this.move(job, to, reason); if (job.outcome) job.outcome.device_status = ev.kind; };
    switch (ev.kind) {
      case 'open':
        job.last_event_at = this.now;
        if (job.state === 'dispatched') this.move(job, 'running');
        return { applied: true, state: job.state };
      case 'result': {
        if (!READ_OPS[job.operation] && job.operation !== 'device.assign' && job.operation !== 'device.unassign') return ignore('wrong_result');
        if (READ_OPS[job.operation]) { if (ev.data?.kind !== job.operation.split('.')[0]) return ignore('wrong_result'); job.result = clone(ev.data); }
        if (job.operation === 'device.assign' || job.operation === 'device.unassign') { dev.identity_sync = 'done'; this.bump(job.device_id); }
        settle('succeeded', 'device_final');
        return { applied: true, state: job.state };
      }
      case 'failed':
        settle('failed', 'device_final');
        if (job.operation === 'firmware.update') { this.closeUpdate(job, 'failed'); this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id }); }
        if (job.operation === 'device.assign' || job.operation === 'device.unassign') { dev.identity_sync = 'failed'; this.bump(job.device_id); }
        return { applied: true, state: job.state };
      case 'refused':
        settle('refused', 'nothing_ran');
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');
        return { applied: true, state: job.state };
      case 'unknown':
        settle('unknown', 'device_reported_unknown');
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');
        return { applied: true, state: job.state };
      case 'cancelled':
        if (job.cancel_requested_at === null) return ignore('not_requested');
        settle('cancelled', 'device_confirmed');
        if (job.operation === 'firmware.update') { this.closeUpdate(job, 'cancelled'); this.writeAudit(this.instance, 'job_cancelled', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id }); }
        return { applied: true, state: job.state };
      case 'phase': {
        if (job.operation !== 'firmware.update') return ignore('wrong_result');
        const at = UPDATE_PHASES.indexOf(job.update.phase);
        const to = UPDATE_PHASES.indexOf(ev.phase);
        const progress = ev.phase === 'transferring' && at === to && Number.isInteger(ev.percent) && ev.percent > (job.update.percent ?? -1) && ev.percent <= 100;
        if (to < 0 || (to <= at && !progress)) return ignore('out_of_order');
        if (job.args.method === 'ota' && (ev.phase === 'fetching' || ev.phase === 'ready')) return ignore('out_of_order');
        if (job.state === 'dispatched') this.move(job, 'running');
        job.last_event_at = this.now;
        job.update.phase = ev.phase;
        job.update.percent = Number.isInteger(ev.percent) ? ev.percent : null;
        job.progress = { phase: ev.phase, percent: job.update.percent };
        job.updated_at = this.now;
        return { applied: true, state: job.state };
      }
      case 'hello': {
        if (job.operation !== 'firmware.update') return ignore('wrong_result');
        if (!['rebooting', 'installed_pending_hello'].includes(job.update.phase)) return ignore('out_of_order');
        if (ev.firmware_version === job.update.to_version) {
          dev.firmware = job.update.to_version;
          settle('succeeded', 'device_final');
          job.update.phase = 'confirmed';
          dev.update = null;
          this.bump(job.device_id);
          this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });
        } else {
          settle('failed', 'device_final');
          job.update.phase = ev.firmware_version === job.update.from_version ? 'reverted' : 'failed';
          dev.update = null;
          if (ev.firmware_version !== job.update.from_version) dev.firmware = ev.firmware_version;
          this.bump(job.device_id);
          this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });
        }
        return { applied: true, state: job.state };
      }
      case 'needs_recovery': {
        if (job.operation !== 'firmware.update' || job.args.method !== 'serial_dfu') return ignore('wrong_result');
        settle('failed', 'agent_reported');
        job.update.phase = 'needs_recovery';
        job.update.recovery = { required: true, method: 'uf2_copy' };
        dev.update = null;
        dev.needs_recovery = true;
        this.bump(job.device_id);
        this.writeAudit(this.instance, 'recovery_flagged', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
        this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });
        return { applied: true, state: job.state };
      }
      default: return ignore('unknown_event');
    }
  }
  /** A device says hello outside any job, with the version it runs. A device that needed a recovery and says hello is recovered. */
  deviceHello(deviceId, { firmware_version: version }) {
    const dev = this.devices[deviceId];
    if (!dev) return { recorded: false };
    if (dev.needs_recovery) { dev.needs_recovery = false; this.writeAudit(this.instance, 'recovery_cleared', { device_id: deviceId, fleet_id: dev.fleet }); }
    if (dev.update && this.jobs.find((j) => j.id === dev.update.job_id)?.state === 'unknown') dev.update = null;
    dev.firmware = version;
    dev.online = true;
    this.bump(deviceId);
    return { recorded: true };
  }

  // ---- reads
  deviceView(dev, deviceId) {
    return {
      device_id: deviceId, fleet_id: dev.fleet, role: dev.role, hardware: dev.hardware, assigned_user_id: dev.assigned ?? null, firmware_version: dev.firmware, online: dev.online === true,
      needs_recovery: dev.needs_recovery === true, identity_sync: dev.identity_sync ?? 'none', update: dev.update ? { job_id: dev.update.job_id, release_id: dev.update.release_id, phase: dev.update.phase } : null, device_rev: this.revOf(deviceId),
    };
  }
  getDevice(actor, deviceId) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('device.read', o.s.held)) return this.fail('forbidden');
    return this.ok(200, this.deviceView(o.dev, deviceId));
  }
  listReleases(actor, { device_id: deviceId } = {}) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('releases.list', o.s.held)) return this.fail('forbidden');
    const out = Object.entries(this.releases)
      .filter(([, r]) => r.state === 'published' && r.hardware.includes(o.dev.hardware) && r.roles.includes(o.dev.role))
      .map(([id, r]) => ({ release_id: id, version: r.version, methods: [...r.methods] }));
    return this.ok(200, { device_id: deviceId, current_version: o.dev.firmware, releases: out });
  }
  capabilities(actor, { device_id: deviceId } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const entry = (id, dev, held) => ({
      device_id: id, fleet_id: dev.fleet, role: dev.role, principals: PRINCIPALS.filter((p) => held.has(p)), needs_recovery: dev.needs_recovery === true,
      operations: Object.keys(OPERATIONS).filter((op) => OPERATIONS[op].kind !== 'enrol' && this.allowed(op, held)).map((op) => ({ operation: op, allowed: true, ...this.availability(op, dev) })),
    });
    const devices = [];
    if (deviceId !== undefined) {
      const o = this.open(actor, deviceId);
      if (o.err) return o.err;
      devices.push(entry(deviceId, o.dev, o.s.held));
    } else {
      for (const id of Object.keys(this.devices)) {
        const s = this.standing(actor, id);
        if (s.held.has('assigned_user') || s.held.has('fleet_owner')) devices.push(entry(id, s.dev, s.held));
      }
    }
    const features = FEATURES.map((name) => (name === 'downgrade' && !this.features.downgrade ? { name, state: 'not_enabled', reason: REASONS.downgrade } : { name, state: 'available' }));
    return this.ok(200, { contract: `mecon-device-management/${CONTRACT_VERSION}`, caller: { user_id: actor, is_admin: this.isAdmin(actor), owned_fleets: this.ownedFleets(actor) }, features, devices });
  }

  // ---- enrolment: a Fleet Owner opens it, the person who holds the device and the Reader's direct connection binds it, the device proves it
  enrolmentView(en) {
    return { enrolment_id: en.id, fleet_id: en.fleet, role: en.role, enrolee_id: en.enrolee, state: en.state, expires_at: en.expires_at, device_id: en.device_id ?? null, job_id: en.job_id };
  }
  createEnrolment(actor, fleetId, body) {
    const o = this.openFleet(actor, fleetId);
    if (o.err) return o.err;
    if (!this.owns(actor, fleetId)) return this.fail('forbidden');
    const role = body?.role;
    if (!['companion', 'repeater'].includes(role) || (body.assign_to !== undefined && typeof body.assign_to !== 'string')) return this.fail('invalid_value');
    if (role === 'repeater' && body.assign_to !== undefined) return this.fail('invalid_value');
    if (body.ttl_s !== undefined && (!Number.isInteger(body.ttl_s) || body.ttl_s < 1 || body.ttl_s > ENROLMENT_TTL_S)) return this.fail('invalid_value');
    const enrolee = body.assign_to ?? actor;
    if (role === 'companion') {
      if (!this.enabled(enrolee) || !(this.owns(enrolee, fleetId) || this.isMember(enrolee, fleetId))) return this.fail('user_not_in_fleet');
      if (this.assignedCount(enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    }
    if (this.auditDown) return this.fail('unavailable');
    const id = this.next('enr');
    const ttl = body.ttl_s ?? ENROLMENT_TTL_S;
    const job = this.makeJob('device.enrol', actor, { fleet: fleetId }, null, { role, enrolee_id: enrolee }, ttl);
    job.enrolment_id = id;
    const en = { id, fleet: fleetId, role, enrolee, created_by: actor, job_id: job.id, state: 'open', expires_at: job.expires_at, device_id: null, fingerprint: null };
    this.enrolments.set(id, en);
    const audit_id = this.writeAudit(actor, 'enrolment_created', { fleet_id: fleetId, enrolment_id: id, job_id: job.id, target_user_id: enrolee });
    return this.ok(201, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
  }
  /** An enrolment is the authority of the owner who opened it: when that owner no longer owns the fleet the enrolment is void, its job is refused and nothing is bound or confirmed. */
  creatorLost(en) {
    if (this.owns(en.created_by, en.fleet) && this.enabled(en.created_by)) return null;
    if (this.auditDown) return this.fail('unavailable');
    const job = this.jobs.find((j) => j.id === en.job_id);
    this.move(job, 'refused', 'authority');
    en.state = 'failed';
    this.writeAudit(this.instance, 'job_refused', { job_id: job.id, fleet_id: en.fleet, enrolment_id: en.id });
    return this.fail('forbidden');
  }
  /** The Reader names the enrolment and shows what the device told it over its own direct connection. The connection proves nothing about who may enrol: the enrolment does. */
  bindEnrolment(actor, enrolmentId, body) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const en = this.enrolments.get(enrolmentId);
    if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');
    this.sweepJobs();
    if (en.state !== 'open') return this.fail('enrolment_state');
    const lost = this.creatorLost(en);
    if (lost) return lost;
    const d = body?.device;
    if (typeof body?.fleet_id !== 'string' || !['ble', 'usb'].includes(body?.connection?.transport) || !d || !FP.test(d.identity_fingerprint ?? '') || typeof d.hardware !== 'string' || !ID.test(d.hardware) || !['companion', 'repeater'].includes(d.role)
      || !['none', 'provisioned', 'corrupt'].includes(d.deployment_state) || !VERSION.test(d.firmware_version ?? '') || !Array.isArray(d.capabilities) || d.capabilities.some((c) => typeof c !== 'string')) return this.fail('invalid_value');
    if (body.fleet_id !== en.fleet) return this.fail('wrong_fleet');
    if (d.deployment_state === 'provisioned' || Object.values(this.devices).some((x) => x.fingerprint === d.identity_fingerprint)) return this.fail('already_enrolled');
    if (d.deployment_state === 'corrupt') return this.fail('invalid_value');
    if (d.role !== en.role) return this.fail('role_mismatch');
    if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    if (this.auditDown) return this.fail('unavailable');
    const job = this.jobs.find((j) => j.id === en.job_id);
    en.state = 'bound';
    en.device_id = `dev-${++this.counters.dev + 100}`;
    en.fingerprint = d.identity_fingerprint;
    en.hello = clone(d);
    en.transport = body.connection.transport;
    job.dispatched_at = this.now;
    job.device_id = en.device_id;
    this.move(job, 'dispatched');
    const audit_id = this.writeAudit(actor, 'enrolment_bound', { fleet_id: en.fleet, enrolment_id: en.id, job_id: job.id });
    return this.ok(200, { ...this.enrolmentView(en), job: this.jobView(job), provisioning: { ref: `prov-${en.id}`, expires_at: this.now + ENROLMENT_TTL_S }, audit_id });
  }
  /** The Reader reports what the device's own `deployment.get` now says. The device is enrolled only when that answer proves the provisioning. */
  confirmEnrolment(actor, enrolmentId, body) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const en = this.enrolments.get(enrolmentId);
    if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');
    this.sweepJobs();
    if (en.state !== 'bound') return this.fail('enrolment_state');
    const lost = this.creatorLost(en);
    if (lost) return lost;
    if (!body || !['provisioned', 'none', 'corrupt'].includes(body.deployment_state) || typeof body.identity_fingerprint !== 'string') return this.fail('invalid_value');
    const job = this.jobs.find((j) => j.id === en.job_id);
    if (body.deployment_state === 'provisioned') {
      if (body.identity_fingerprint !== en.fingerprint || body.proof !== proofFor(en.id, en.fingerprint, this.id)) return this.fail('proof_invalid');
      // the limit is checked once more: another device may have been assigned to the account since the bind
      if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    }
    if (this.auditDown) return this.fail('unavailable');
    if (body.deployment_state !== 'provisioned') {
      en.state = 'failed';
      this.move(job, 'failed', 'device_final');
      job.outcome.device_status = body.deployment_state;
      const audit_id = this.writeAudit(actor, 'enrolment_failed', { fleet_id: en.fleet, enrolment_id: en.id, job_id: job.id });
      return this.ok(200, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
    }
    const h = en.hello;
    this.devices[en.device_id] = { fleet: en.fleet, role: en.role, hardware: h.hardware, assigned: en.role === 'companion' ? en.enrolee : null, fingerprint: en.fingerprint, firmware: h.firmware_version, capabilities: h.capabilities, online: true, connection_peer: this.instance, hold: null, needs_recovery: false, identity_sync: 'none', update: null };
    en.state = 'completed';
    this.move(job, 'succeeded', 'device_final');
    job.outcome.device_status = 'provisioned';
    this.emitAssignment(en.device_id, this.devices[en.device_id].assigned);
    this.bump(en.device_id);
    const audit_id = this.writeAudit(actor, 'enrolment_completed', { fleet_id: en.fleet, device_id: en.device_id, enrolment_id: en.id, job_id: job.id, target_user_id: this.devices[en.device_id].assigned ?? undefined });
    return this.ok(200, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
  }

  // ---- change operations: a preview that writes nothing, an apply that makes the job
  /** The update the preview shows: the release and the method, or the reason there is none. */
  resolveUpdate(dev, body) {
    const caps = dev.capabilities;
    const wanted = body.method;
    if (wanted !== undefined && !UPDATE_METHODS.includes(wanted)) return { err: this.fail('invalid_value') };
    if (typeof body.release_id !== 'string') return { err: this.fail('invalid_value') };
    const rel = this.releases[body.release_id];
    if (!rel || rel.state !== 'published') return { err: this.fail('release_not_published') };
    if (!rel.hardware.includes(dev.hardware) || !rel.roles.includes(dev.role)) return { err: this.fail('release_incompatible') };
    const supports = (m) => caps.includes(m === 'ota' ? 'update.ota' : 'update.serial_dfu');
    const candidates = (wanted ? [wanted] : UPDATE_METHODS).filter((m) => supports(m));
    if (wanted && !supports(wanted)) return { err: this.fail('unsupported', REASONS.no_capability) };
    const withRelease = candidates.filter((m) => rel.methods.includes(m));
    if (withRelease.length === 0) return { err: this.fail('release_incompatible') };
    const routable = withRelease.filter((m) => m === 'ota' || dev.hold?.serial_dfu === true);
    if (routable.length === 0) return { err: this.fail('not_reachable') };
    const method = routable[0];
    const cmp = cmpVersion(rel.version, dev.firmware);
    return { rel, method, route: method === 'ota' ? 'broker' : 'hold', cmp };
  }
  previewOperation(actor, deviceId, body) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    const op = body?.operation;
    if (!['device.assign', 'device.unassign', 'firmware.update'].includes(op)) return this.fail('invalid_value');
    if (!this.allowed(op, o.s.held)) return this.fail('forbidden');
    const dev = o.dev;
    const av = this.availability(op, dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    let args;
    let change;
    if (op === 'firmware.update') {
      if (dev.needs_recovery === true) return this.fail('needs_recovery');
      if (dev.update) return this.fail('device_busy');
      const r = this.resolveUpdate(dev, body);
      if (r.err) return r.err;
      if (r.cmp < 0) return this.fail('not_enabled', REASONS.downgrade);
      if (r.cmp === 0) return this.fail('invalid_value');
      args = { release_id: body.release_id, method: r.method };
      change = { current_version: dev.firmware, target_version: r.rel.version, release_id: body.release_id, method: r.method, route: r.route, direction: 'upgrade' };
    } else if (op === 'device.assign') {
      const u = body.user_id;
      if (typeof u !== 'string' || !ID.test(u)) return this.fail('invalid_value');
      if (!this.enabled(u) || !(this.owns(u, dev.fleet) || this.isMember(u, dev.fleet))) return this.fail('user_not_in_fleet');
      if (dev.assigned) return this.fail('device_assigned');
      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
      if (dev.update) return this.fail('device_busy');
      args = { user_id: u };
      change = { assigned_user_before: null, assigned_user_after: u, authorization_revoked_for: [], identity_job: true };
    } else {
      if (!dev.assigned) return this.fail('not_assigned');
      if (dev.update) return this.fail('device_busy');
      args = {};
      change = { assigned_user_before: dev.assigned, assigned_user_after: null, authorization_revoked_for: [dev.assigned], identity_job: true };
    }
    const id = this.next('prv');
    const p = { id, actor, device: deviceId, operation: op, args, rev: this.revOf(deviceId), expires_at: this.now + PREVIEW_TTL_S, change, consumed: false };
    p.confirm_token = `ct_${sha(`${id}|${actor}|${op}|${canon(args)}`).slice(0, 32)}`;
    this.previews.set(id, p);
    return this.ok(200, { preview_id: id, device_id: deviceId, operation: op, device_rev: p.rev, expires_at: p.expires_at, requires_confirmation: true, confirm_token: p.confirm_token, change });
  }
  applyPreview(actor, previewId, { idempotency_key: idem, confirm_token: token } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const p = this.previews.get(previewId);
    if (!p || p.actor !== actor) return this.fail('preview_not_found');
    const o = this.open(actor, p.device);
    if (o.err) return o.err;
    if (!this.allowed(p.operation, o.s.held)) return this.fail('forbidden');
    const av = this.availability(p.operation, o.dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    if (p.consumed) return this.fail('preview_consumed');
    if (this.now >= p.expires_at) return this.fail('preview_expired');
    if (this.revOf(p.device) !== p.rev) return this.fail('stale_preview');
    const now = p.operation === 'firmware.update' ? this.resolveUpdate(o.dev, { release_id: p.args.release_id, method: p.args.method }) : null;
    if (now?.err) return now.err;
    if (p.operation === 'device.assign') {
      // the account and its count are not the device's, so the revision does not show a change of them
      const u = p.args.user_id;
      if (!this.enabled(u) || !(this.owns(u, o.dev.fleet) || this.isMember(u, o.dev.fleet))) return this.fail('user_not_in_fleet');
      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    }
    if (token === undefined) return this.fail('confirmation_required');
    if (token !== p.confirm_token) return this.fail('confirmation_invalid');
    if (this.auditDown) return this.fail('unavailable');
    const dev = o.dev;
    let job;
    let action;
    if (p.operation === 'firmware.update') {
      const r = now;
      job = this.makeJob('firmware.update', actor, dev, p.device, { release_id: p.args.release_id, method: p.args.method }, JOB_TTL_S);
      job.update = { release_id: p.args.release_id, from_version: dev.firmware, to_version: r.rel.version, method: p.args.method, phase: 'queued', percent: null, recovery: null };
      dev.update = { job_id: job.id, release_id: p.args.release_id, phase: 'queued' };
      action = 'update_started';
    } else if (p.operation === 'device.assign') {
      dev.assigned = p.args.user_id;
      dev.identity_sync = 'pending';
      this.emitAssignment(p.device, dev.assigned);
      job = this.makeJob('device.assign', actor, dev, p.device, { user_id: p.args.user_id }, JOB_TTL_S);
      job.assignment_stamp = this.applied.get(p.device);
      dev.grant = { stamp: job.assignment_stamp, user: p.args.user_id };
      action = 'device_assigned';
    } else {
      const was = dev.assigned;
      dev.assigned = null;
      dev.identity_sync = 'pending';
      this.emitAssignment(p.device, null);
      job = this.makeJob('device.unassign', actor, dev, p.device, { user_id: was }, JOB_TTL_S);
      job.assignment_stamp = this.applied.get(p.device);
      dev.retire = { stamp: job.assignment_stamp, was };
      action = 'device_unassigned';
    }
    this.bump(p.device);
    p.consumed = true;
    const ids = { device_id: p.device, fleet_id: dev.fleet, job_id: job.id, preview_id: p.id };
    if (p.args.release_id) ids.release_id = p.args.release_id;
    if (p.operation !== 'firmware.update') ids.target_user_id = p.operation === 'device.assign' ? p.args.user_id : job.args.user_id;
    const audit_id = this.writeAudit(actor, action, ids);
    const body = { preview_id: p.id, device_rev: this.revOf(p.device), audit_id, job: this.jobView(job) };
    this.idem.set(`${actor}|${idem}`, { preview: previewId, body });
    return this.ok(202, body);
  }
  /** A health, diagnostics or log read is a job, made at once: it changes nothing on the device. */
  startRead(actor, deviceId, body, { idempotency_key: idem } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    const op = body?.operation;
    if (!READ_OPS[op]) return this.fail('invalid_value');
    if (!this.allowed(op, o.s.held)) return this.fail('forbidden');
    const av = this.availability(op, o.dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    if (body.lines !== undefined && (op !== 'logs.read' || !Number.isInteger(body.lines) || body.lines < 1 || body.lines > LOG_LINES_MAX)) return this.fail('invalid_value');
    const args = op === 'logs.read' ? { lines: body.lines ?? LOG_LINES_DEFAULT } : {};
    const fingerprint = canon({ deviceId, op, args });
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.fingerprint === fingerprint ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    this.sweepJobs();
    if (this.jobs.filter((j) => j.device_id === deviceId && READ_OPS[j.operation] && ['accepted', 'dispatched', 'running'].includes(j.state)).length >= MAX_OPEN_READS) return this.fail('device_busy');
    if (this.auditDown) return this.fail('unavailable');
    const job = this.makeJob(op, actor, o.dev, deviceId, args, READ_TTL_S);
    const audit_id = this.writeAudit(actor, 'job_requested', { device_id: deviceId, fleet_id: o.dev.fleet, job_id: job.id });
    const out = { audit_id, job: this.jobView(job) };
    this.idem.set(`${actor}|${idem}`, { fingerprint, body: out });
    return this.ok(202, out);
  }

  // ---- jobs: a caller reads and cancels only the jobs it made
  /** A job is its creator's; the one exception is the enrolment job, which the account the enrolment names reads too, because it is the one that binds it. Only the creator cancels it. */
  mayReadJob(actor, job) { return job.caller === actor || (job.enrolment_id !== undefined && this.enrolments.get(job.enrolment_id).enrolee === actor); }
  getJob(actor, jobId) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || !this.mayReadJob(actor, job)) return this.fail('not_found');
    return this.ok(200, this.jobView(job));
  }
  listJobs(actor, { device_id: deviceId } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    return this.ok(200, { jobs: this.jobs.filter((j) => this.mayReadJob(actor, j) && (deviceId === undefined || j.device_id === deviceId)).map((j) => this.jobView(j)) });
  }
  cancelJob(actor, jobId) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || job.caller !== actor) return this.fail('not_found');
    if (job.cancel_requested_at !== null) return this.fail('not_cancellable');
    if (this.auditDown) return this.fail('unavailable');
    if (job.state === 'accepted') {
      this.move(job, 'cancelled', 'caller_before_dispatch');
      if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'cancelled';
      if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');
      this.writeAudit(actor, 'job_cancelled', { job_id: job.id, device_id: job.device_id ?? undefined, fleet_id: job.fleet_id });
      return this.ok(200, this.jobView(job));
    }
    if (job.operation !== 'firmware.update' || !CANCELLABLE_PHASES.includes(job.update.phase)) return this.fail('not_cancellable');
    job.cancel_requested_at = this.now;
    this.writeAudit(actor, 'job_cancelled', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
    return this.ok(202, this.jobView(job));
  }

  // ---- audit: ids only
  readAudit(actor, { device_id: deviceId, fleet_id: fleetId, after } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if ((deviceId === undefined) === (fleetId === undefined)) return this.fail('bad_request');
    let fleet;
    if (deviceId !== undefined) {
      const o = this.open(actor, deviceId);
      if (o.err) return o.err;
      if (!this.allowed('audit.read', o.s.held)) return this.fail('forbidden');
      fleet = o.dev.fleet;
    } else {
      const o = this.openFleet(actor, fleetId);
      if (o.err) return o.err;
      if (!this.owns(actor, fleetId)) return this.fail('forbidden');
      fleet = fleetId;
    }
    const from = after === undefined ? 0 : Number(after.replace('aud-', ''));
    const entries = this.audit.filter((e) => e.fleet_id === fleet && (deviceId === undefined || e.device_id === deviceId) && Number(e.id.replace('aud-', '')) > from);
    return this.ok(200, { entries: entries.map((e) => ({ ...e })) });
  }

  /** What must hold after every step of every case, whatever the step was. `planted` are literals a device reported; none may be in the audit, an event, a preview or an error. */
  invariants(planted) {
    const bad = [];
    const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()]]);
    for (const s of planted) if (visible.includes(s)) bad.push('a device-reported literal is in the audit, an event or a preview');
    for (const e of this.audit) if (!AUDIT_ACTIONS.includes(e.action)) bad.push(`audit action ${e.action} is not in the contract`);
    for (const u of Object.keys(this.users)) if (this.assignedCount(u) > MAX_DEVICES_PER_USER) bad.push(`${u} has more than ${MAX_DEVICES_PER_USER} devices`);
    for (const e of this.audit) if ((e.revocation_id !== undefined) !== (e.actor_id === SYSTEM && e.action === 'device_unassigned') || (e.actor_id === SYSTEM && !['device_unassigned', 'job_requested'].includes(e.action))) bad.push(`audit entry ${e.id} is the system's without being its unassignment or the request of its job, or names a revocation without being its unassignment`);
    for (const j of this.jobs) {
      if (j.caller === SYSTEM && (!['device.assign', 'device.unassign'].includes(j.operation) || j.assignment_stamp === undefined || j.enrolment_id !== undefined)) bad.push(`job ${j.id} is the system's and is not the identity job of an assignment put`);
      for (let i = 1; i < j.history.length; i++) if (!(TRANSITIONS[j.history[i - 1]] ?? []).includes(j.history[i])) bad.push(`job ${j.id} moved from ${j.history[i - 1]} to ${j.history[i]}`);
      if (j.expires_at - j.created_at > JOB_TTL_S) bad.push(`job ${j.id} outlives the job lifetime`);
      if (TERMINAL.includes(j.state) && !(OUTCOME_REASONS[j.state] ?? []).includes(j.outcome?.reason)) bad.push(`job ${j.id} ended ${j.state} for the reason ${j.outcome?.reason}`);
      if (j.peer_id !== this.instance) bad.push(`job ${j.id} is on a peer that did not accept it`);
      if (j.deliveries > 1) bad.push(`job ${j.id} was delivered ${j.deliveries} times`);
    }
    for (const [id, d] of Object.entries(this.devices)) {
      const open = this.jobs.filter((j) => j.device_id === id && j.operation === 'firmware.update' && ['accepted', 'dispatched', 'running'].includes(j.state));
      if (open.length > 1) bad.push(`device ${id} has ${open.length} updates open`);
      const waited = d.update && this.jobs.find((j) => j.id === d.update.job_id)?.state === 'unknown';
      if ((d.update === null || d.update === undefined) !== (open.length === 0 && !waited)) bad.push(`device ${id} disagrees with its jobs about an open update`);
      for (const j of this.jobs.filter((x) => x.device_id === id && x.operation === 'firmware.update' && x.state === 'succeeded')) if (d.firmware !== j.update.to_version && !this.jobs.some((y) => y.device_id === id && y.operation === 'firmware.update' && y.state === 'succeeded' && y.created_at > j.created_at)) bad.push(`device ${id} did not confirm the version of its succeeded update`);
    }
    return bad;
  }
}
