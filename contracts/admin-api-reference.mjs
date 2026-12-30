// Reference model of the Admin API contract (contracts/admin-api/v1): who may reach the Admin API at all, the accounts, the
// fleets an Instance Admin oversees without touching, the public observation sources, the infrastructure inventory and its
// node actions, the audit, the backup and retention state, and the status of federation, brokers and the Proxy. A destructive
// action is a preview and an apply with a confirmation token; every write is audited and fails closed when the audit is down.
// The validator replays every case against it; a future implementation replays the same case files through its own adapter.
// Synthetic: no network, no database, no real clock (the world has a counter of seconds that a case advances).
import { createHash } from 'node:crypto';
import { CATALOGUE, PRINCIPALS, SCOPES, ADMIN_FLEET_READ, PREVIEW_TTL_S, mergeWorld } from './settings-scopes-reference.mjs';
import { CONTRACT_VERSION as FEDERATION_VERSION, STALE_AUTHZ_S } from './federation-reference.mjs';

export { PRINCIPALS, SCOPES, ADMIN_FLEET_READ, PREVIEW_TTL_S, mergeWorld };
export const CONTRACT_VERSION = '1.0.0-draft.4';
/** The one principal of settings-scopes/v1 that every route of this contract needs, and the only one it looks at. */
export const ADMIN_PRINCIPAL = 'instance_admin';
export const DAY_S = 86400;
/** The retention of a disabled account's data, in days: the read-only key of settings-scopes/v1. */
export const DISABLED_ACCOUNT_DAYS = CATALOGUE.find((c) => c.scope === 'deployment' && c.key === 'retention.disabled_user_days').default;
/** No retention of observations or coverage is longer than this (owner, 2026-12-02), and a setting above it is read as it. */
export const RETENTION_MAX_DAYS = 365;
/** A marker (a tombstone or the retirement of a source) is kept this many days beyond the retention (owner, 2026-12-02). */
export const MARKER_DAYS = 30;
/** Seconds without a report after which a node that says it is connected is shown as stale. A draft value. */
export const NODE_STALE_AFTER_S = 900;
/** Seconds without a sighting after which an active source is shown as stale. A draft value. */
export const SOURCE_STALE_AFTER_S = 3600;
/** A peer that has not converged for more than this is isolated: the federation contract's bound. */
export const ISOLATED_AFTER_S = STALE_AUTHZ_S;
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 100;
export const NAME_MAX = 64;
export const CONTACT_MAX = 128;
export const NODE_KINDS = ['backend', 'broker', 'connector', 'proxy'];
export const CREDENTIAL_KINDS = ['broker', 'connector', 'proxy'];
export const AUDIT_SCOPES = ['account', 'source', 'node', 'fleet', 'deployment'];
export const HEALTH = ['ok', 'stale', 'down', 'unknown', 'inactive'];
/** The actions: what they act on, whether a preview and a confirmation token come first, and the audit entry each writes. */
export const ACTIONS = {
  'account.enable': { target: 'account', destructive: false, audit: 'account_enabled' },
  'account.disable': { target: 'account', destructive: true, audit: 'account_disabled' },
  'account.grant_admin': { target: 'account', destructive: true, audit: 'admin_granted' },
  'account.revoke_admin': { target: 'account', destructive: true, audit: 'admin_revoked' },
  'source.pause': { target: 'source', destructive: false, audit: 'source_paused' },
  'source.resume': { target: 'source', destructive: false, audit: 'source_resumed' },
  'source.retire': { target: 'source', destructive: true, audit: 'source_retired' },
  'node.drain': { target: 'node', destructive: false, audit: 'node_drained' },
  'node.resume': { target: 'node', destructive: false, audit: 'node_resumed' },
  'node.restart': { target: 'node', destructive: true, audit: 'node_restart_requested' },
  'node.rotate_credential': { target: 'node', destructive: true, audit: 'node_credential_rotated' },
  'node.remove': { target: 'node', destructive: true, audit: 'node_removed' },
  'backup.run': { target: 'deployment', destructive: false, audit: 'backup_requested' },
};
/** Which kinds of node an action applies to. A Backend instance is retired by the federation contract's retirement, not removed here. */
export const NODE_ACTION_KINDS = {
  'node.drain': ['backend', 'broker'],
  'node.resume': ['backend', 'broker'],
  'node.restart': NODE_KINDS,
  'node.rotate_credential': CREDENTIAL_KINDS,
  'node.remove': CREDENTIAL_KINDS,
};
export const AUDIT_ACTIONS = ['fleet_created', 'source_created', 'account_purged', 'diagnostics_read', 'requests_read', ...Object.values(ACTIONS).map((a) => a.audit)];
export const ERRORS = {
  bad_request: 400, unauthenticated: 401, forbidden: 403, self_grant: 403, self_target: 403, not_found: 404, preview_not_found: 404, method_not_allowed: 405,
  preview_required: 409, stale_preview: 409, preview_expired: 409, preview_consumed: 409, confirmation_invalid: 409, idempotency_conflict: 409,
  invalid_state: 409, last_admin: 409, sole_owner: 409, last_backend: 409, node_unreachable: 409, retention_ended: 409, backup_running: 409, already_exists: 409,
  invalid_value: 422, action_not_applicable: 422, use_peer_retirement: 422, not_destructive: 422,
  confirmation_required: 428, unavailable: 503,
};
/** The routes of the contract, under /api/admin/v1. A path that matches none of them is not found; one that matches with another method is not allowed. */
export const ROUTES = [
  ['GET', '/capabilities'], ['GET', '/accounts'], ['GET', '/accounts/{account_id}'], ['GET', '/fleets'], ['POST', '/fleets'], ['GET', '/fleets/{fleet_id}'],
  ['GET', '/sources'], ['POST', '/sources'], ['GET', '/nodes'], ['GET', '/nodes/{node_id}'], ['POST', '/actions'], ['POST', '/actions/previews'],
  ['POST', '/actions/previews/{preview_id}/apply'], ['GET', '/audit'], ['GET', '/backup'], ['GET', '/retention'],
  ['GET', '/status/federation'], ['GET', '/status/brokers'], ['GET', '/status/proxy'], ['GET', '/events'], ['GET', '/diagnostics'], ['GET', '/requests'],
];
/** The operations an agent token of access-tokens/v1 may call, and the area each needs. Every other operation takes a browser session only. */
export const TOKEN_AREAS = { readEvents: 'admin', readAccountDiagnostics: 'admin', readAccountRequests: 'admin' };
export const EVENT_SERVICES = ['core', 'facade'];
export const EVENTS_DEFAULT = 200;
export const EVENTS_MAX = 1000;
export const EVENT_TEXT_MAX = 128;
export const DIAGNOSTICS_DEFAULT = 200;
export const DIAGNOSTICS_MAX = 1000;
export const DIAGNOSTICS_DAYS = 14;
/** The name of a logger that writes the access line of a request ends so. */
export const ACCESS_LOGGER = '.access';
/** What an Instance Admin who is not a Fleet Owner reads of a fleet, by the key of settings-scopes/v1 and by the field of the answer. */
export const FLEET_FIELD = { 'fleet.name': 'name', 'fleet.owners': 'owners', 'sharing.observations': 'sharing_observations' };

