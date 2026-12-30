#!/usr/bin/env node
/**
 * Mutation check for the Admin API contract checks: the reference model (admin-api-reference.mjs) and the validator
 * (validate-admin-api.mjs). A reference that no case catches when broken proves nothing, so each authorization rule, each
 * guard of an action, each line of the views that shows or withholds a field and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-admin-api.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the source
 * (the pattern must occur exactly once), in a private copy of this directory, and runs `node --test admin-api-check.test.mjs`.
 * A mutant counts as killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Several copies run at once (MUTATION_WORKERS, default 4). Any survivor, inconclusive mutant or
 * failing control makes the exit code non-zero.
 *
 * Two kinds of mutant are written by hand (a changed constant, operator or expression) and one kind is generated: every
 * guard of the reference that answers an error, and every check of the validator that reports a failure, is switched off once.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';
import { makeTestRunner } from './lib/run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'admin-api-reference.mjs';
const V = 'validate-admin-api.mjs';
const M = (id, description, file, from, to) => ({ id, description, file, edits: [[from, to]] });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the constants
  M('k1', 'a retention may be 366 days', R, 'export const RETENTION_MAX_DAYS = 365;', 'export const RETENTION_MAX_DAYS = 366;'),
  M('k2', 'a marker is kept 31 days beyond the retention', R, 'export const MARKER_DAYS = 30;', 'export const MARKER_DAYS = 31;'),
  M('k3', 'a node is stale after 901 seconds', R, 'export const NODE_STALE_AFTER_S = 900;', 'export const NODE_STALE_AFTER_S = 901;'),
  M('k4', 'a source is stale after 3601 seconds', R, 'export const SOURCE_STALE_AFTER_S = 3600;', 'export const SOURCE_STALE_AFTER_S = 3601;'),
  M('k5', 'a page is 51 entries', R, 'export const PAGE_DEFAULT = 50;', 'export const PAGE_DEFAULT = 51;'),
  M('k6', 'a page is at most 101 entries', R, 'export const PAGE_MAX = 100;', 'export const PAGE_MAX = 101;'),
  M('k7', 'a name is 65 characters', R, 'export const NAME_MAX = 64;', 'export const NAME_MAX = 65;'),
  M('k8', 'a contact is 129 characters', R, 'export const CONTACT_MAX = 128;', 'export const CONTACT_MAX = 129;'),
  M('k9', 'a day is 3600 seconds', R, 'export const DAY_S = 86400;', 'export const DAY_S = 3600;'),
  M('k10', 'the Admin API needs another principal', R, "export const ADMIN_PRINCIPAL = 'instance_admin';", "export const ADMIN_PRINCIPAL = 'fleet_owner';"),
  M('k11', 'a disabled account\'s data is kept by another key', R, "c.key === 'retention.disabled_user_days').default;", "c.key === 'retention.coverage_days').default;"),
  M('k12', 'a node kind is missing', R, "export const NODE_KINDS = ['backend', 'broker', 'connector', 'proxy'];", "export const NODE_KINDS = ['backend', 'broker', 'connector'];"),
  M('k13', 'a Connector holds no credential', R, "export const CREDENTIAL_KINDS = ['broker', 'connector', 'proxy'];", "export const CREDENTIAL_KINDS = ['broker', 'proxy'];"),
  M('k14', 'a Backend instance may be removed', R, "'node.remove': CREDENTIAL_KINDS,", "'node.remove': NODE_KINDS,"),
  M('k15', 'a Backend instance may have its credential rotated', R, "'node.rotate_credential': CREDENTIAL_KINDS,", "'node.rotate_credential': NODE_KINDS,"),
  M('k16', 'a Proxy may be drained', R, "'node.drain': ['backend', 'broker'],", "'node.drain': ['backend', 'broker', 'proxy'],"),
  M('k17', 'a Connector may be resumed', R, "'node.resume': ['backend', 'broker'],", "'node.resume': ['backend', 'broker', 'connector'],"),
  M('k18', 'a backup is not an audit entry of its own', R, "audit: 'backup_requested' }", "audit: 'source_paused' }"),
  M('k19', 'disabling an account needs no preview', R, "'account.disable': { target: 'account', destructive: true,", "'account.disable': { target: 'account', destructive: false,"),
  M('k20', 'enabling an account needs a preview', R, "'account.enable': { target: 'account', destructive: false,", "'account.enable': { target: 'account', destructive: true,"),
  M('k21', 'granting the role needs no preview', R, "'account.grant_admin': { target: 'account', destructive: true,", "'account.grant_admin': { target: 'account', destructive: false,"),
  M('k22', 'revoking the role needs no preview', R, "'account.revoke_admin': { target: 'account', destructive: true,", "'account.revoke_admin': { target: 'account', destructive: false,"),
  M('k23', 'retiring a source needs no preview', R, "'source.retire': { target: 'source', destructive: true,", "'source.retire': { target: 'source', destructive: false,"),
  M('k24', 'pausing a source needs a preview', R, "'source.pause': { target: 'source', destructive: false,", "'source.pause': { target: 'source', destructive: true,"),
  M('k25', 'resuming a source needs a preview', R, "'source.resume': { target: 'source', destructive: false,", "'source.resume': { target: 'source', destructive: true,"),
  M('k26', 'draining a node needs a preview', R, "'node.drain': { target: 'node', destructive: false,", "'node.drain': { target: 'node', destructive: true,"),
  M('k27', 'resuming a node needs a preview', R, "'node.resume': { target: 'node', destructive: false,", "'node.resume': { target: 'node', destructive: true,"),
  M('k28', 'restarting a node needs no preview', R, "'node.restart': { target: 'node', destructive: true,", "'node.restart': { target: 'node', destructive: false,"),
  M('k29', 'rotating a credential needs no preview', R, "'node.rotate_credential': { target: 'node', destructive: true,", "'node.rotate_credential': { target: 'node', destructive: false,"),
  M('k30', 'removing a node needs no preview', R, "'node.remove': { target: 'node', destructive: true,", "'node.remove': { target: 'node', destructive: false,"),
  M('k31', 'starting a backup needs a preview', R, "'backup.run': { target: 'deployment', destructive: false,", "'backup.run': { target: 'deployment', destructive: true,"),
  M('k32', 'a status code of an error differs', R, 'self_target: 403,', 'self_target: 409,'),
  M('k33', 'a route of the contract is missing', R, "['GET', '/retention'],", ''),
  M('k34', 'an Instance Admin reads another key of a fleet', R, "export const FLEET_FIELD = { 'fleet.name': 'name', 'fleet.owners': 'owners', 'sharing.observations': 'sharing_observations' };", "export const FLEET_FIELD = { 'fleet.name': 'name', 'fleet.owners': 'owners', 'sharing.observations': 'sharing_observations', 'defaults.radio.preset': 'preset' };"),
  M('k35', 'an audit scope is missing', R, "export const AUDIT_SCOPES = ['account', 'source', 'node', 'fleet', 'deployment'];", "export const AUDIT_SCOPES = ['account', 'source', 'node', 'deployment'];"),
  M('k36', 'a health is missing', R, "export const HEALTH = ['ok', 'stale', 'down', 'unknown', 'inactive'];", "export const HEALTH = ['ok', 'stale', 'down', 'unknown'];"),

  // helpers and the gate
  M('g1', 'an error is retryable when the state is wrong', R, "retryable: code === 'unavailable' }", "retryable: code === 'unavailable' || code === 'invalid_state' }"),
  M('g2', 'no error is retryable', R, "retryable: code === 'unavailable' }", 'retryable: false }'),
  M('g3', 'an account is an administrator unless it says otherwise', R, "isAdmin(u) { return this.users[u]?.admin === true; }", "isAdmin(u) { return this.users[u]?.admin !== false; }"),
  M('g4', 'a disabled account is enabled', R, "enabled(u) { return has(this.users, u) && this.users[u].disabled !== true; }", "enabled(u) { return has(this.users, u); }"),
  M('g5', 'a missing account is enabled', R, "enabled(u) { return has(this.users, u) && this.users[u].disabled !== true; }", "enabled(u) { return this.users[u]?.disabled !== true; }"),
  M('g6', 'a disabled administrator counts', R, "this.isAdmin(u) && this.enabled(u));", "this.isAdmin(u));"),
  M('g7', 'a fleet\'s owner is whoever is a member', R, "owns(u, fleet) { return this.fleets[fleet].owners.includes(u); }", "owns(u, fleet) { return this.fleets[fleet].owners.includes(u) || this.fleets[fleet].members.includes(u); }"),
  M('g8', 'a disabled co-owner counts as an owner who can act', R, "!this.fleets[f].owners.some((o) => o !== u && this.enabled(o))", "!this.fleets[f].owners.some((o) => o !== u)"),
  M('g9', 'the account itself counts as another owner', R, "!this.fleets[f].owners.some((o) => o !== u && this.enabled(o))", "!this.fleets[f].owners.some((o) => this.enabled(o))"),
  M('g10', 'a device is assigned to whoever it names or no one', R, "this.devices[d].assigned === u)", "this.devices[d].assigned !== null)"),
  M('g11', 'the session of a disabled account is a session', R, "session(actor) { return this.enabled(actor) ? actor : null; }", "session(actor) { return this.users[actor] ? actor : null; }"),
  M('g12', 'every session is the session of an account', R, "session(actor) { return this.enabled(actor) ? actor : null; }", "session(actor) { return actor ?? null; }"),
  M('g13', 'any account passes the gate', R, "    if (!this.isAdmin(actor)) return this.fail('forbidden');\n    return null;", "    return null;"),
  M('g14', 'the gate answers not found', R, "if (!this.isAdmin(actor)) return this.fail('forbidden');", "if (!this.isAdmin(actor)) return this.fail('not_found');"),
  M('g15', 'the gate answers unauthenticated to a non-admin', R, "if (!this.isAdmin(actor)) return this.fail('forbidden');", "if (!this.isAdmin(actor)) return this.fail('unauthenticated');"),
  M('g16', 'the gate lets a fleet owner through', R, "    if (!this.isAdmin(actor)) return this.fail('forbidden');", "    if (!this.isAdmin(actor) && this.ownedFleets(actor).length === 0) return this.fail('forbidden');"),
  M('g17', 'a key is for every account', R, "const seen = this.idem.get(`${actor}|${key}`);", "const seen = this.idem.get(`${key}`);"),
  M('g18', 'a replay is given whatever the request', R, "return seen.fingerprint === fingerprint ? clone(seen.response) : this.fail('idempotency_conflict');", "return clone(seen.response);"),
  M('g19', 'a replay of another request is not a conflict', R, "return seen.fingerprint === fingerprint ? clone(seen.response) : this.fail('idempotency_conflict');", "return seen.fingerprint === fingerprint ? clone(seen.response) : null;"),
  M('g20', 'a replay shares the stored answer', R, "return seen.fingerprint === fingerprint ? clone(seen.response) : this.fail('idempotency_conflict');", "return seen.fingerprint === fingerprint ? seen.response : this.fail('idempotency_conflict');"),
  M('g21', 'a remembered answer is shared with its caller', R, "remember(actor, key, fingerprint, response) { this.idem.set(`${actor}|${key}`, { fingerprint, response: clone(response) }); return response; }", "remember(actor, key, fingerprint, response) { this.idem.set(`${actor}|${key}`, { fingerprint, response }); return response; }"),
  M('g22', 'a key is remembered for every account', R, "this.idem.set(`${actor}|${key}`, { fingerprint,", "this.idem.set(`${key}`, { fingerprint,"),
  M('g23', 'an audit entry is stamped with no time', R, "const entry = { id: `aud-${++this.counters.aud}`, at: this.now,", "const entry = { id: `aud-${++this.counters.aud}`, at: 0,"),
  M('g24', 'audit ids do not rise', R, "id: `aud-${++this.counters.aud}`,", "id: `aud-${this.counters.aud}`,"),
  M('g25', 'an audit entry names no actor', R, "actor_id: actor, action, scope,", "actor_id: 'x', action, scope,"),
  M('g26', 'the extra ids of an audit entry are dropped', R, "request_id: `req-${++this.counters.req}`, ...extra };", "request_id: `req-${++this.counters.req}` };"),
  M('g27', 'an event has a clock of 0', R, "lamport: seq, ...(data", "lamport: 0, ...(data"),
  M('g28', 'an event has the same sequence as the last', R, "const seq = ++this.seq;", "const seq = this.seq;"),
  M('g31', 'an event\'s id is not its origin and sequence', R, "id: `${this.instance}:${seq}`,", "id: `${this.instance}:${seq + 1}`,"),
  M('g39', 'an id of a request may be a property of every object', R, "const has = (object, id) => Object.hasOwn(object, id);", "const has = (object, id) => id in object;"),
  M('d2', 'a prototype name is an action', R, "!has(ACTIONS, body.action)", "!(body.action in ACTIONS)"),
  M('g29', 'an event is of another deployment', R, "deployment_id: this.id, origin: this.instance,", "deployment_id: 'x', origin: this.instance,"),
  M('g30', 'an event has no data', R, "...(data ? { data } : {}) });", "});"),
  M('g32', 'the role of an administrator is not carried', R, "if (this.isAdmin(u)) roles.push('instance_admin');", "if (false) roles.push('instance_admin');"),
  M('g33', 'the role of an owner is not carried', R, "if (this.ownedFleets(u).length > 0) roles.push('fleet_owner');", "if (false) roles.push('fleet_owner');"),
  M('g34', 'the role of a device user needs a device', R, "if (this.assignedDevices(u).length > 0 || Object.values(this.fleets).some((f) => f.members.includes(u))) roles.push('device_user');", "if (this.assignedDevices(u).length > 0) roles.push('device_user');"),
  M('g35', 'the role of a device user needs a membership', R, "if (this.assignedDevices(u).length > 0 || Object.values(this.fleets).some((f) => f.members.includes(u))) roles.push('device_user');", "if (Object.values(this.fleets).some((f) => f.members.includes(u))) roles.push('device_user');"),
  M('g36', 'a role change is not an event', R, "emitUser(u) { this.emit('user', u, 'put', { roles: this.rolesOf(u) }); }", "emitUser(u) { }"),
  M('g37', 'an id that is made may be one the world has', R, "do id = this.next(kind); while (has(taken, id));", "id = this.next(kind);"),
  M('g38', 'a list is not in order', R, "const sorted = (list) => [...list].sort();", "const sorted = (list) => [...list];"),

  // the views
  M('v1', 'an account is never shown disabled', R, "state: u.disabled === true ? 'disabled' : 'active',", "state: 'active',"),
  M('v2', 'an account shows its role wrongly', R, "instance_admin: u.admin === true,", "instance_admin: u.admin !== false,"),
  M('v3', 'an account shows no fleets', R, "owned_fleets: sorted(this.ownedFleets(id)),", "owned_fleets: [],"),
  M('v4', 'an account shows no devices', R, "assigned_devices: this.assignedDevices(id).length,", "assigned_devices: 0,"),
  M('v5', 'a disabled account shows no purge time', R, "...(u.disabled === true ? { disabled_at: u.disabled_at, purge_at: u.purge_at } : {}),", ""),
  M('v6', 'an active account shows a purge time', R, "...(u.disabled === true ? { disabled_at: u.disabled_at, purge_at: u.purge_at } : {}),", "disabled_at: u.disabled_at, purge_at: u.purge_at,"),
  M('v7', 'an account shows no login address', R, "id, address: u.address, state:", "id, state:"),
  M('v8', 'the fleet view shows the sharing state raw', R, "'sharing.observations': f.sharing_observations === true };", "'sharing.observations': f.sharing_observations };"),
  M('v9', 'the fleet view shares the list of owners', R, "'fleet.owners': [...f.owners],", "'fleet.owners': f.owners,"),
  M('v10', 'a fleet view shows no id', R, "return { id, ...Object.fromEntries(ADMIN_FLEET_READ", "return { ...Object.fromEntries(ADMIN_FLEET_READ"),
  { id: 'v11', description: 'a fleet view shows every field of its source, and its source has the members', file: R, edits: [["const source = { 'fleet.name': f.name,", "const source = { members: f.members, 'fleet.name': f.name,"], ['ADMIN_FLEET_READ.map((k) => [FLEET_FIELD[k], source[k]])', 'Object.keys(source).map((k) => [FLEET_FIELD[k] ?? k, source[k]])']] },
  M('v13', 'a source is inactive only when paused', R, "if (s.state !== 'active') return 'inactive';", "if (s.state === 'paused') return 'inactive';"),
  M('v14', 'a source never seen is stale', R, "if (s.last_seen_at === null) return 'unknown';", "if (s.last_seen_at === null) return 'stale';"),
  M('v15', 'a source is stale at 3600 seconds', R, "return this.now - s.last_seen_at > SOURCE_STALE_AFTER_S ? 'stale' : 'ok';", "return this.now - s.last_seen_at >= SOURCE_STALE_AFTER_S ? 'stale' : 'ok';"),
  M('v16', 'a source is never stale', R, "return this.now - s.last_seen_at > SOURCE_STALE_AFTER_S ? 'stale' : 'ok';", "return 'ok';"),
  M('v17', 'a source shows its contact always', R, "...(s.contact !== undefined ? { contact: s.contact } : {}),", "contact: s.contact,"),
  M('v18', 'a source shows no contact', R, "...(s.contact !== undefined ? { contact: s.contact } : {}),", ""),
  M('v19', 'a retired source shows no marker', R, "...(s.state === 'retired' ? { marker_kept_until: s.marker_kept_until } : {}),", ""),
  M('v20', 'a source always shows a marker', R, "...(s.state === 'retired' ? { marker_kept_until: s.marker_kept_until } : {}),", "marker_kept_until: s.marker_kept_until,"),
  M('v21', 'a node that is unreachable is not down', R, "if (n.connectivity === 'unreachable') return 'down';", "if (n.connectivity === 'unreachable') return 'stale';"),
  M('v22', 'a node of unknown connectivity is not unknown', R, "if (n.connectivity === 'unknown' || n.last_report_at === null) return 'unknown';", "if (n.last_report_at === null) return 'unknown';"),
  M('v23', 'a node that never reported is ok', R, "if (n.connectivity === 'unknown' || n.last_report_at === null) return 'unknown';", "if (n.connectivity === 'unknown') return 'unknown';"),
  M('v24', 'a node is stale at 900 seconds', R, "return this.now - n.last_report_at > NODE_STALE_AFTER_S ? 'stale' : 'ok';", "return this.now - n.last_report_at >= NODE_STALE_AFTER_S ? 'stale' : 'ok';"),
  M('v25', 'a node is never stale', R, "return this.now - n.last_report_at > NODE_STALE_AFTER_S ? 'stale' : 'ok';", "return 'ok';"),
  M('v26', 'a node shows how many fleets it serves wrongly', R, "serves_count: n.serves.length,", "serves_count: 0,"),
  M('v27', 'a node shows the fleets it serves', R, "serves_count: n.serves.length,", "serves_count: n.serves.length, serves: n.serves,"),
  M('v28', 'only a broker holds a credential', R, "...(CREDENTIAL_KINDS.includes(n.kind) ? {", "...(n.kind === 'broker' ? {"),
  M('v29', 'every node holds a credential', R, "...(CREDENTIAL_KINDS.includes(n.kind) ? {", "...(true ? {"),
  M('v30', 'a credential is always set', R, "state: n.credential_set === true ? 'set' : 'unset',", "state: 'set',"),
  M('v31', 'a credential is always unset', R, "state: n.credential_set === true ? 'set' : 'unset',", "state: 'unset',"),
  M('v32', 'a credential shows no rotation time', R, "...(n.rotated_at === null || n.rotated_at === undefined ? {} : { rotated_at: n.rotated_at })", ""),
  M('v33', 'a credential never rotated shows a time', R, "...(n.rotated_at === null || n.rotated_at === undefined ? {} : { rotated_at: n.rotated_at })", "rotated_at: n.rotated_at"),
  M('v34', 'a node shows no last action', R, "...(n.last_action ? { last_action: { ...n.last_action } } : {}),", ""),
  M('v35', 'a node shares its last action', R, "...(n.last_action ? { last_action: { ...n.last_action } } : {}),", "...(n.last_action ? { last_action: n.last_action } : {}),"),
  M('v36', 'the effective retention is the longer', R, "return Math.min(configured, RETENTION_MAX_DAYS);", "return Math.max(configured, RETENTION_MAX_DAYS);"),
  M('v37', 'the effective retention is the configured one', R, "return Math.min(configured, RETENTION_MAX_DAYS);", "return configured;"),
  M('v38', 'the capabilities show the caller wrongly', R, "caller: { user_id: actor },", "caller: { user_id: 'x' },"),
  M('v39', 'the capabilities omit the destructive flag', R, "({ action, target: a.target, destructive: a.destructive, ...(a.target", "({ action, target: a.target, destructive: false, ...(a.target"),
  M('v40', 'the capabilities limits are wrong', R, "limits: { preview_ttl_s: PREVIEW_TTL_S, page_default: PAGE_DEFAULT, page_max: PAGE_MAX },", "limits: { preview_ttl_s: PREVIEW_TTL_S, page_default: PAGE_MAX, page_max: PAGE_DEFAULT },"),
  M('v41', 'the capabilities name the wrong contract', R, "contract: `mecon-admin-api/${CONTRACT_VERSION}`, caller", "contract: `mecon-admin-api/0`, caller"),
  M('v42', 'a missing account is an empty answer', R, "if (!has(this.users, id)) return this.fail('not_found');\n    return this.ok(200, this.accountView(id));", "return this.ok(200, this.users[id] ? this.accountView(id) : {});"),
  M('v43b', 'a property of every object is a fleet', R, "if (!has(this.fleets, id)) return this.fail('not_found');", "if (!this.fleets[id]) return this.fail('not_found');"),
  M('v43c', 'a property of every object is a node', R, "if (!has(this.nodes, id)) return this.fail('not_found');", "if (!this.nodes[id]) return this.fail('not_found');"),
  M('v43', 'the backup due time ignores the interval', R, "next_due_at: b.enabled ? b.last_run_at + b.interval_hours * 3600 : null,", "next_due_at: b.enabled ? b.last_run_at + b.interval_hours : null,"),
  M('v44', 'the backup is always due', R, "next_due_at: b.enabled ? b.last_run_at + b.interval_hours * 3600 : null,", "next_due_at: b.last_run_at + b.interval_hours * 3600,"),
  M('v45', 'the off-host credential is always set', R, "offhost_credential: { state: b.offhost_set ? 'set' : 'unset' },", "offhost_credential: { state: 'set' },"),
  M('v46', 'the off-host credential is shown', R, "offhost_credential: { state: b.offhost_set ? 'set' : 'unset' },", "offhost_credential: { state: b.offhost_set ? 'set' : 'unset', value: this.secrets['backup.offhost_credential'] },"),
  M('v47', 'the backup shows the wrong running state', R, "last_result: b.last_result, running: b.running,", "last_result: b.last_result, running: false,"),
  M('v48', 'the retention shows the wrong periods', R, "disabled_account_days: DISABLED_ACCOUNT_DAYS, marker_days: MARKER_DAYS, max_days: RETENTION_MAX_DAYS,", "disabled_account_days: MARKER_DAYS + 1, marker_days: MARKER_DAYS, max_days: RETENTION_MAX_DAYS,"),
  M('v49', 'the coverage retention shows the observations', R, "coverage_days: { configured: r.coverage_days, effective: this.effectiveDays(r.coverage_days) },", "coverage_days: { configured: r.observations_days, effective: this.effectiveDays(r.observations_days) },"),
  M('v50', 'the retention shows no effective value for observations', R, "observations_days: { configured: r.observations_days, effective: this.effectiveDays(r.observations_days) },", "observations_days: { configured: r.observations_days, effective: r.observations_days },"),

  // the status
  M('s1', 'a peer with no peers has an age', R, "const age = p.alone === true ? 0 : this.now - p.last_converged_at;", "const age = this.now - p.last_converged_at;"),
  M('s2', 'a peer is isolated at 3600 seconds', R, "const isolated = !retired && age > ISOLATED_AFTER_S;", "const isolated = !retired && age >= ISOLATED_AFTER_S;"),
  M('s3', 'a retired peer is isolated', R, "const isolated = !retired && age > ISOLATED_AFTER_S;", "const isolated = age > ISOLATED_AFTER_S;"),
  M('s4', 'a peer is never isolated', R, "const isolated = !retired && age > ISOLATED_AFTER_S;", "const isolated = false;"),
  M('s5', 'a retired peer that holds events is wiped when it was wiped', R, "const localData = !retired ? 'present' : p.unreplicated_events > 0 ? 'kept' : p.wiped === true ? 'wiped' : 'awaiting_wipe';", "const localData = !retired ? 'present' : p.wiped === true ? 'wiped' : p.unreplicated_events > 0 ? 'kept' : 'awaiting_wipe';"),
  M('s6', 'a retired peer is never wiped', R, "const localData = !retired ? 'present' : p.unreplicated_events > 0 ? 'kept' : p.wiped === true ? 'wiped' : 'awaiting_wipe';", "const localData = !retired ? 'present' : p.unreplicated_events > 0 ? 'kept' : 'awaiting_wipe';"),
  M('s7', 'a retired peer is always wiped', R, "const localData = !retired ? 'present' : p.unreplicated_events > 0 ? 'kept' : p.wiped === true ? 'wiped' : 'awaiting_wipe';", "const localData = !retired ? 'present' : p.unreplicated_events > 0 ? 'kept' : 'wiped';"),
  M('s8', 'a peer that is not retired is wiped', R, "const localData = !retired ? 'present' :", "const localData = "),
  M('s9', 'a retired peer holds no events', R, "p.unreplicated_events > 0 ? 'kept'", "p.unreplicated_events > 100 ? 'kept'"),
  M('s10', 'a peer that returned is not exported by hand', R, "owner_action: localData === 'kept' ? 'export_by_hand' : null,", "owner_action: null,"),
  M('s11', 'every peer is exported by hand', R, "owner_action: localData === 'kept' ? 'export_by_hand' : null,", "owner_action: localData !== 'present' ? 'export_by_hand' : null,"),
  M('s12', 'an isolated peer issues grants', R, "issues_grants: p.state === 'active' && !isolated,", "issues_grants: p.state === 'active',"),
  M('s13', 'a retiring peer issues grants', R, "issues_grants: p.state === 'active' && !isolated,", "issues_grants: p.state !== 'retired' && !isolated,"),
  M('s14', 'an isolated peer refuses ingestion', R, "accepts_ingestion: !retired,", "accepts_ingestion: !retired && !isolated,"),
  M('s15', 'a retired peer accepts ingestion', R, "accepts_ingestion: !retired,", "accepts_ingestion: true,"),
  M('s16', 'a peer with no peers shows a convergence time', R, "last_converged_at: p.alone === true ? null : p.last_converged_at,", "last_converged_at: p.last_converged_at,"),
  M('s17', 'a peer does not say whether it is this one', R, "self: id === this.instance,", "self: false,"),
  M('s18', 'the isolation bound is not shown', R, "isolated_after_s: ISOLATED_AFTER_S, peers:", "isolated_after_s: 1, peers:"),
  M('s19', 'the broker status lists every node', R, "this.nodes[id].kind === 'broker')).map", "true)).map"),
  M('s20', 'the broker status shows the wrong role', R, "role: n.role, connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at, devices: { ...n.devices } };", "role: 'primary', connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at, devices: { ...n.devices } };"),
  M('s21', 'the broker status shares the device counts', R, "devices: { ...n.devices } };", "devices: n.devices };"),
  M('s22', 'the Proxy status lists every node', R, "this.nodes[id].kind === 'proxy')).map", "true)).map"),
  M('s23', 'the Proxy status shows the wrong tunnel', R, "tunnel: n.tunnel, routes: n.routes };", "tunnel: 'registered', routes: n.routes };"),
  M('s24', 'the Proxy status shows no routes', R, "tunnel: n.tunnel, routes: n.routes };", "tunnel: n.tunnel, routes: 0 };"),
  M('s25', 'the Proxy status shows the health of another node', R, "return { id, label: n.label, connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at, tunnel:", "return { id, label: n.label, connectivity: n.connectivity, health: 'ok', last_report_at: n.last_report_at, tunnel:"),
  M('s26', 'the broker status shows the health of another node', R, "return { id, label: n.label, role: n.role, connectivity: n.connectivity, health: this.nodeHealth(n),", "return { id, label: n.label, role: n.role, connectivity: n.connectivity, health: 'ok',"),

  // the audit
  M('a1', 'the cursor is not read', R, "const from = after === undefined ? 0 : Number(after.replace('aud-', ''));", "const from = 0;"),
  M('a2', 'the cursor includes its own entry', R, "Number(e.id.replace('aud-', '')) > from", "Number(e.id.replace('aud-', '')) >= from"),
  M('a3', 'a page is one entry too long', R, "const page = rest.slice(0, size);", "const page = rest.slice(0, size + 1);"),
  M('a4', 'a page ignores the limit', R, "const size = limit ?? PAGE_DEFAULT;", "const size = PAGE_DEFAULT;"),
  M('a5', 'the next cursor is of a full page', R, "next_after: rest.length > size ? page[page.length - 1].id : null", "next_after: rest.length >= size ? page[page.length - 1].id : null"),
  M('a6', 'there is never a next page', R, "next_after: rest.length > size ? page[page.length - 1].id : null", "next_after: null"),
  M('a7', 'the next cursor names the first entry', R, "page[page.length - 1].id : null", "page[0].id : null"),
  M('a8', 'a limit of 0 is accepted', R, "limit < 1 || limit > PAGE_MAX", "limit < 0 || limit > PAGE_MAX"),
  M('a9', 'a limit of 101 is accepted', R, "limit < 1 || limit > PAGE_MAX", "limit < 1 || limit > PAGE_MAX + 1"),
  M('a10', 'a fractional limit is accepted', R, "!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX", "limit < 1 || limit > PAGE_MAX"),
  M('a11', 'a cursor may end in anything', R, "!/^aud-[0-9]+$/.test(after)", "!/^aud-[0-9]+/.test(after)"),
  M('a12', 'a cursor may begin with anything', R, "!/^aud-[0-9]+$/.test(after)", "!/aud-[0-9]+$/.test(after)"),
  M('a13', 'an entry is shared with its reader', R, "return this.ok(200, { entries: page.map((e) => ({ ...e })),", "return this.ok(200, { entries: page,"),

  // creation
  M('c1', 'a fleet name of 64 characters is refused', R, "const validName = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max;", "const validName = (v, max) => typeof v === 'string' && v.length >= 1 && v.length < max;"),
  M('c2', 'an empty fleet name is accepted', R, "const validName = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max;", "const validName = (v, max) => typeof v === 'string' && v.length >= 0 && v.length <= max;"),
  M('c3', 'a name that is not a string is accepted', R, "const validName = (v, max) => typeof v === 'string' &&", "const validName = (v, max) => true &&"),
  M('c4', 'an administrator makes a fleet for themselves among others', R, "Object.keys(this.users).filter((u) => this.enabled(u)).length !== 1", "Object.keys(this.users).filter((u) => this.enabled(u)).length < 1"),
  M('c5', 'an administrator makes a fleet for themselves with one other', R, "Object.keys(this.users).filter((u) => this.enabled(u)).length !== 1", "Object.keys(this.users).filter((u) => this.enabled(u)).length > 2"),
  M('c6', 'a disabled account counts as enabled when a fleet is made for oneself', R, "Object.keys(this.users).filter((u) => this.enabled(u)).length !== 1", "Object.keys(this.users).length !== 1"),
  M('c7', 'a self grant is refused for any owner', R, "if (body.owner_id === actor && Object.keys", "if (Object.keys"),
  M('c8', 'a fleet is made with the administrator as owner', R, "owners: [body.owner_id], members: [], sharing_observations: false };", "owners: [actor], members: [], sharing_observations: false };"),
  M('c9', 'a fleet starts shared', R, "owners: [body.owner_id], members: [], sharing_observations: false };", "owners: [body.owner_id], members: [], sharing_observations: true };"),
  M('c10', 'a fleet makes no membership event', R, "this.emit('membership', `${id}:${body.owner_id}`, 'put', { fleet_id: id, user_id: body.owner_id, role: 'owner' });", ""),
  M('c11', 'a fleet makes no name event', R, "this.emit('setting', `fleet/${id}/fleet.name`, 'put', { scope: 'fleet', subject_id: id, key: 'fleet.name', value: body.name });", ""),
  M('c12', 'a fleet makes no role event', R, "    this.emitUser(body.owner_id);\n    this.writeAudit(actor, 'fleet_created'", "    this.writeAudit(actor, 'fleet_created'"),
  M('c13', 'a fleet audit entry names no owner', R, "this.writeAudit(actor, 'fleet_created', 'fleet', id, { target_id: body.owner_id });", "this.writeAudit(actor, 'fleet_created', 'fleet', id);"),
  M('c14', 'a fleet audit entry is of the wrong scope', R, "this.writeAudit(actor, 'fleet_created', 'fleet', id,", "this.writeAudit(actor, 'fleet_created', 'account', id,"),
  M('c15', 'a fleet does not raise the revision', R, "this.writeAudit(actor, 'fleet_created', 'fleet', id, { target_id: body.owner_id });\n    this.rev++;", "this.writeAudit(actor, 'fleet_created', 'fleet', id, { target_id: body.owner_id });"),
  M('c16', 'a fleet answers 200', R, "this.ok(201, this.fleetView(id)));", "this.ok(200, this.fleetView(id)));"),
  M('c17', 'a fleet is not remembered', R, "return this.remember(actor, key, canon({ op: 'createFleet', body }), this.ok(201, this.fleetView(id)));", "return this.ok(201, this.fleetView(id));"),
  M('c18', 'a fleet\'s fingerprint is not its request', R, "const seen = this.replay(actor, key, canon({ op: 'createFleet', body }));", "const seen = this.replay(actor, key, canon({ op: 'createFleet' }));"),
  M('c19', 'a source answers 200', R, "this.ok(201, this.sourceView(id)));", "this.ok(200, this.sourceView(id)));"),
  M('c20', 'a source is not remembered', R, "return this.remember(actor, key, canon({ op: 'createSource', body }), this.ok(201, this.sourceView(id)));", "return this.ok(201, this.sourceView(id));"),
  M('c21', 'a source\'s fingerprint is not its request', R, "const seen = this.replay(actor, key, canon({ op: 'createSource', body }));", "const seen = this.replay(actor, key, canon({ op: 'createSource' }));"),
  M('c22', 'a contact is kept without the opt-in', R, "const keep = body.contact_opt_in === true && body.contact !== undefined;", "const keep = body.contact !== undefined;"),
  M('c23', 'a contact is kept when the opt-in is not true', R, "const keep = body.contact_opt_in === true && body.contact !== undefined;", "const keep = body.contact_opt_in !== false && body.contact !== undefined;"),
  M('c24', 'a contact is never kept', R, "const keep = body.contact_opt_in === true && body.contact !== undefined;", "const keep = false;"),
  M('c25', 'a source starts paused', R, "{ name: body.name, state: 'active', last_seen_at: null,", "{ name: body.name, state: 'paused', last_seen_at: null,"),
  M('c26', 'a source starts as seen', R, "{ name: body.name, state: 'active', last_seen_at: null,", "{ name: body.name, state: 'active', last_seen_at: this.now,"),
  M('c27', 'a source makes no entry', R, "this.writeAudit(actor, 'source_created', 'source', id);\n    this.rev++;", "this.rev++;"),
  M('c28', 'a source does not raise the revision', R, "this.writeAudit(actor, 'source_created', 'source', id);\n    this.rev++;", "this.writeAudit(actor, 'source_created', 'source', id);"),
  M('c29', 'a source name is unique only among active sources', R, "Object.values(this.sources).some((s) => s.name === body.name)", "Object.values(this.sources).some((s) => s.name === body.name && s.state === 'active')"),
  M('c30', 'an opt-in that is not a boolean is accepted', R, "typeof body.contact_opt_in !== 'boolean'", "false"),
  M('c31', 'an opted-in contact is not checked', R, "if (keep && !validName(body.contact, CONTACT_MAX))", "if (false)"),
  M('c33', 'a fleet name is not checked', R, "if (!validName(body.name, NAME_MAX)) return this.fail('invalid_value');\n    if (!this.enabled(body.owner_id))", "if (!this.enabled(body.owner_id))"),
  M('c34', 'a source name is not checked', R, "if (!validName(body.name, NAME_MAX)) return this.fail('invalid_value');\n    if (body.contact_opt_in !== undefined", "if (body.contact_opt_in !== undefined"),
  M('c32', 'the opt-in is checked when absent', R, "if (body.contact_opt_in !== undefined && typeof body.contact_opt_in !== 'boolean')", "if (typeof body.contact_opt_in !== 'boolean')"),

  // actions
  M('p1', 'an account may be disabled by itself', R, "if (target === actor) return { err: this.fail('self_target') };", ""),
  M('p3', 'the effects of a disable omit the devices', R, "devices_unassigned: this.assignedDevices(target), retention_days", "devices_unassigned: [], retention_days"),
  M('p4', 'the effects of a disable say no session ends', R, "sessions_revoked: true, devices_unassigned", "sessions_revoked: false, devices_unassigned"),
  M('p5', 'the effects of a disable give another retention', R, "retention_days: DISABLED_ACCOUNT_DAYS } };", "retention_days: DISABLED_ACCOUNT_DAYS + 1 } };"),
  M('p6', 'an account is enabled after its retention', R, "if (this.now >= u.purge_at) return { err: this.fail('retention_ended') };", "if (this.now > u.purge_at) return { err: this.fail('retention_ended') };"),
  M('p7', 'an account is enabled a second early', R, "if (this.now >= u.purge_at) return { err: this.fail('retention_ended') };", "if (this.now + 1 >= u.purge_at) return { err: this.fail('retention_ended') };"),
  M('p8', 'the role is granted to an administrator', R, "if (u.disabled === true || u.admin === true) return { err: this.fail('invalid_state') };", "if (u.disabled === true) return { err: this.fail('invalid_state') };"),
  M('p9', 'the role is granted to a disabled account', R, "if (u.disabled === true || u.admin === true) return { err: this.fail('invalid_state') };", "if (u.admin === true) return { err: this.fail('invalid_state') };"),
  M('p10', 'the effects of a grant say the role is lost', R, "return { effects: { admin_after: true } };", "return { effects: { admin_after: false } };"),
  M('p11', 'the effects of a revoke say the role is kept', R, "return { effects: { admin_after: false } };", "return { effects: { admin_after: true } };"),
  M('p12', 'the last administrator counts the target', R, "if (this.enabledAdmins().filter((x) => x !== target).length < 1)", "if (this.enabledAdmins().length < 1)"),
  M('p13', 'two administrators are needed to revoke one', R, "if (this.enabledAdmins().filter((x) => x !== target).length < 1)", "if (this.enabledAdmins().filter((x) => x !== target).length < 2)"),
  M('p14', 'a source is paused from any state', R, "if (action === 'source.pause' && s.state !== 'active') return { err: this.fail('invalid_state') };", "if (action === 'source.pause' && s.state === 'retired') return { err: this.fail('invalid_state') };"),
  M('p15', 'a source is resumed from any state', R, "if (action === 'source.resume' && s.state !== 'paused') return { err: this.fail('invalid_state') };", "if (action === 'source.resume' && s.state === 'active') return { err: this.fail('invalid_state') };"),
  M('p16', 'the marker is kept for the configured retention', R, "marker_kept_days: this.effectiveDays(this.retention.coverage_days) + MARKER_DAYS,", "marker_kept_days: this.retention.coverage_days + MARKER_DAYS,"),
  M('p17', 'the marker is kept for the observation retention', R, "marker_kept_days: this.effectiveDays(this.retention.coverage_days) + MARKER_DAYS,", "marker_kept_days: this.effectiveDays(this.retention.observations_days) + MARKER_DAYS,"),
  M('p18', 'the marker is kept for the retention only', R, "marker_kept_days: this.effectiveDays(this.retention.coverage_days) + MARKER_DAYS,", "marker_kept_days: this.effectiveDays(this.retention.coverage_days),"),
  M('p19', 'a retirement says a fleet\'s sharing changes', R, "fleet_sharing_changed: false } };", "fleet_sharing_changed: true } };"),
  M('p20', 'a Backend instance is removed by the kind check', R, "if (action === 'node.remove' && n.kind === 'backend') return { err: this.fail('use_peer_retirement') };", ""),
  M('p21', 'a kind that does not fit is not refused', R, "if (!NODE_ACTION_KINDS[action].includes(n.kind)) return { err: this.fail('action_not_applicable') };", ""),
  M('p22', 'a node out of service is drained', R, "if (n.admin_state !== 'in_service') return { err: this.fail('invalid_state') };", ""),
  M('p23', 'the last backend is counted with the one being drained', R, "this.nodes[id].admin_state === 'in_service'); }", "true); }"),
  M('p24', 'the last backend check counts every node', R, "id !== except && this.nodes[id].kind === 'backend' &&", "id !== except &&"),
  M('p25', 'the last backend check counts the node itself', R, "id !== except && this.nodes[id].kind === 'backend'", "this.nodes[id].kind === 'backend'"),
  M('p26', 'the last backend check applies to every kind', R, "if (n.kind === 'backend' && this.inServiceBackends(target).length === 0)", "if (this.inServiceBackends(target).length === 0)"),
  M('p27', 'the last backend check counts health', R, "this.nodes[id].kind === 'backend' && this.nodes[id].admin_state === 'in_service');", "this.nodes[id].kind === 'backend' && this.nodes[id].admin_state === 'in_service' && this.nodes[id].connectivity === 'connected');"),
  M('p28', 'a node is resumed from service', R, "if (action === 'node.resume' && n.admin_state !== 'draining')", "if (action === 'node.resume' && false)"),
  M('p29', 'a restart needs no connection', R, "if ((action === 'node.restart' || action === 'node.rotate_credential') && n.connectivity !== 'connected')", "if (action === 'node.rotate_credential' && n.connectivity !== 'connected')"),
  M('p30', 'a rotation needs no connection', R, "if ((action === 'node.restart' || action === 'node.rotate_credential') && n.connectivity !== 'connected')", "if (action === 'node.restart' && n.connectivity !== 'connected')"),
  M('p31', 'a restart needs a node that is not unreachable', R, "n.connectivity !== 'connected') return { err: this.fail('node_unreachable') };", "n.connectivity === 'unreachable') return { err: this.fail('node_unreachable') };"),
  M('p32', 'a node that is connected may be removed', R, "if (action === 'node.remove' && n.admin_state !== 'draining' && n.connectivity === 'connected')", "if (action === 'node.remove' && n.connectivity === 'connected')"),
  M('p33', 'a node that is draining may not be removed', R, "if (action === 'node.remove' && n.admin_state !== 'draining' && n.connectivity === 'connected')", "if (action === 'node.remove' && n.connectivity === 'connected' && false)"),
  M('p34', 'a node that is not connected is refused removal', R, "if (action === 'node.remove' && n.admin_state !== 'draining' && n.connectivity === 'connected')", "if (action === 'node.remove' && n.admin_state !== 'draining')"),
  M('p35', 'the effects of a restart say nothing is interrupted', R, "{ interrupts: true } :", "{ interrupts: false } :"),
  M('p36', 'the effects of a rotation say the credential stays valid', R, "{ invalidates_credential: true } :", "{ invalidates_credential: false } :"),
  M('p37', 'the effects of a removal say nothing is unregistered', R, "{ unregisters: true } : {} };", "{ unregisters: false } : {} };"),
  M('p38', 'a backup runs twice', R, "if (this.backup.running === true) return { err: this.fail('backup_running') };", ""),
  M('p39', 'an action on a missing target is not found', R, "if (!this.exists(a.target, target)) return { err: this.fail('not_found') };", ""),
  M('p40', 'any id is the Deployment', R, "    return id === this.id;", "    return true;"),
  M('p41', 'an account is a source', R, "if (kind === 'source') return has(this.sources, id);", "if (kind === 'source') return has(this.sources, id) || has(this.users, id);"),
  M('p41b', 'a property of every object is a source', R, "if (kind === 'source') return has(this.sources, id);", "if (kind === 'source') return this.sources[id] !== undefined;"),
  M('p41c', 'a property of every object is an account', R, "if (kind === 'account') return has(this.users, id);", "if (kind === 'account') return this.users[id] !== undefined;"),
  M('p41d', 'a property of every object is a node to act on', R, "if (kind === 'node') return has(this.nodes, id);", "if (kind === 'node') return this.nodes[id] !== undefined;"),
  M('p42', 'a source is a node', R, "if (kind === 'node') return has(this.nodes, id);", "if (kind === 'node') return has(this.nodes, id) || has(this.sources, id);"),
  M('p43', 'an action on an account that is not enabled is checked wrongly', R, "if (u.disabled === true) return { err: this.fail('invalid_state') };\n        if (this.soleOwned", "if (this.soleOwned"),

  // execute
  M('x1', 'a disable does not disable', R, "        u.disabled = true;\n        u.disabled_at = this.now;", "        u.disabled_at = this.now;"),
  M('x2', 'a disable sets no time', R, "u.disabled_at = this.now;", "u.disabled_at = 0;"),
  M('x3', 'a disable keeps the data for the wrong time', R, "u.purge_at = this.now + DISABLED_ACCOUNT_DAYS * DAY_S;", "u.purge_at = this.now + DISABLED_ACCOUNT_DAYS;"),
  M('x4', 'a disable makes no revocation', R, "u.revocation_id = this.next('revocation');\n        this.emit('revocation', u.revocation_id, 'put', { target_kind: 'user', target_id: target, reason: 'disabled' });", "u.revocation_id = this.next('revocation');"),
  M('x5', 'a revocation names no account', R, "{ target_kind: 'user', target_id: target, reason: 'disabled' }", "{ target_kind: 'user', target_id: 'x', reason: 'disabled' }"),
  M('x6', 'a disable keeps the devices assigned', R, "          this.devices[d].assigned = null;\n", ""),
  M('x7', 'a disable makes no assignment event', R, "          this.emit('assignment', d, 'put', { device_id: d, fleet_id: this.devices[d].fleet, user_id: null });\n", ""),
  M('x8', 'an assignment event names the wrong fleet', R, "fleet_id: this.devices[d].fleet, user_id: null }", "fleet_id: 'x', user_id: null }"),
  M('x9', 'an enable makes no lift', R, "        this.emit('lift', `lift-${u.revocation_id}`, 'put', { revocation_id: u.revocation_id });\n", ""),
  M('x10', 'an enable lifts another revocation', R, "{ revocation_id: u.revocation_id });\n        u.disabled = false;", "{ revocation_id: 'x' });\n        u.disabled = false;"),
  M('x11', 'an enable leaves the account disabled', R, "        u.disabled = false;\n", ""),
  M('x12', 'an enable keeps the time of deletion', R, "        delete u.purge_at;\n", ""),
  M('x13', 'an enable keeps the time of disabling', R, "        delete u.disabled_at;\n", ""),
  M('x14', 'an enable keeps the revocation', R, "        delete u.revocation_id;\n", ""),
  M('x15', 'a grant revokes', R, "u.admin = action === 'account.grant_admin';", "u.admin = action === 'account.revoke_admin';"),
  M('x16', 'a role change is not an event', R, "u.admin = action === 'account.grant_admin';\n        this.emitUser(target);", "u.admin = action === 'account.grant_admin';"),
  M('x17', 'a pause is a resume', R, "s.state = action === 'source.pause' ? 'paused' : action === 'source.resume' ? 'active' : 'retired';", "s.state = action === 'source.pause' ? 'active' : action === 'source.resume' ? 'paused' : 'retired';"),
  M('x18', 'a retirement is not final', R, "action === 'source.resume' ? 'active' : 'retired';", "action === 'source.resume' ? 'active' : 'paused';"),
  M('x19', 'a retirement sets no marker', R, "if (action === 'source.retire') s.marker_kept_until =", "if (false) s.marker_kept_until ="),
  M('x20', 'a marker is kept for the wrong time', R, "s.marker_kept_until = this.now + (this.effectiveDays(this.retention.coverage_days) + MARKER_DAYS) * DAY_S;", "s.marker_kept_until = this.now + this.effectiveDays(this.retention.coverage_days) * DAY_S + MARKER_DAYS;"),
  M('x21', 'a drain does not drain', R, "if (action === 'node.drain') n.admin_state = 'draining';", "if (action === 'node.drain') n.admin_state = 'in_service';"),
  M('x22', 'a resume does not resume', R, "else if (action === 'node.resume') n.admin_state = 'in_service';", "else if (action === 'node.resume') n.admin_state = 'draining';"),
  M('x23', 'a removal keeps the node', R, "else if (action === 'node.remove') delete this.nodes[target];", "else if (action === 'node.remove') n.admin_state = 'draining';"),
  M('x24', 'a rotation sets no time', R, "        n.rotated_at = this.now;\n", ""),
  M('x25', 'a rotation leaves the credential unset', R, "        n.credential_set = true;\n", ""),
  M('x26', 'a rotation keeps the old credential', R, "        this.secrets[`${target}.credential`] = `rotated-credential-${++this.counters.cred}`;\n", ""),
  M('x27', 'a restart is applied', R, "        result = 'requested';\n        n.last_action", "        n.last_action"),
  M('x28', 'a restart leaves no last action', R, "        n.last_action = { action, action_id, state: 'requested', at: this.now };\n", ""),
  M('x29', 'a backup is applied and not requested', R, "      result = 'requested';\n      this.backup.running = true;", "      this.backup.running = true;"),
  M('x30', 'a backup does not run', R, "      this.backup.running = true;", ""),
  M('x31', 'an action writes the entry of another scope', R, "const scope = a.target;", "const scope = 'deployment';"),
  M('x32', 'an action writes no preview id', R, "const audit_id = this.writeAudit(actor, a.audit, scope, target, extra);", "const audit_id = this.writeAudit(actor, a.audit, scope, target);"),
  M('x33', 'an action does not raise the revision', R, "    this.rev++;\n    return { action, action_id, target_id: target, result, audit_id, admin_rev: this.rev, replayed: false };", "    return { action, action_id, target_id: target, result, audit_id, admin_rev: this.rev, replayed: false };"),
  M('x34', 'an action answers the wrong revision', R, "admin_rev: this.rev, replayed: false };", "admin_rev: 0, replayed: false };"),
  M('x35', 'an action answers the wrong target', R, "return { action, action_id, target_id: target,", "return { action, action_id, target_id: actor,"),

  // draft.2: never reported, the credential of a Backend instance, the node of a peer, the kinds of an action, replays, action ids
  M('x36', 'a node that never reported shows 0', R, "version: n.version, last_report_at: n.last_report_at, health:", "version: n.version, last_report_at: n.last_report_at ?? 0, health:"),
  M('x37', 'a broker that never reported shows 0', R, "role: n.role, connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at,", "role: n.role, connectivity: n.connectivity, health: this.nodeHealth(n), last_report_at: n.last_report_at ?? 0,"),
  M('x38', 'a Proxy that never reported shows 0', R, "health: this.nodeHealth(n), last_report_at: n.last_report_at, tunnel:", "health: this.nodeHealth(n), last_report_at: n.last_report_at ?? 0, tunnel:"),
  M('x39', 'a node whose last report is 0 is unknown, not stale', R, "if (n.connectivity === 'unknown' || n.last_report_at === null) return 'unknown';", "if (n.connectivity === 'unknown' || !n.last_report_at) return 'unknown';"),
  M('x40', 'a Backend instance shows a credential as unset', R, "...(CREDENTIAL_KINDS.includes(n.kind) ? { credential: { state: n.credential_set === true ? 'set' : 'unset',", "...(n.kind !== 'proxy' ? { credential: { state: n.credential_set === true ? 'set' : 'unset',"),
  M('x41', 'a node action names every kind', R, "node_kinds: [...NODE_ACTION_KINDS[action]]", "node_kinds: [...NODE_KINDS]"),
  M('x42', 'no action names its kinds', R, "...(a.target === 'node' ? { node_kinds: [...NODE_ACTION_KINDS[action]] } : {})", ""),
  M('x43', 'a drain names the kinds of a restart', R, "  'node.drain': ['backend', 'broker'],\n  'node.resume'", "  'node.drain': NODE_KINDS,\n  'node.resume'"),
  M('x44', 'a peer names no node', R, "node_id: this.nodeOfPeer(id),", "node_id: null,"),
  M('x45', 'a peer names the first Backend instance, whichever peer it is', R, "this.nodes[n].kind === 'backend' && this.nodes[n].instance === id)", "this.nodes[n].kind === 'backend')"),
  M('x46', 'a peer names a node of another kind', R, "this.nodes[n].kind === 'backend' && this.nodes[n].instance === id)", "this.nodes[n].instance === id || this.nodes[n].kind === 'broker')"),
  M('x47', 'a replay says it is a first answer', R, "body: { ...seen.body, replayed: true }", "body: { ...seen.body, replayed: false }"),
  M('x48', 'a first answer says it is a replay', R, "admin_rev: this.rev, replayed: false };", "admin_rev: this.rev, replayed: true };"),
  M('x49', 'a replay of a direct action is not marked', R, "    if (seen) return this.replayed(seen);\n    const bad = this.parseAction(body);", "    if (seen) return seen;\n    const bad = this.parseAction(body);"),
  M('x50', 'a replay of an apply is not marked', R, "    const seen = this.replay(actor, key, canon({ op: 'apply', preview: previewId }));\n    if (seen) return this.replayed(seen);", "    const seen = this.replay(actor, key, canon({ op: 'apply', preview: previewId }));\n    if (seen) return seen;"),
  M('x51', 'a replay is given a new action id', R, "body: { ...seen.body, replayed: true }", "body: { ...seen.body, replayed: true, action_id: this.next('act') }"),
  M('x52', 'every action has the same id', R, "    const action_id = this.next('act');", "    const action_id = 'act-1';"),
  M('x53', 'a node\'s last action names no action id', R, "n.last_action = { action, action_id, state: 'requested', at: this.now };", "n.last_action = { action, state: 'requested', at: this.now };"),
  M('x55', 'a peer with no node of its own borrows the first Backend instance', R, "this.nodes[n].instance === id) ?? null;", "this.nodes[n].instance === id) ?? sorted(Object.keys(this.nodes)).find((n) => this.nodes[n].kind === 'backend') ?? null;"),
  M('x54', 'a conflict on a replayed key is marked as a replay', R, "replayed(seen) { return seen.status === 200 ? { ...seen, body: { ...seen.body, replayed: true } } : seen; }", "replayed(seen) { return { ...seen, body: { ...seen.body, replayed: true } }; }"),

  // direct run, preview, apply
  M('d1', 'an action name that is not valid is accepted', R, "if (typeof body?.action !== 'string' || !has(ACTIONS, body.action)) return this.fail('invalid_value');", "if (typeof body?.action !== 'string') return this.fail('invalid_value');"),
  M('d1b', 'an action name that is not a string is looked up', R, "if (typeof body?.action !== 'string' || !has(ACTIONS, body.action)) return this.fail('invalid_value');", "if (!has(ACTIONS, body?.action)) return this.fail('invalid_value');"),
  M('d3', 'a target that is not an id is accepted', R, "typeof body.target_id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.target_id)", "typeof body.target_id !== 'string'"),
  M('d4', 'a target of 65 characters is accepted', R, "/^[A-Za-z0-9._-]{1,64}$/.test(body.target_id)", "/^[A-Za-z0-9._-]{1,65}$/.test(body.target_id)"),
  M('d5', 'a target may contain anything', R, "/^[A-Za-z0-9._-]{1,64}$/.test(body.target_id)", "/^[A-Za-z0-9._ -]{1,64}$/.test(body.target_id)"),
  M('d6', 'a target may be empty', R, "/^[A-Za-z0-9._-]{1,64}$/.test(body.target_id)", "/^[A-Za-z0-9._-]{0,64}$/.test(body.target_id)"),
  M('d7', 'a direct run is checked by action and not target', R, "const fingerprint = canon({ op: 'run', action: body?.action, target: body?.target_id });", "const fingerprint = canon({ op: 'run', action: body?.action });"),
  M('d8', 'a direct run is checked by target and not action', R, "const fingerprint = canon({ op: 'run', action: body?.action, target: body?.target_id });", "const fingerprint = canon({ op: 'run', target: body?.target_id });"),
  M('d9', 'a direct run is not remembered', R, "return this.remember(actor, key, fingerprint, this.ok(200, this.execute(actor, body.action, body.target_id)));", "return this.ok(200, this.execute(actor, body.action, body.target_id));"),
  M('d10', 'a destructive action is run directly', R, "if (ACTIONS[body.action].destructive) return this.fail('preview_required');", ""),
  M('d11', 'a direct run is checked after the plan', R, "    if (ACTIONS[body.action].destructive) return this.fail('preview_required');\n    const p = this.plan(actor, body.action, body.target_id);", "    const p = this.plan(actor, body.action, body.target_id);\n    if (p.err) return p.err;\n    if (ACTIONS[body.action].destructive) return this.fail('preview_required');"),
  M('d13', 'an action that is not destructive is previewed', R, "if (!ACTIONS[body.action].destructive) return this.fail('not_destructive');", ""),
  M('d14', 'a preview expires at once', R, "expires_at: this.now + PREVIEW_TTL_S, effects: p.effects, consumed: false };", "expires_at: this.now, effects: p.effects, consumed: false };"),
  M('d15', 'a preview records no revision', R, "target: body.target_id, rev: this.rev,", "target: body.target_id, rev: 0,"),
  M('d16', 'a token is the same for every preview', R, "`ct_${sha(`${id}|${actor}|${body.action}|${body.target_id}`).slice(0, 32)}`", "`ct_${sha(`${actor}|${body.action}|${body.target_id}`).slice(0, 32)}`"),
  M('d17', 'a token is shorter', R, ".slice(0, 32)}`;", ".slice(0, 30)}`;"),
  M('d18', 'a preview answers no effects', R, "confirm_token: pv.confirm_token, effects: clone(pv.effects) });", "confirm_token: pv.confirm_token, effects: {} });"),
  M('d19', 'a preview shares its effects', R, "effects: clone(pv.effects) });", "effects: pv.effects });"),
  M('d20', 'a preview answers the wrong expiry', R, "admin_rev: pv.rev, expires_at: pv.expires_at,", "admin_rev: pv.rev, expires_at: pv.expires_at + 1,"),
  M('d21', 'a preview of an action is by anyone', R, "const pv = { id, actor, action: body.action,", "const pv = { id, actor: 'x', action: body.action,"),
  M('d22', 'a preview can be applied by another account', R, "if (!pv || pv.actor !== actor) return this.fail('preview_not_found');", "if (!pv) return this.fail('preview_not_found');"),
  M('d23', 'an apply with no key is accepted', R, "    if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const pv = this.previews.get(previewId);", "    const pv = this.previews.get(previewId);"),
  M('d24', 'an apply with an empty key is accepted', R, "    if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const pv = this.previews.get(previewId);", "    if (typeof key !== 'string') return this.fail('bad_request');\n    const pv = this.previews.get(previewId);"),
  M('d25', 'a write with no key is accepted', R, "if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const seen = this.replay(actor, key, canon({ op: 'createFleet', body }));", "const seen = this.replay(actor, key, canon({ op: 'createFleet', body }));"),
  M('d26', 'a fleet with an empty key is accepted', R, "if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const seen = this.replay(actor, key, canon({ op: 'createFleet', body }));", "if (typeof key !== 'string') return this.fail('bad_request');\n    const seen = this.replay(actor, key, canon({ op: 'createFleet', body }));"),
  M('d27', 'a source with no key is accepted', R, "if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const seen = this.replay(actor, key, canon({ op: 'createSource', body }));", "const seen = this.replay(actor, key, canon({ op: 'createSource', body }));"),
  M('d28', 'a source with an empty key is accepted', R, "if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const seen = this.replay(actor, key, canon({ op: 'createSource', body }));", "if (typeof key !== 'string') return this.fail('bad_request');\n    const seen = this.replay(actor, key, canon({ op: 'createSource', body }));"),
  M('d29', 'a direct run with no key is accepted', R, "if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const fingerprint = canon({ op: 'run'", "const fingerprint = canon({ op: 'run'"),
  M('d30', 'a direct run with an empty key is accepted', R, "if (typeof key !== 'string' || key.length < 1) return this.fail('bad_request');\n    const fingerprint = canon({ op: 'run'", "if (typeof key !== 'string') return this.fail('bad_request');\n    const fingerprint = canon({ op: 'run'"),
  M('d31', 'an apply is replayed whatever the preview', R, "const seen = this.replay(actor, key, canon({ op: 'apply', preview: previewId }));", "const seen = this.replay(actor, key, canon({ op: 'apply' }));"),
  M('d32', 'an apply is not remembered', R, "return this.remember(actor, key, canon({ op: 'apply', preview: previewId }), this.ok(200, body));", "return this.ok(200, body);"),
  M('d33', 'a preview is applied twice', R, "    pv.consumed = true;\n", ""),
  M('d34', 'a preview is applied at its expiry', R, "if (this.now >= pv.expires_at) return this.fail('preview_expired');", "if (this.now > pv.expires_at) return this.fail('preview_expired');"),
  M('d35', 'a preview never expires', R, "if (this.now >= pv.expires_at) return this.fail('preview_expired');", ""),
  M('d36', 'a preview is applied after a change', R, "if (this.rev !== pv.rev) return this.fail('stale_preview');", ""),
  M('d37', 'a preview is stale only when the revision rises by two', R, "if (this.rev !== pv.rev) return this.fail('stale_preview');", "if (this.rev > pv.rev + 1) return this.fail('stale_preview');"),
  M('d38', 'an apply needs no token', R, "if (token === undefined) return this.fail('confirmation_required');", ""),
  M('d39', 'an apply takes any token', R, "if (token !== pv.confirm_token) return this.fail('confirmation_invalid');", ""),
  M('d40', 'an apply with an empty token is told it is missing', R, "if (token === undefined) return this.fail('confirmation_required');", "if (!token) return this.fail('confirmation_required');"),
  M('d41', 'an apply is made while the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const body = this.execute(actor, pv.action, pv.target, { preview_id: pv.id });", "    const body = this.execute(actor, pv.action, pv.target, { preview_id: pv.id });"),
  M('d42', 'a direct run is made while the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    return this.remember(actor, key, fingerprint,", "    return this.remember(actor, key, fingerprint,"),
  M('d43', 'a fleet is made while the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const id = this.fresh('fleet', this.fleets);", "    const id = this.fresh('fleet', this.fleets);"),
  M('d44', 'a source is made while the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const id = this.fresh('src', this.sources);", "    const id = this.fresh('src', this.sources);"),
  M('d45', 'a deletion by time is made while the audit is down', R, "    if (this.auditDown) return { purged, messages_deleted: 0 };", ""),
  M('d46', 'an apply writes no preview id into the entry', R, "{ preview_id: pv.id });", "{});"),
  M('d47', 'an apply executes another target', R, "this.execute(actor, pv.action, pv.target, { preview_id: pv.id })", "this.execute(actor, pv.action, actor, { preview_id: pv.id })"),
  M('d48', 'a preview is a preview of another action', R, "const pv = { id, actor, action: body.action, target: body.target_id,", "const pv = { id, actor, action: 'node.restart', target: body.target_id,"),

  // route, sweep, adjust, invariants
  M('r1', 'a path that is not a route is routed', R, "if (matching.length === 0) return this.fail('not_found');", ""),
  M('r2', 'a path of another length matches', R, "return want.length === parts.length && want.every(", "return want.every("),
  M('r3', 'a path matches by its first segments', R, "return want.length === parts.length && want.every((s, i) => s.startsWith('{') || s === parts[i]);", "return want.length <= parts.length && want.every((s, i) => s.startsWith('{') || s === parts[i]);"),
  M('r4', 'a literal segment matches anything', R, "s.startsWith('{') || s === parts[i]", "true"),
  M('r5', 'a parameter matches nothing', R, "s.startsWith('{') || s === parts[i]", "s === parts[i]"),
  M('r6', 'a route has every method', R, "if (!matching.some(([m]) => m === method)) return this.fail('method_not_allowed');", ""),
  M('r7', 'a method that is not the route\'s answers not found', R, "return this.fail('method_not_allowed');\n    return this.ok(200, { routed: true });", "return this.fail('not_found');\n    return this.ok(200, { routed: true });"),
  M('r8', 'the deletion by time deletes at the last second of retention', R, "if (u.disabled !== true || this.now < u.purge_at) continue;", "if (u.disabled !== true || this.now + 1 < u.purge_at) continue;"),
  M('r9', 'the deletion by time deletes after the retention only', R, "if (u.disabled !== true || this.now < u.purge_at) continue;", "if (u.disabled !== true || this.now <= u.purge_at) continue;"),
  M('r10', 'the deletion by time deletes an account that is not disabled', R, "if (u.disabled !== true || this.now < u.purge_at) continue;", "if (this.now < u.purge_at) continue;"),
  M('r11', 'the deletion keeps the membership', R, "        f.members = f.members.filter((m) => m !== id);\n", ""),
  M('r12', 'the deletion keeps the ownership', R, "        f.owners = f.owners.filter((o) => o !== id);\n", ""),
  M('r13', 'the deletion keeps the messages', R, "      this.messages = this.messages.filter((m) => m.owner !== id);", ""),
  M('r14', 'the deletion removes every message', R, "this.messages.filter((m) => m.owner !== id)", "[]"),
  M('r15', 'the deletion does not count the messages', R, "messagesDeleted += before - this.messages.length;", ""),
  M('r16', 'the deletion keeps the account', R, "      delete this.users[id];\n", ""),
  M('r17', 'the deletion makes no tombstone', R, "      this.emit('user', id, 'tombstone');\n", ""),
  M('r18', 'the deletion is by an account', R, "this.writeAudit('system', 'account_purged', 'account', id);", "this.writeAudit('u-admin', 'account_purged', 'account', id);"),
  M('r19', 'the deletion does not raise the revision', R, "      this.writeAudit('system', 'account_purged', 'account', id);\n      this.rev++;", "      this.writeAudit('system', 'account_purged', 'account', id);"),
  M('r20', 'the deletion does not say who was deleted', R, "      purged.push(id);\n", ""),
  M('r21', 'a membership removal is not an event', R, "if (f.members.includes(id)) this.emit('membership', `${fid}:${id}`, 'put', { fleet_id: fid, user_id: id, role: 'device_user', removed: true });", ""),
  M('r22', 'an owner removal is not an event', R, "if (f.owners.includes(id)) this.emit('membership', `${fid}:${id}`, 'put', { fleet_id: fid, user_id: id, role: 'owner', removed: true });", ""),
  M('r23', 'a removal is not marked removed', R, "role: 'device_user', removed: true }", "role: 'device_user' }"),
  M('r24', 'a report moves the revision', R, "    else Object.assign(target, set);\n  }", "    else Object.assign(target, set);\n    this.rev++;\n  }"),
  M('r24b', 'a fleet cannot be changed by the world', R, "peer: this.peers, user: this.users, fleet: this.fleets, device: this.devices, log: this.log }", "peer: this.peers, user: this.users, device: this.devices, log: this.log }"),
  M('r24c', 'a device cannot be changed by the world', R, "user: this.users, fleet: this.fleets, device: this.devices, log: this.log }", "user: this.users, fleet: this.fleets, log: this.log }"),
  M('r24d', 'the deletion by time deletes the observations', R, "      delete this.users[id];\n", "      delete this.users[id];\n      this.observations = [];\n"),
  M('ap1', 'an apply does not run the guards again', R, "    const again = this.plan(actor, pv.action, pv.target);\n    if (again.err) return again.err;\n", "    const again = { effects: pv.effects };\n"),
  M('ap2', 'an apply does not compare the effects', R, "    if (canon(again.effects) !== canon(pv.effects)) return this.fail('stale_preview');\n", ""),
  M('ap3', 'an apply answers stale for a guard that now fails', R, "    if (again.err) return again.err;", "    if (again.err) return this.fail('stale_preview');"),
  M('ap4', 'an apply runs the guards again before the token', R, "    if (token === undefined) return this.fail('confirmation_required');", "    if (this.plan(actor, pv.action, pv.target).err) return this.plan(actor, pv.action, pv.target).err;\n    if (token === undefined) return this.fail('confirmation_required');"),
  M('r25', 'a change of the backup does not change what it is', R, "if (kind === 'backup') Object.assign(this.backup, set);", "if (kind === 'backup') Object.assign({}, set);"),
  M('r26', 'a change of the retention does not change it', R, "else if (kind === 'retention') Object.assign(this.retention, set);", "else if (kind === 'retention') Object.assign({}, set);"),
  M('r27', 'a new user is not added', R, "else if (kind === 'user' && target === undefined) this.users[id] = clone(set);", "else if (kind === 'user' && target === undefined) clone(set);"),
  M('r28', 'a node change is made to a source', R, "const target = { node: this.nodes, source: this.sources, peer: this.peers, user: this.users, fleet: this.fleets, device: this.devices, log: this.log }[kind]?.[id];", "const target = { node: this.sources, source: this.sources, peer: this.peers, user: this.users, fleet: this.fleets, device: this.devices, log: this.log }[kind]?.[id];"),
  M('r29', 'the invariant misses an owner who cannot act', R, "if (!f.owners.some((o) => this.enabled(o)))", "if (f.owners.length === 0)"),
  M('r30', 'the invariant misses a lost administrator', R, "if (this.enabledAdmins().length < 1) bad.push", "if (false) bad.push"),
  M('r31', 'the invariant does not look at the audit', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()], [...this.idem.values()]]);", "const visible = JSON.stringify([this.events, [...this.previews.values()], [...this.idem.values()]]);"),
  M('r32', 'the invariant does not look at the events', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()], [...this.idem.values()]]);", "const visible = JSON.stringify([this.audit, [...this.previews.values()], [...this.idem.values()]]);"),
  M('r33', 'the invariant does not look at the previews', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()], [...this.idem.values()]]);", "const visible = JSON.stringify([this.audit, this.events, [...this.idem.values()]]);"),
  M('r34', 'the invariant does not look at stored answers', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()], [...this.idem.values()]]);", "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()]]);"),
  M('r35', 'the invariant does not check the audit actions', R, "if (!AUDIT_ACTIONS.includes(e.action)) bad.push", "if (false) bad.push"),
  M('r36', 'the invariant does not check the audit scopes', R, "if (!AUDIT_SCOPES.includes(e.scope)) bad.push", "if (false) bad.push"),
  M('r37', 'a secret values list is empty', R, "secretValues() { return Object.values(this.secrets); }", "secretValues() { return []; }"),
  // the log events
  M('ev1', 'an account that is not an Instance Admin reads the events', R, "  readEvents(actor, query = {}, token = undefined) {\n    const g = this.gate(actor);\n    if (g) return g;", "  readEvents(actor, query = {}, token = undefined) {\n    const g = this.gate(actor);\n    if (g?.status === 401) return g;"),
  M('ev2', 'a token that names a fleet reads the whole instance', R, "    if (token !== undefined && token.fleet_id !== null) return this.fail('forbidden');\n    return this.ok(", '    return this.ok('),
  M('ev3', 'a token is answered while the core is down', R, "    if (token !== undefined && !this.log.core.up) return this.fail('unavailable');\n", ''),
  M('ev4', 'the token needs another area', R, "export const TOKEN_AREAS = { readEvents: 'admin',", "export const TOKEN_AREAS = { readEvents: 'events',"),
  M('ev5', 'an event later than the other service has answered for is shown', R, ".filter((e) => e.ts <= cut).sort(", ".sort("),
  M('ev6', 'two events at one time are split', R, "      events = events.filter((e) => e.ts <= cut);\n", "      events = events.slice(0, size);\n"),
  M('ev7', 'a full page is read on from the end of the log', R, "      cut = events[size - 1].ts;\n", "      void cut;\n"),
  M('ev8', 'a service\'s full page counts as complete', R, "through: all.length > size ? page[page.length - 1].ts : s.through", "through: s.through"),
  M('ev9', 'an exactly full page counts as cut', R, "through: all.length > size ? page", "through: all.length >= size ? page"),
  M('ev10', 'the time to read on from goes back', R, "Math.max(cut, since ?? 0)", "cut"),
  M('ev11', 'a time to read on from is given while the core is down', R, "next_since: answers[0] === null ? null : Math.max", "next_since: Math.max"),
  M('ev12', 'the event at the given time is repeated', R, "e.ts > (since ?? 0)", "e.ts >= (since ?? 0)"),
  M('ev13', 'the device is not looked at', R, "(device === undefined || e.fields.device === device)", "true"),
  M('ev14', 'the request id is not looked at', R, "(requestId === undefined || e.fields.request_id === requestId)", "true"),
  M('ev15', 'an answer shares the fields it holds', R, "fields: clone(e.fields)", "fields: e.fields"),
  M('ev16', 'a page is 201 events', R, "export const EVENTS_DEFAULT = 200;", "export const EVENTS_DEFAULT = 201;"),
  M('ev17', 'a page is at most 1001 events', R, "export const EVENTS_MAX = 1000;", "export const EVENTS_MAX = 1001;"),
  M('ev18', 'a filter is 129 characters', R, "export const EVENT_TEXT_MAX = 128;", "export const EVENT_TEXT_MAX = 129;"),
  // one account's diagnostics and requests
  M('ad1', 'an account that is not an Instance Admin reads of an account', R, "  accountRead(actor, accountId, token, op, action, invalid) {\n    const g = this.gate(actor);\n    if (g) return g;", "  accountRead(actor, accountId, token, op, action, invalid) {\n    const g = this.gate(actor);\n    if (g?.status === 401) return g;"),
  M('ad2', 'a token without the area reads of an account', R, "    if (token !== undefined && !token.areas.includes(TOKEN_AREAS[op])) return this.fail('forbidden');\n", ''),
  M('ad3', 'a token that names a fleet reads of an account', R, "    if (token !== undefined && token.fleet_id !== null) return this.fail('forbidden');\n    if (!has(this.users", "    if (!has(this.users"),
  M('ad4', 'a read is made while the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    this.writeAudit(actor, action,", "    this.writeAudit(actor, action,"),
  M('ad5', 'a read of an account is not an entry', R, "    this.writeAudit(actor, action, 'account', accountId);\n", ''),
  M('ad6', 'an account that does not exist is read of', R, "    if (!has(this.users, accountId)) return this.fail('not_found');\n    if (this.auditDown)", "    if (this.auditDown)"),
  M('ad7', 'a read is answered while the core is down', R, "    if (!this.log.core.up) return this.fail('unavailable');\n", ''),
  M('ad8', 'the diagnostics are an admin area\'s no more', R, "readAccountDiagnostics: 'admin'", "readAccountDiagnostics: 'devices'"),
  M('ad9', 'the requests are an admin area\'s no more', R, "readAccountRequests: 'admin'", "readAccountRequests: 'devices'"),
  M('ad10', 'the lines of every account are shown', R, "&& e.fields.account === account)", ")"),
  M('ad11', 'a line of any logger is shown', R, "(e.logger.endsWith(ACCESS_LOGGER) && e.fields.account === account)", "(e.fields.account === account)"),
  M('ad12', 'the account is not given to the page', R, "limit ?? EVENTS_DEFAULT, accountId));", "limit ?? EVENTS_DEFAULT));"),
  M('ad13', 'a record is shown at 14 days', R, "r.received_at > this.now - DIAGNOSTICS_DAYS", "r.received_at >= this.now - DIAGNOSTICS_DAYS"),
  M('ad14', 'the record of the cursor is shown again', R, "recordOrder(r.id, after) > 0", "recordOrder(r.id, after) >= 0"),
  M('ad15', 'the place in the batch is no part of the order', R, "return x[0] - y[0] || x[1] - y[1];", "return x[0] - y[0];"),
  M('ad16', 'the time of a record is not looked at', R, "(since === undefined || Date.parse(r.at) > since * 1000)", "true"),
  M('ad17', 'a record at the given time is shown', R, "Date.parse(r.at) > since * 1000", "Date.parse(r.at) >= since * 1000"),
  M('ad18', 'the request of a record is not looked at', R, "(requestId === undefined || r.request_id === requestId)", "true"),
  M('ad19', 'an answer shares the records it holds', R, "const records = clone(rest.slice(0, size));", "const records = rest.slice(0, size);"),
  M('ad20', 'an exactly full page of records has a cursor', R, "{ records, next_after: rest.length > size", "{ records, next_after: rest.length >= size"),
  M('ad21', 'a page of records is 201', R, "export const DIAGNOSTICS_DEFAULT = 200;", "export const DIAGNOSTICS_DEFAULT = 201;"),
  M('ad22', 'a page of records is at most 1001', R, "export const DIAGNOSTICS_MAX = 1000;", "export const DIAGNOSTICS_MAX = 1001;"),
  M('ad23', 'records are shown for 15 days', R, "export const DIAGNOSTICS_DAYS = 14;", "export const DIAGNOSTICS_DAYS = 15;"),
  M('ad24', 'the records outlive their account', R, "      delete this.diagnostics[id];\n", ''),
  M('ad25', 'the request of a line is not looked at', R, "this.eventPage({ since, request_id: requestId }", "this.eventPage({ since }"),
  M('ad26', 'the time of a line is not looked at', R, "this.eventPage({ since, request_id: requestId }", "this.eventPage({ request_id: requestId }"),
  M('ad27', 'an id of the language is an account with records', R, "(has(this.diagnostics, accountId) ? this.diagnostics[accountId] : [])", "(this.diagnostics[accountId] ?? [])"),
  M('ad28', 'a read of diagnostics is written as a read of requests', R, "'readAccountDiagnostics', 'diagnostics_read'", "'readAccountDiagnostics', 'requests_read'"),
  M('r38', 'the world shares its setup', R, "this.users = clone(setup.users);", "this.users = setup.users;"),
];

// ---- the guards of the reference and the checks of the validator, each switched off once
const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const lineRe = {
  [R]: /^\s*(?:if \(.+\) )?return (?:this\.fail|\{ err: this\.fail)\(|^\s*if \(.*\{ err: this\.fail\(/,
  [V]: /\bif \(.+\) (?:fail|errors\.push|bad\.push)\(|\bif \(.+\) \{ (?:fail|errors\.push|bad\.push)\(/,
};
const skipped = [];
for (const file of [R, V]) {
  const src = read(file);
  const lines = src.split('\n');
  const tag = file === R ? 'gr' : 'gv';
  let n = 0;
  for (const line of lines) {
    if (!/\bif \(/.test(line) || !lineRe[file].test(line)) continue;
    if (/^\s*(\/\/|\*)/.test(line)) continue;
    if (src.split(line).length - 1 !== 1) continue; // a line that occurs more than once is mutated by hand above, with its context
    n++;
    const first = line.indexOf('if (');
    let depth = 0;
    let close = -1;
    for (let i = first + 3; i < line.length; i++) {
      if (line[i] === '(') depth++;
      else if (line[i] === ')') { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close < 0) continue;
    const mutated = `${line.slice(0, first)}if (false && (${line.slice(first + 4, close)}))${line.slice(close + 1)}`;
    MUTANTS.push(M(`${tag}${n}`, `the guard is switched off: ${line.trim().slice(0, 100)}`, file, line, mutated));
  }
  void skipped;
}

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('admin-api-check.test.mjs');

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-admin-api.mjs', 'admin-api-check.test.mjs', 'settings-scopes-reference.mjs', 'federation-reference.mjs', 'scripts/admin-api/world.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

// MUTATION_SHARD=i/n runs only every n-th selected mutant from the i-th (1-based), so the set can run in parts under the
// 45-minute job cap. Sharded after the selection, so every part of a pull request's run stays on its changed lines.
const shard = /^(\d+)\/(\d+)$/.exec(process.env.MUTATION_SHARD ?? '1/1');
if (!shard || Number(shard[1]) < 1 || Number(shard[1]) > Number(shard[2])) { console.error('MUTATION_SHARD must be i/n with 1 <= i <= n'); process.exit(2); }
const RUN = SELECTED.filter((_, k) => k % Number(shard[2]) === Number(shard[1]) - 1);
if (RUN.length === 0) { console.log(`no selected mutant falls in shard ${shard[1]}/${shard[2]}; nothing to run`); process.exit(0); }

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
{
  const sources = { [R]: read(R), [V]: read(V) };
  const ids = new Set();
  for (const m of MUTANTS) {
    if (ids.has(m.id)) bad.push(`${m.id}: id repeats`);
    ids.add(m.id);
    let text = sources[m.file];
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) bad.push(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
      else text = text.replace(from, () => to);
    }
  }
}
if (bad.length) { console.error(bad.join('\n')); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); process.exit(0); }

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-aa-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(MUTANTS.length);
const only = process.env.MUTATION_ONLY ? new RegExp(process.env.MUTATION_ONLY) : null;
const queue = MUTANTS.map((m, k) => [m, k]).filter(([m]) => RUN.includes(m)).filter(([m]) => !only || only.test(m.id));
const total = queue.length;
const worker = async (dir) => {
  while (queue.length) {
    const [m, k] = queue.shift();
    const path = join(dir, m.file);
    const backup = readFileSync(join(ROOT, m.file), 'utf8');
    let text = backup;
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${m.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests.mutant(dir);
    writeFileSync(path, backup);
    let line = `${m.id}: ${m.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(m.id); line += '  SURVIVED'; }
    else { inconclusive.push(m.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
    lines[k] = line;
  }
};
try {
  await Promise.all(copies.map(worker));
} finally {
  for (const d of copies) rmSync(d, { recursive: true, force: true });
}
console.log(lines.filter(Boolean).join('\n'));
const after = await runTests(ROOT);
console.log(`${killed} of ${total} mutants killed${shard[2] !== '1' ? ` (shard ${shard[1]}/${shard[2]} of ${SELECTED.length} selected)` : ''}; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === total && after.status === 0 ? 0 : 1);