const sha = (text) => createHash('sha256').update(text).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
const validName = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max;
const sorted = (list) => [...list].sort();
const validSince = (v) => v === undefined || (typeof v === 'number' && v >= 0 && v < 1e12);
const validFilter = (v) => v === undefined || validName(v, EVENT_TEXT_MAX);
const validLimit = (v, max) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= max);
/** The order in which two diagnostics records were stored: by batch, then by place in the batch. */
const recordOrder = (a, b) => {
  const [x, y] = [a, b].map((id) => id.split('-').slice(1).map(Number));
  return x[0] - y[0] || x[1] - y[1];
};
/** An id from a request names a thing of the world only when the world has it as its own: `constructor` and `__proto__` are ids like any other. */
const has = (object, id) => Object.hasOwn(object, id);

export class AdminDeployment {
  constructor(setup) {
    this.id = setup.deployment_id;
    /** This peer's instance id: the origin of the federation events it makes. */
    this.instance = setup.instance ?? 'peer-a';
    this.now = setup.now ?? 1000000;
    this.users = clone(setup.users);
    this.fleets = clone(setup.fleets);
    this.devices = clone(setup.devices ?? {});
    this.messages = clone(setup.messages ?? []);
    /** Observations of the public sources; the deletion of an account touches none of them. */
    this.observations = clone(setup.observations ?? []);
    this.sources = clone(setup.sources ?? {});
    this.nodes = clone(setup.nodes ?? {});
    this.peers = clone(setup.peers ?? {});
    this.backup = clone(setup.backup);
    this.retention = clone(setup.retention);
    /** Credentials the Backend holds and never returns. */
    this.secrets = clone(setup.secrets ?? {});
    /** The revision of everything an administrator may change: a preview records it, an apply needs it unchanged. */
    this.rev = 0;
    this.previews = new Map();
    this.idem = new Map();
    this.audit = [];
    this.events = [];
    this.seq = 0;
    this.counters = { req: 0, aud: 0, prv: 0, fleet: 0, src: 0, revocation: 0, cred: 0, act: 0 };
    this.auditDown = false;
    /** What each service holds of its own log: whether it answers, since when it runs, from when it holds every event, how far its answer is complete, and the events. */
    this.log = clone(setup.log ?? {});
    /** The content-free records each account's app sent (reader-api/v1, submitDiagnostics), in the order they were stored. */
    this.diagnostics = clone(setup.diagnostics ?? {});
  }

  // ---- helpers shared by the operations
  fail(code, message) {
    return { status: ERRORS[code], error: { code, message: message ?? code.replaceAll('_', ' '), request_id: `req-${++this.counters.req}`, retryable: code === 'unavailable' } };
  }
  ok(status, body) { return { status, body }; }
  isAdmin(u) { return this.users[u]?.admin === true; }
  enabled(u) { return has(this.users, u) && this.users[u].disabled !== true; }
  enabledAdmins() { return Object.keys(this.users).filter((u) => this.isAdmin(u) && this.enabled(u)); }
  owns(u, fleet) { return this.fleets[fleet].owners.includes(u); }
  ownedFleets(u) { return Object.keys(this.fleets).filter((f) => this.owns(u, f)); }
  /** The fleets of which `u` is the only enabled owner: an account that is the last enabled owner of a fleet is not disabled while it is. */
  soleOwned(u) { return this.ownedFleets(u).filter((f) => !this.fleets[f].owners.some((o) => o !== u && this.enabled(o))); }
  assignedDevices(u) { return sorted(Object.keys(this.devices).filter((d) => this.devices[d].assigned === u)); }
  /** Who is asking. The session of a disabled or unknown account is not a session. */
  session(actor) { return this.enabled(actor) ? actor : null; }
  /** The start of every operation: a session, then the one principal every route needs. The id in the path is looked at after this, never before. */
  gate(actor) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (!this.isAdmin(actor)) return this.fail('forbidden');
    return null;
  }
  next(kind) { return `${kind}-${++this.counters[kind]}`; }
  /** The next id of a kind that is not already taken by a thing of the world. */
  fresh(kind, taken) {
    let id;
    do id = this.next(kind); while (has(taken, id));
    return id;
  }
  replay(actor, key, fingerprint) {
    const seen = this.idem.get(`${actor}|${key}`);
    if (!seen) return null;
    return seen.fingerprint === fingerprint ? clone(seen.response) : this.fail('idempotency_conflict');
  }
  /** The answer to a replay of an action: the first answer, marked as a replay. A conflict is not an answer to mark. */
  replayed(seen) { return seen.status === 200 ? { ...seen, body: { ...seen.body, replayed: true } } : seen; }
  remember(actor, key, fingerprint, response) { this.idem.set(`${actor}|${key}`, { fingerprint, response: clone(response) }); return response; }
  writeAudit(actor, action, scope, subject, extra = {}) {
    const entry = { id: `aud-${++this.counters.aud}`, at: this.now, actor_id: actor, action, scope, subject_id: subject, request_id: `req-${++this.counters.req}`, ...extra };
    this.audit.push(entry);
    return entry.id;
  }
  /** One federation event of this peer. The kinds are the federation contract's: an account's roles are a `user`, a disable is a `revocation`, its end a `lift`. This peer is the only one that makes events here, so its clock is its sequence. */
  emit(kind, entity, op, data) {
    const seq = ++this.seq;
    this.events.push({ contract: `mecon-federation/${FEDERATION_VERSION}`, deployment_id: this.id, origin: this.instance, origin_seq: seq, id: `${this.instance}:${seq}`, kind, entity_id: entity, op, lamport: seq, ...(data ? { data } : {}) });
  }
  rolesOf(u) {
    const roles = [];
    if (this.isAdmin(u)) roles.push('instance_admin');
    if (this.ownedFleets(u).length > 0) roles.push('fleet_owner');
    if (this.assignedDevices(u).length > 0 || Object.values(this.fleets).some((f) => f.members.includes(u))) roles.push('device_user');
    return roles;
  }
  emitUser(u) { this.emit('user', u, 'put', { roles: this.rolesOf(u) }); }
  secretValues() { return Object.values(this.secrets); }

  // ---- views: operational metadata only, never a message, a key or a credential
  accountView(id) {
    const u = this.users[id];
    return {
      id, address: u.address, state: u.disabled === true ? 'disabled' : 'active', instance_admin: u.admin === true, owned_fleets: sorted(this.ownedFleets(id)), assigned_devices: this.assignedDevices(id).length,
      ...(u.disabled === true ? { disabled_at: u.disabled_at, purge_at: u.purge_at } : {}),
    };
  }
  /** A fleet as an Instance Admin who does not own it sees it: the keys of settings-scopes/v1 that the Admin reads, and no other. */
  fleetView(id) {
    const f = this.fleets[id];
    const source = { 'fleet.name': f.name, 'fleet.owners': [...f.owners], 'sharing.observations': f.sharing_observations === true };
    return { id, ...Object.fromEntries(ADMIN_FLEET_READ.map((k) => [FLEET_FIELD[k], source[k]])) };
  }
  sourceHealth(s) {
    if (s.state !== 'active') return 'inactive';
    if (s.last_seen_at === null) return 'unknown';
    return this.now - s.last_seen_at > SOURCE_STALE_AFTER_S ? 'stale' : 'ok';
  }
  sourceView(id) {
    const s = this.sources[id];
    return {
      id, name: s.name, state: s.state, health: this.sourceHealth(s), last_seen_at: s.last_seen_at,
      ...(s.contact !== undefined ? { contact: s.contact } : {}), ...(s.state === 'retired' ? { marker_kept_until: s.marker_kept_until } : {}),
    };
  }
  nodeHealth(n) {
    if (n.connectivity === 'unreachable') return 'down';
    if (n.connectivity === 'unknown' || n.last_report_at === null) return 'unknown';
    return this.now - n.last_report_at > NODE_STALE_AFTER_S ? 'stale' : 'ok';
  }
  nodeView(id) {
    const n = this.nodes[id];
    return {
      id, kind: n.kind, label: n.label, connectivity: n.connectivity, version: n.version, last_report_at: n.last_report_at, health: this.nodeHealth(n), admin_state: n.admin_state, serves_count: n.serves.length,
      ...(CREDENTIAL_KINDS.includes(n.kind) ? { credential: { state: n.credential_set === true ? 'set' : 'unset', ...(n.rotated_at === null || n.rotated_at === undefined ? {} : { rotated_at: n.rotated_at }) } } : {}),
      ...(n.last_action ? { last_action: { ...n.last_action } } : {}),
    };
  }
  effectiveDays(configured) { return Math.min(configured, RETENTION_MAX_DAYS); }

  // ---- reads
  getCapabilities(actor) {
    const g = this.gate(actor);
    if (g) return g;
    return this.ok(200, {
      contract: `mecon-admin-api/${CONTRACT_VERSION}`, caller: { user_id: actor },
      actions: Object.entries(ACTIONS).map(([action, a]) => ({ action, target: a.target, destructive: a.destructive, ...(a.target === 'node' ? { node_kinds: [...NODE_ACTION_KINDS[action]] } : {}) })),
      limits: { preview_ttl_s: PREVIEW_TTL_S, page_default: PAGE_DEFAULT, page_max: PAGE_MAX },
    });
  }
  listAccounts(actor) {
    const g = this.gate(actor);
    if (g) return g;
    return this.ok(200, { accounts: sorted(Object.keys(this.users)).map((id) => this.accountView(id)) });
  }
  getAccount(actor, id) {
    const g = this.gate(actor);
    if (g) return g;
    if (!has(this.users, id)) return this.fail('not_found');
    return this.ok(200, this.accountView(id));
  }
  listFleets(actor) {
    const g = this.gate(actor);
    if (g) return g;
    return this.ok(200, { fleets: sorted(Object.keys(this.fleets)).map((id) => this.fleetView(id)) });
  }
  getFleet(actor, id) {
    const g = this.gate(actor);
    if (g) return g;
    if (!has(this.fleets, id)) return this.fail('not_found');
    return this.ok(200, this.fleetView(id));
  }
  listSources(actor) {
    const g = this.gate(actor);
    if (g) return g;
    return this.ok(200, { sources: sorted(Object.keys(this.sources)).map((id) => this.sourceView(id)) });
  }
  listNodes(actor) {
    const g = this.gate(actor);
    if (g) return g;
    return this.ok(200, { nodes: sorted(Object.keys(this.nodes)).map((id) => this.nodeView(id)) });
  }
  getNode(actor, id) {
    const g = this.gate(actor);
    if (g) return g;
    if (!has(this.nodes, id)) return this.fail('not_found');
    return this.ok(200, this.nodeView(id));
  }
  getBackup(actor) {
    const g = this.gate(actor);
    if (g) return g;
    const b = this.backup;
    return this.ok(200, {
      enabled: b.enabled, interval_hours: b.interval_hours, last_run_at: b.last_run_at, last_result: b.last_result, running: b.running,
      next_due_at: b.enabled ? b.last_run_at + b.interval_hours * 3600 : null, offhost_credential: { state: b.offhost_set ? 'set' : 'unset' },
    });
  }
  getRetention(actor) {
    const g = this.gate(actor);
    if (g) return g;
    const r = this.retention;
    return this.ok(200, {
      observations_days: { configured: r.observations_days, effective: this.effectiveDays(r.observations_days) },
      coverage_days: { configured: r.coverage_days, effective: this.effectiveDays(r.coverage_days) },
      disabled_account_days: DISABLED_ACCOUNT_DAYS, marker_days: MARKER_DAYS, max_days: RETENTION_MAX_DAYS,
    });
  }
  /** The Backend instance of the inventory that is this peer, or null when the inventory has none (a peer this Deployment holds no node for). */
  nodeOfPeer(id) {
    return sorted(Object.keys(this.nodes)).find((n) => this.nodes[n].kind === 'backend' && this.nodes[n].instance === id) ?? null;
  }
  peerView(id, p) {
    const retired = p.state === 'retired';
    const age = p.alone === true ? 0 : this.now - p.last_converged_at;
    const isolated = !retired && age > ISOLATED_AFTER_S;
    const localData = !retired ? 'present' : p.unreplicated_events > 0 ? 'kept' : p.wiped === true ? 'wiped' : 'awaiting_wipe';
    return {
      instance_id: id, node_id: this.nodeOfPeer(id), self: id === this.instance, state: p.state, last_converged_at: p.alone === true ? null : p.last_converged_at, authorization_age_s: age, isolated,
      issues_grants: p.state === 'active' && !isolated, accepts_ingestion: !retired, local_data: localData, owner_action: localData === 'kept' ? 'export_by_hand' : null,
    };
  }
  getFederationStatus(actor) {
    const g = this.gate(actor);
    if (g) return g;
    return this.ok(200, { instance_id: this.instance, isolated_after_s: ISOLATED_AFTER_S, peers: sorted(Object.keys(this.peers)).map((id) => this.peerView(id, this.peers[id])) });
  }
  getBrokerStatus(actor) {
    const g = this.gate(actor);
    if (g) return g;
    const brokers = sorted(Object.keys(this.nodes).filter((id) => this.nodes[id].kind === 'broker')).map((id) => {
      const n = this.nodes[id];
      return { id, label: n.label, role: n.role, connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at, devices: { ...n.devices } };
    });
    return this.ok(200, { brokers });
  }
  getProxyStatus(actor) {
    const g = this.gate(actor);
    if (g) return g;
    const proxies = sorted(Object.keys(this.nodes).filter((id) => this.nodes[id].kind === 'proxy')).map((id) => {
      const n = this.nodes[id];
      return { id, label: n.label, connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at, tunnel: n.tunnel, routes: n.routes };
    });
    return this.ok(200, { proxies });
  }
  readAudit(actor, { after, limit } = {}) {
    const g = this.gate(actor);
    if (g) return g;
    if (after !== undefined && !/^aud-[0-9]+$/.test(after)) return this.fail('invalid_value');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX)) return this.fail('invalid_value');
    const from = after === undefined ? 0 : Number(after.replace('aud-', ''));
    const size = limit ?? PAGE_DEFAULT;
    const rest = this.audit.filter((e) => Number(e.id.replace('aud-', '')) > from);
    const page = rest.slice(0, size);
    return this.ok(200, { entries: page.map((e) => ({ ...e })), next_after: rest.length > size ? page[page.length - 1].id : null });
  }

  // ---- the last log events of the core and the Reader facade
  /** What one service answers: its oldest `size` matching events after `since`, and the time that answer is complete through. `account` keeps only the access lines of that account's requests. */
  serviceEvents(service, { since, device, request_id: requestId }, size, account) {
    const s = this.log[service];
    if (!s.up) return null;
    const all = s.events.filter((e) => e.ts > (since ?? 0) && (device === undefined || e.fields.device === device) && (requestId === undefined || e.fields.request_id === requestId) && (account === undefined || (e.logger.endsWith(ACCESS_LOGGER) && e.fields.account === account)));
    const page = all.slice(0, size);
    return { through: all.length > size ? page[page.length - 1].ts : s.through, events: page.map((e) => ({ ts: e.ts, service, level: e.level, logger: e.logger, msg: e.msg, fields: clone(e.fields) })) };
  }
  /** `token` is the agent token the request presents (its areas and the fleet it names), or undefined for a browser session. */
  readEvents(actor, query = {}, token = undefined) {
    const g = this.gate(actor);
    if (g) return g;
    if (token !== undefined && !token.areas.includes(TOKEN_AREAS.readEvents)) return this.fail('forbidden');
    const { since, device, request_id: requestId, limit } = query;
    if (since !== undefined && (typeof since !== 'number' || since < 0 || since >= 1e12)) return this.fail('invalid_value');
    for (const v of [device, requestId]) if (v !== undefined && (typeof v !== 'string' || v.length < 1 || v.length > EVENT_TEXT_MAX)) return this.fail('invalid_value');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_MAX)) return this.fail('invalid_value');
    const size = limit ?? EVENTS_DEFAULT;
    // Only the core knows whether a token names a fleet: it refuses one that does, and while it is down no token is answered.
    if (token !== undefined && !this.log.core.up) return this.fail('unavailable');
    if (token !== undefined && token.fleet_id !== null) return this.fail('forbidden');
    return this.ok(200, this.eventPage(query, size));
  }
  /** The two services' events in one page. */
  eventPage(query, size, account = undefined) {
    const { since } = query;
    const answers = EVENT_SERVICES.map((s) => this.serviceEvents(s, query, size, account));
    let cut = Math.min(...answers.filter((a) => a !== null).map((a) => a.through));
    let events = answers.flatMap((a) => a?.events ?? []).filter((e) => e.ts <= cut).sort((a, b) => a.ts - b.ts || EVENT_SERVICES.indexOf(a.service) - EVENT_SERVICES.indexOf(b.service));
    if (events.length > size) {
      cut = events[size - 1].ts;
      events = events.filter((e) => e.ts <= cut);
    }
    return {
      events,
      next_since: answers[0] === null ? null : Math.max(cut, since ?? 0),
      sources: EVENT_SERVICES.map((service, i) => ({ service, state: answers[i] === null ? 'unavailable' : 'ok', started_at: answers[i] && this.log[service].started_at, held_from: answers[i] && this.log[service].held_from })),
    };
  }

  // ---- one account's diagnostics and requests: the two reads that are audited
  /** Who may read of an account, and the entry of the read. The entry is written first, and without it nothing is shown. */
  accountRead(actor, accountId, token, op, action, invalid) {
    const g = this.gate(actor);
    if (g) return g;
    if (token !== undefined && !token.areas.includes(TOKEN_AREAS[op])) return this.fail('forbidden');
    if (!validName(accountId, EVENT_TEXT_MAX) || invalid) return this.fail('invalid_value');
    if (!this.log.core.up) return this.fail('unavailable');
    if (token !== undefined && token.fleet_id !== null) return this.fail('forbidden');
    if (!has(this.users, accountId)) return this.fail('not_found');
    if (this.auditDown) return this.fail('unavailable');
    this.writeAudit(actor, action, 'account', accountId);
    return null;
  }
  readAccountDiagnostics(actor, accountId, query = {}, token = undefined) {
    const { since, request_id: requestId, after, limit } = query;
    const refused = this.accountRead(actor, accountId, token, 'readAccountDiagnostics', 'diagnostics_read', !validSince(since) || !validFilter(requestId)
      || (after !== undefined && !/^dia-[0-9]+-[0-9]+$/.test(after)) || !validLimit(limit, DIAGNOSTICS_MAX));
    if (refused) return refused;
    const size = limit ?? DIAGNOSTICS_DEFAULT;
    const rest = (has(this.diagnostics, accountId) ? this.diagnostics[accountId] : []).filter((r) => r.received_at > this.now - DIAGNOSTICS_DAYS * DAY_S
      && (after === undefined || recordOrder(r.id, after) > 0) && (since === undefined || Date.parse(r.at) > since * 1000) && (requestId === undefined || r.request_id === requestId));
    const records = clone(rest.slice(0, size));
    return this.ok(200, { records, next_after: rest.length > size ? records.at(-1).id : null });
  }
  readAccountRequests(actor, accountId, query = {}, token = undefined) {
    const { since, request_id: requestId, limit } = query;
    const refused = this.accountRead(actor, accountId, token, 'readAccountRequests', 'requests_read', !validSince(since) || !validFilter(requestId) || !validLimit(limit, EVENTS_MAX));
    if (refused) return refused;
    return this.ok(200, this.eventPage({ since, request_id: requestId }, limit ?? EVENTS_DEFAULT, accountId));
  }

  // ---- fleets and sources are created; nothing else of a fleet is written here
  createFleet(actor, key, body) {
    const g = this.gate(actor);
    if (g) return g;
    if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');
    const seen = this.replay(actor, key, canon({ op: 'createFleet', body }));
    if (seen) return seen;
    if (!validName(body.name, NAME_MAX)) return this.fail('invalid_value');
    if (!this.enabled(body.owner_id)) return this.fail('invalid_value');
    // An Instance Admin does not make themselves a Fleet Owner, except when theirs is the only enabled account of the Deployment.
    if (body.owner_id === actor && Object.keys(this.users).filter((u) => this.enabled(u)).length !== 1) return this.fail('self_grant');
    if (this.auditDown) return this.fail('unavailable');
    const id = this.fresh('fleet', this.fleets);
    this.fleets[id] = { name: body.name, owners: [body.owner_id], members: [], sharing_observations: false };
    this.emit('membership', `${id}:${body.owner_id}`, 'put', { fleet_id: id, user_id: body.owner_id, role: 'owner' });
    this.emit('setting', `fleet/${id}/fleet.name`, 'put', { scope: 'fleet', subject_id: id, key: 'fleet.name', value: body.name });
    this.emitUser(body.owner_id);
    this.writeAudit(actor, 'fleet_created', 'fleet', id, { target_id: body.owner_id });
    this.rev++;
    return this.remember(actor, key, canon({ op: 'createFleet', body }), this.ok(201, this.fleetView(id)));
  }
  createSource(actor, key, body) {
    const g = this.gate(actor);
    if (g) return g;
    if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');
    const seen = this.replay(actor, key, canon({ op: 'createSource', body }));
    if (seen) return seen;
    if (!validName(body.name, NAME_MAX)) return this.fail('invalid_value');
    if (body.contact_opt_in !== undefined && typeof body.contact_opt_in !== 'boolean') return this.fail('invalid_value');
    // A contact is kept only when the source opted in; otherwise it is dropped, not refused.
    const keep = body.contact_opt_in === true && body.contact !== undefined;
    if (keep && !validName(body.contact, CONTACT_MAX)) return this.fail('invalid_value');
    if (Object.values(this.sources).some((s) => s.name === body.name)) return this.fail('already_exists');
    if (this.auditDown) return this.fail('unavailable');
    const id = this.fresh('src', this.sources);
    this.sources[id] = { name: body.name, state: 'active', last_seen_at: null, ...(keep ? { contact: body.contact } : {}) };
    this.writeAudit(actor, 'source_created', 'source', id);
    this.rev++;
    return this.remember(actor, key, canon({ op: 'createSource', body }), this.ok(201, this.sourceView(id)));
  }

  // ---- actions
  exists(kind, id) {
    if (kind === 'account') return has(this.users, id);
    if (kind === 'source') return has(this.sources, id);
    if (kind === 'node') return has(this.nodes, id);
    return id === this.id;
  }
  inServiceBackends(except) { return Object.keys(this.nodes).filter((id) => id !== except && this.nodes[id].kind === 'backend' && this.nodes[id].admin_state === 'in_service'); }
  /** The checks an action goes through, shared by the direct run and the preview; returns an error, or what the action would do. */
  plan(actor, action, target) {
    const a = ACTIONS[action];
    if (!this.exists(a.target, target)) return { err: this.fail('not_found') };
    if (a.target === 'account') {
      const u = this.users[target];
      if (action === 'account.disable') {
        if (target === actor) return { err: this.fail('self_target') };
        if (u.disabled === true) return { err: this.fail('invalid_state') };
        if (this.soleOwned(target).length > 0) return { err: this.fail('sole_owner') };
        return { effects: { sessions_revoked: true, devices_unassigned: this.assignedDevices(target), retention_days: DISABLED_ACCOUNT_DAYS } };
      }
      if (action === 'account.enable') {
        if (u.disabled !== true) return { err: this.fail('invalid_state') };
        if (this.now >= u.purge_at) return { err: this.fail('retention_ended') };
        return { effects: {} };
      }
      if (action === 'account.grant_admin') {
        if (u.disabled === true || u.admin === true) return { err: this.fail('invalid_state') };
        return { effects: { admin_after: true } };
      }
      if (u.admin !== true) return { err: this.fail('invalid_state') };
      if (this.enabledAdmins().filter((x) => x !== target).length < 1) return { err: this.fail('last_admin') };
      return { effects: { admin_after: false } };
    }
    if (a.target === 'source') {
      const s = this.sources[target];
      if (action === 'source.pause' && s.state !== 'active') return { err: this.fail('invalid_state') };
      if (action === 'source.resume' && s.state !== 'paused') return { err: this.fail('invalid_state') };
      if (action === 'source.retire') {
        if (s.state === 'retired') return { err: this.fail('invalid_state') };
        return { effects: { marker_kept_days: this.effectiveDays(this.retention.coverage_days) + MARKER_DAYS, fleet_sharing_changed: false } };
      }
      return { effects: {} };
    }
    if (a.target === 'node') {
      const n = this.nodes[target];
      if (action === 'node.remove' && n.kind === 'backend') return { err: this.fail('use_peer_retirement') };
      if (!NODE_ACTION_KINDS[action].includes(n.kind)) return { err: this.fail('action_not_applicable') };
      if (action === 'node.drain') {
        if (n.admin_state !== 'in_service') return { err: this.fail('invalid_state') };
        if (n.kind === 'backend' && this.inServiceBackends(target).length === 0) return { err: this.fail('last_backend') };
      }
      if (action === 'node.resume' && n.admin_state !== 'draining') return { err: this.fail('invalid_state') };
      if ((action === 'node.restart' || action === 'node.rotate_credential') && n.connectivity !== 'connected') return { err: this.fail('node_unreachable') };
      if (action === 'node.remove' && n.admin_state !== 'draining' && n.connectivity === 'connected') return { err: this.fail('invalid_state') };
      return { effects: action === 'node.restart' ? { interrupts: true } : action === 'node.rotate_credential' ? { invalidates_credential: true } : action === 'node.remove' ? { unregisters: true } : {} };
    }
    if (this.backup.running === true) return { err: this.fail('backup_running') };
    return { effects: {} };
  }
  /** Makes the change, writes its audit entry and raises the revision. The callers have checked the audit is up. */
  execute(actor, action, target, extra = {}) {
    const a = ACTIONS[action];
    let result = 'applied';
    const action_id = this.next('act');
    if (a.target === 'account') {
      const u = this.users[target];
      if (action === 'account.disable') {
        u.disabled = true;
        u.disabled_at = this.now;
        u.purge_at = this.now + DISABLED_ACCOUNT_DAYS * DAY_S;
        u.revocation_id = this.next('revocation');
        this.emit('revocation', u.revocation_id, 'put', { target_kind: 'user', target_id: target, reason: 'disabled' });
        for (const d of this.assignedDevices(target)) {
          this.devices[d].assigned = null;
          this.emit('assignment', d, 'put', { device_id: d, fleet_id: this.devices[d].fleet, user_id: null });
        }
      } else if (action === 'account.enable') {
        this.emit('lift', `lift-${u.revocation_id}`, 'put', { revocation_id: u.revocation_id });
        u.disabled = false;
        delete u.disabled_at;
        delete u.purge_at;
        delete u.revocation_id;
      } else {
        u.admin = action === 'account.grant_admin';
        this.emitUser(target);
      }
    } else if (a.target === 'source') {
      const s = this.sources[target];
      s.state = action === 'source.pause' ? 'paused' : action === 'source.resume' ? 'active' : 'retired';
      if (action === 'source.retire') s.marker_kept_until = this.now + (this.effectiveDays(this.retention.coverage_days) + MARKER_DAYS) * DAY_S;
    } else if (a.target === 'node') {
      const n = this.nodes[target];
      if (action === 'node.drain') n.admin_state = 'draining';
      else if (action === 'node.resume') n.admin_state = 'in_service';
      else if (action === 'node.remove') delete this.nodes[target];
      else if (action === 'node.rotate_credential') {
        n.credential_set = true;
        n.rotated_at = this.now;
        this.secrets[`${target}.credential`] = `rotated-credential-${++this.counters.cred}`;
      } else if (action === 'node.restart') {
        result = 'requested';
        n.last_action = { action, action_id, state: 'requested', at: this.now };
      }
    } else {
      result = 'requested';
      this.backup.running = true;
    }
    const scope = a.target;
    const audit_id = this.writeAudit(actor, a.audit, scope, target, extra);
    this.rev++;
    return { action, action_id, target_id: target, result, audit_id, admin_rev: this.rev, replayed: false };
  }
  parseAction(body) {
    if (typeof body?.action !== 'string' || !has(ACTIONS, body.action)) return this.fail('invalid_value');
    if (typeof body.target_id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.target_id)) return this.fail('invalid_value');
    return null;
  }
  /** A direct action: one that is not destructive, in one request. A destructive one is previewed first. */
  runAction(actor, key, body) {
    const g = this.gate(actor);
    if (g) return g;
    if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');
    const fingerprint = canon({ op: 'run', action: body?.action, target: body?.target_id });
    const seen = this.replay(actor, key, fingerprint);
    if (seen) return this.replayed(seen);
    const bad = this.parseAction(body);
    if (bad) return bad;
    if (ACTIONS[body.action].destructive) return this.fail('preview_required');
    const p = this.plan(actor, body.action, body.target_id);
    if (p.err) return p.err;
    if (this.auditDown) return this.fail('unavailable');
    return this.remember(actor, key, fingerprint, this.ok(200, this.execute(actor, body.action, body.target_id)));
  }
  previewAction(actor, body) {
    const g = this.gate(actor);
    if (g) return g;
    const bad = this.parseAction(body);
    if (bad) return bad;
    if (!ACTIONS[body.action].destructive) return this.fail('not_destructive');
    const p = this.plan(actor, body.action, body.target_id);
    if (p.err) return p.err;
    const id = this.next('prv');
    const pv = { id, actor, action: body.action, target: body.target_id, rev: this.rev, expires_at: this.now + PREVIEW_TTL_S, effects: p.effects, consumed: false };
    pv.confirm_token = `ct_${sha(`${id}|${actor}|${body.action}|${body.target_id}`).slice(0, 32)}`;
    this.previews.set(id, pv);
    return this.ok(200, { preview_id: id, action: pv.action, target_id: pv.target, admin_rev: pv.rev, expires_at: pv.expires_at, confirm_token: pv.confirm_token, effects: clone(pv.effects) });
  }
  applyAction(actor, previewId, { idempotency_key: key, confirm_token: token } = {}) {
    const g = this.gate(actor);
    if (g) return g;
    if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');
    const pv = this.previews.get(previewId);
    if (!pv || pv.actor !== actor) return this.fail('preview_not_found');
    const seen = this.replay(actor, key, canon({ op: 'apply', preview: previewId }));
    if (seen) return this.replayed(seen);
    if (pv.consumed) return this.fail('preview_consumed');
    if (this.now >= pv.expires_at) return this.fail('preview_expired');
    if (this.rev !== pv.rev) return this.fail('stale_preview');
    if (token === undefined) return this.fail('confirmation_required');
    if (token !== pv.confirm_token) return this.fail('confirmation_invalid');
    // The guards run again against the state found now: a change nobody made through this API (an owner who left a fleet, a node that went away) is not in the revision.
    const again = this.plan(actor, pv.action, pv.target);
    if (again.err) return again.err;
    if (canon(again.effects) !== canon(pv.effects)) return this.fail('stale_preview');
    if (this.auditDown) return this.fail('unavailable');
    const body = this.execute(actor, pv.action, pv.target, { preview_id: pv.id });
    pv.consumed = true;
    return this.remember(actor, key, canon({ op: 'apply', preview: previewId }), this.ok(200, body));
  }

  /** A path that is not a route of the contract is not found, whoever asks; a route with another method is not allowed. Null: it is a route. */
  route(method, path) {
    const parts = path.split('/').filter(Boolean);
    const matching = ROUTES.filter(([, pattern]) => {
      const want = pattern.split('/').filter(Boolean);
      return want.length === parts.length && want.every((s, i) => s.startsWith('{') || s === parts[i]);
    });
    if (matching.length === 0) return this.fail('not_found');
    if (!matching.some(([m]) => m === method)) return this.fail('method_not_allowed');
    return this.ok(200, { routed: true });
  }

  // ---- what time does: a disabled account's data is deleted when its retention ends
  sweep() {
    const purged = [];
    let messagesDeleted = 0;
    if (this.auditDown) return { purged, messages_deleted: 0 };
    for (const [id, u] of Object.entries(this.users)) {
      if (u.disabled !== true || this.now < u.purge_at) continue;
      for (const [fid, f] of Object.entries(this.fleets)) {
        if (f.members.includes(id)) this.emit('membership', `${fid}:${id}`, 'put', { fleet_id: fid, user_id: id, role: 'device_user', removed: true });
        if (f.owners.includes(id)) this.emit('membership', `${fid}:${id}`, 'put', { fleet_id: fid, user_id: id, role: 'owner', removed: true });
        f.members = f.members.filter((m) => m !== id);
        f.owners = f.owners.filter((o) => o !== id);
      }
      const before = this.messages.length;
      this.messages = this.messages.filter((m) => m.owner !== id);
      messagesDeleted += before - this.messages.length;
      delete this.users[id];
      delete this.diagnostics[id];
      this.emit('user', id, 'tombstone');
      this.writeAudit('system', 'account_purged', 'account', id);
      this.rev++;
      purged.push(id);
    }
    return { purged, messages_deleted: messagesDeleted };
  }
  /** A change of the world that is not a request: a node reports, a source is seen, a backup ends, a peer converges, an owner leaves a fleet. It does not move the revision: a report must not stop an administrator applying, and a change that matters to an action is found by the guards that run again at the apply. */
  adjust(kind, id, set) {
    const target = { node: this.nodes, source: this.sources, peer: this.peers, user: this.users, fleet: this.fleets, device: this.devices, log: this.log }[kind]?.[id];
    if (kind === 'backup') Object.assign(this.backup, set);
    else if (kind === 'retention') Object.assign(this.retention, set);
    else if (kind === 'user' && target === undefined) this.users[id] = clone(set);
    else Object.assign(target, set);
  }

  /** What must hold after every step of every case, whatever the step was. */
  invariants(planted) {
    const bad = [];
    for (const [id, f] of Object.entries(this.fleets)) if (!f.owners.some((o) => this.enabled(o))) bad.push(`fleet ${id} has no enabled owner`);
    if (this.enabledAdmins().length < 1) bad.push('the Deployment has no enabled Instance Admin');
    const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()], [...this.idem.values()]]);
    for (const s of planted) if (visible.includes(s)) bad.push('a message or a secret literal is in the audit, an event, a preview or a stored answer');
    for (const e of this.audit) {
      if (!AUDIT_ACTIONS.includes(e.action)) bad.push(`audit action ${e.action} is not in the contract`);
      if (!AUDIT_SCOPES.includes(e.scope)) bad.push(`audit scope ${e.scope} is not in the contract`);
    }
    return bad;
  }
}
