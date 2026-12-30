// Tests of the Admin API contract checks: that the shipped contract passes, that the authorization of the reference agrees, for
// every account and every operation, with an oracle written from the roles and permissions tables, that an Instance Admin sees
// three fields of a fleet and no message anywhere, that the helpers behave, that the contract's own checks catch each way a
// power could widen, and that the validator refuses what it must (a vacuous case, an unexercised rule, a field that could carry
// content, a fixture that is not what a case produces, a private name). The mutation script (scripts/mutation-admin-api.mjs)
// breaks the reference and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { validateAdminApi, replayCase, buildContext, contractProblems, propertyNames, subset, FORBIDDEN_FIELD, FORBIDDEN_SEGMENT } from './validate-admin-api.mjs';
import {
  AdminDeployment, mergeWorld, ACTIONS, NODE_ACTION_KINDS, NODE_KINDS, CREDENTIAL_KINDS, ERRORS, ROUTES, AUDIT_ACTIONS, AUDIT_SCOPES, FLEET_FIELD, ADMIN_FLEET_READ, PREVIEW_TTL_S, RETENTION_MAX_DAYS, MARKER_DAYS,
  DISABLED_ACCOUNT_DAYS, NODE_STALE_AFTER_S, SOURCE_STALE_AFTER_S, ISOLATED_AFTER_S, PAGE_DEFAULT, PAGE_MAX, DAY_S, PRINCIPALS, SCOPES, ADMIN_PRINCIPAL, CONTRACT_VERSION, HEALTH,
  TOKEN_AREAS, EVENTS_DEFAULT, EVENTS_MAX, EVENT_TEXT_MAX, DIAGNOSTICS_DEFAULT, DIAGNOSTICS_MAX, DIAGNOSTICS_DAYS,
} from './admin-api-reference.mjs';
import { CATALOGUE, PRINCIPALS as SETTINGS_PRINCIPALS, SCOPES as SETTINGS_SCOPES, ADMIN_FLEET_READ as SETTINGS_ADMIN_READ } from './settings-scopes-reference.mjs';
import { STALE_AUTHZ_S } from './federation-reference.mjs';
import { WORLD } from './scripts/admin-api/world.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('admin-api/v1', dir, { recursive: true });
    const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
    const writeJson = (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`);
    const readText = (p) => readFileSync(join(dir, p), 'utf8');
    const writeText = (p, v) => writeFileSync(join(dir, p), v);
    edit(readJson, writeJson, dir, readText, writeText);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateAdminApi(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages.slice(0, 700)}`); };
/** Edits one case file: `fn` gets the parsed file. */
const editCases = (name, fn) => (rj, wj) => { const f = rj(`cases/${name}.json`); fn(f); wj(`cases/${name}.json`, f); };
const world = (patch) => new AdminDeployment(mergeWorld(WORLD, patch ?? {}));
const clone = (v) => JSON.parse(JSON.stringify(v));
const doc = (name) => JSON.parse(readFileSync(`admin-api/v1/cases/${name}.json`, 'utf8'));
const findCase = (f, id) => f.cases.find((c) => c.id === id);
const A = 'u-admin';
const preview = (w, actor, action, target) => w.previewAction(actor, { action, target_id: target });
const destroy = (w, actor, action, target, key) => {
  const p = preview(w, actor, action, target);
  assert.equal(p.status, 200, JSON.stringify(p));
  return w.applyAction(actor, p.body.preview_id, { idempotency_key: key, confirm_token: p.body.confirm_token });
};

test('the Admin API contract validates, with 110 cases', () => {
  const r = quiet(() => validateAdminApi());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 110);
});

test('the generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-admin-api.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

// ---- an oracle written from the roles tables, for every account and every operation
const ALL_CALLS = (w, actor) => [
  ['getCapabilities', () => w.getCapabilities(actor)], ['listAccounts', () => w.listAccounts(actor)], ['getAccount', () => w.getAccount(actor, 'u-user-1')], ['getAccount missing', () => w.getAccount(actor, 'u-nobody')],
  ['listFleets', () => w.listFleets(actor)], ['createFleet', () => w.createFleet(actor, 'k', { name: 'N', owner_id: 'u-user-3' })], ['getFleet', () => w.getFleet(actor, 'fl-a')], ['getFleet missing', () => w.getFleet(actor, 'fl-x')],
  ['listSources', () => w.listSources(actor)], ['createSource', () => w.createSource(actor, 'k', { name: 'N' })], ['listNodes', () => w.listNodes(actor)], ['getNode', () => w.getNode(actor, 'node-1')], ['getNode missing', () => w.getNode(actor, 'node-x')],
  ['runAction', () => w.runAction(actor, 'k', { action: 'source.pause', target_id: 'src-1' })], ['runAction missing', () => w.runAction(actor, 'k2', { action: 'source.pause', target_id: 'src-x' })],
  ['previewAction', () => preview(w, actor, 'account.disable', 'u-user-1')], ['previewAction missing', () => preview(w, actor, 'account.disable', 'u-nobody')],
  ['applyAction', () => w.applyAction(actor, 'prv-1', { idempotency_key: 'k', confirm_token: 'ct_x' })], ['readAudit', () => w.readAudit(actor, {})], ['getBackup', () => w.getBackup(actor)], ['getRetention', () => w.getRetention(actor)],
  ['getFederationStatus', () => w.getFederationStatus(actor)], ['getBrokerStatus', () => w.getBrokerStatus(actor)], ['getProxyStatus', () => w.getProxyStatus(actor)],
  ['readEvents', () => w.readEvents(actor, {})],
  ['readAccountDiagnostics', () => w.readAccountDiagnostics(actor, 'u-user-1')], ['readAccountDiagnostics missing', () => w.readAccountDiagnostics(actor, 'u-nobody')],
  ['readAccountRequests', () => w.readAccountRequests(actor, 'u-user-1')], ['readAccountRequests missing', () => w.readAccountRequests(actor, 'u-nobody')],
];

test('for every account and every operation, only an enabled Instance Admin gets past the gate, and a refusal changes nothing', () => {
  const accounts = [...Object.keys(WORLD.users), 'u-nobody', undefined, null];
  let combos = 0;
  for (const actor of accounts) {
    const w = world();
    const before = JSON.stringify([w.users, w.fleets, w.devices, w.messages, w.sources, w.nodes, w.backup, w.audit, w.events, w.rev, w.previews.size, w.idem.size, w.counters]);
    const user = WORLD.users[actor];
    const status = !user || user.disabled === true ? 401 : user.admin === true ? null : 403;
    for (const [name, call] of ALL_CALLS(w, actor)) {
      const r = call();
      combos++;
      if (status !== null) {
        assert.equal(r.status, status, `${actor} ${name}`);
        assert.equal(r.error.code, status === 401 ? 'unauthenticated' : 'forbidden', `${actor} ${name}`);
      } else {
        assert.notEqual(r.status, 401, `${actor} ${name}`);
        assert.notEqual(r.status, 403, `${actor} ${name}`);
      }
      if (status !== null) assert.equal(JSON.stringify([w.users, w.fleets, w.devices, w.messages, w.sources, w.nodes, w.backup, w.audit, w.events, w.rev, w.previews.size, w.idem.size, w.counters.aud, w.counters.prv]), JSON.stringify([...JSON.parse(before).slice(0, 7), JSON.parse(before)[7], JSON.parse(before)[8], JSON.parse(before)[9], JSON.parse(before)[10], JSON.parse(before)[11], JSON.parse(before)[12].aud, JSON.parse(before)[12].prv]), `${actor} ${name} wrote`);
    }
  }
  assert.ok(combos > 250, `${combos} combinations`);
});

test('the answer for a caller who is not an Instance Admin is the same whether the id exists or not', () => {
  const w = world();
  for (const actor of ['u-owner-a', 'u-user-1', 'u-outsider', 'u-both-not']) {
    if (!WORLD.users[actor]) continue;
    const a = w.getAccount(actor, 'u-user-1');
    const b = w.getAccount(actor, 'u-nobody');
    assert.equal(a.status, 403);
    assert.deepEqual({ ...a.error, request_id: 0 }, { ...b.error, request_id: 0 });
    assert.equal(w.getFleet(actor, 'fl-a').status, 403);
    assert.equal(w.getFleet(actor, 'fl-x').status, 403);
    assert.equal(w.getNode(actor, 'node-1').status, 403);
    assert.equal(w.getNode(actor, 'node-x').status, 403);
  }
});

test('an Instance Admin sees exactly the three keys of a fleet the settings contract lets it read, and no message or credential in any answer', () => {
  assert.deepEqual(SETTINGS_ADMIN_READ, ['fleet.name', 'fleet.owners', 'sharing.observations']);
  assert.deepEqual(ADMIN_FLEET_READ, SETTINGS_ADMIN_READ);
  assert.deepEqual(Object.keys(FLEET_FIELD), ADMIN_FLEET_READ);
  assert.deepEqual(Object.values(FLEET_FIELD), ['name', 'owners', 'sharing_observations']);
  const w = world();
  for (const actor of [A, 'u-both']) {
    for (const id of Object.keys(WORLD.fleets)) assert.deepEqual(Object.keys(w.getFleet(actor, id).body).sort(), ['id', 'name', 'owners', 'sharing_observations'], `${actor} ${id}`);
    assert.deepEqual(w.getFleet(A, 'fl-b').body, { id: 'fl-b', name: 'Cabin', owners: ['u-owner-b'], sharing_observations: true });
    assert.deepEqual(w.getFleet(A, 'fl-a').body, { id: 'fl-a', name: 'Home', owners: ['u-owner-a'], sharing_observations: false });
  }
  const literals = [...WORLD.messages.map((m) => m.text), ...Object.values(WORLD.secrets)];
  assert.ok(literals.length >= 7);
  for (const [name, call] of ALL_CALLS(w, A)) assert.equal(literals.some((s) => JSON.stringify(call()).includes(s)), false, name);
  // a Fleet Owner who is not an Instance Admin gets nothing, and an Instance Admin who gains a fleet gains no more than it saw
  const admin = world({ fleets: { 'fl-a': { owners: ['u-owner-a', A] } } });
  assert.deepEqual(Object.keys(admin.getFleet(A, 'fl-a').body).sort(), ['id', 'name', 'owners', 'sharing_observations']);
  assert.equal(admin.listAccounts('u-owner-a').status, 403);
});

test('the Instance Admin is the one principal of the settings contract that every route needs, and the sets are the settings contract\'s own', () => {
  assert.equal(ADMIN_PRINCIPAL, 'instance_admin');
  assert.ok(SETTINGS_PRINCIPALS.includes(ADMIN_PRINCIPAL));
  assert.deepEqual(PRINCIPALS, SETTINGS_PRINCIPALS);
  assert.deepEqual(SCOPES, SETTINGS_SCOPES);
  assert.equal(DISABLED_ACCOUNT_DAYS, 30);
  assert.equal(CATALOGUE.find((c) => c.key === 'retention.disabled_user_days').readonly, true);
  assert.equal(PREVIEW_TTL_S, 300);
  assert.equal(RETENTION_MAX_DAYS, 365);
  assert.equal(MARKER_DAYS, 30);
  assert.equal(ISOLATED_AFTER_S, STALE_AUTHZ_S);
  assert.equal(ISOLATED_AFTER_S, 3600);
  assert.equal(NODE_STALE_AFTER_S, 900);
  assert.equal(SOURCE_STALE_AFTER_S, 3600);
  assert.equal(PAGE_DEFAULT, 50);
  assert.equal(PAGE_MAX, 100);
  assert.equal(DAY_S, 86400);
  assert.equal(CONTRACT_VERSION, '1.0.0-draft.4');
  assert.deepEqual(HEALTH, ['ok', 'stale', 'down', 'unknown', 'inactive']);
  assert.deepEqual(NODE_KINDS, ['backend', 'broker', 'connector', 'proxy']);
  assert.deepEqual(CREDENTIAL_KINDS, ['broker', 'connector', 'proxy']);
  assert.deepEqual(AUDIT_SCOPES, ['account', 'source', 'node', 'fleet', 'deployment']);
  assert.equal(AUDIT_ACTIONS.length, 18);
  assert.equal(Object.keys(ACTIONS).length, 13);
  assert.equal(Object.keys(ERRORS).length, 28);
  assert.equal(ROUTES.length, 22);
  assert.deepEqual(TOKEN_AREAS, { readEvents: 'admin', readAccountDiagnostics: 'admin', readAccountRequests: 'admin' });
  assert.deepEqual([EVENTS_DEFAULT, EVENTS_MAX, EVENT_TEXT_MAX], [200, 1000, 128]);
  assert.deepEqual([DIAGNOSTICS_DEFAULT, DIAGNOSTICS_MAX, DIAGNOSTICS_DAYS], [200, 1000, 14]);
  assert.deepEqual(Object.entries(ACTIONS).filter(([, a]) => a.destructive).map(([n]) => n), ['account.disable', 'account.grant_admin', 'account.revoke_admin', 'source.retire', 'node.restart', 'node.rotate_credential', 'node.remove']);
});

test('the contract\'s own checks hold, and catch each way a power could widen', () => {
  assert.deepEqual(contractProblems(), []);
  const model = (change) => ({ ACTIONS: clone(ACTIONS), NODE_ACTION_KINDS: clone(NODE_ACTION_KINDS), FLEET_FIELD: clone(FLEET_FIELD), ROUTES: clone(ROUTES), ADMIN_FLEET_READ: clone(ADMIN_FLEET_READ), AUDIT_ACTIONS: clone(AUDIT_ACTIONS), ...change });
  const has = (m, re) => assert.ok(contractProblems(m).some((x) => re.test(x)), JSON.stringify(contractProblems(m)));
  const act = (name, change) => ({ ...clone(ACTIONS), [name]: { ...ACTIONS[name], ...change } });
  has(model({ ACTIONS: { ...clone(ACTIONS), 'source.Pause': { target: 'source', destructive: false, audit: 'source_paused' } } }), /source.Pause: not an action name/);
  has(model({ ACTIONS: act('source.pause', { target: 'fleet' }) }), /acts on fleet/);
  has(model({ ACTIONS: act('source.pause', { target: 'device' }) }), /acts on device/);
  has(model({ ACTIONS: act('source.pause', { target: 'node' }) }), /its name and its target differ/);
  has(model({ ACTIONS: act('source.pause', { audit: 'message_read' }) }), /is not an audit action/);
  has(model({ ACTIONS: act('source.pause', { audit: 'source_resumed' }) }), /same audit entry/);
  has(model({ ACTIONS: act('source.pause', { destructive: 'maybe' }) }), /destructive is not stated/);
  has(model({ ACTIONS: { ...clone(ACTIONS), 'fleet.delete': { target: 'fleet', destructive: true, audit: 'fleet_created' } } }), /not an action name|acts on fleet/);
  has(model({ ACTIONS: { ...clone(ACTIONS), 'backup.restore': { target: 'deployment', destructive: true, audit: 'backup_requested' } } }), /same audit entry/);
  has(model({ ACTIONS: act('account.disable', { destructive: false }) }), /account.disable: a destructive action is previewed and confirmed/);
  has(model({ ACTIONS: act('node.remove', { destructive: false }) }), /node.remove: a destructive action/);
  has(model({ ACTIONS: act('account.grant_admin', { destructive: false }) }), /account.grant_admin: a destructive action/);
  has(model({ ACTIONS: act('account.revoke_admin', { destructive: false }) }), /account.revoke_admin: a destructive action/);
  has(model({ ACTIONS: act('source.retire', { destructive: false }) }), /source.retire: a destructive action/);
  has(model({ ACTIONS: act('node.restart', { destructive: false }) }), /node.restart: a destructive action/);
  has(model({ ACTIONS: act('node.rotate_credential', { destructive: false }) }), /node.rotate_credential: a destructive action/);
  for (const name of ['account.enable', 'source.pause', 'source.resume', 'node.drain', 'node.resume', 'backup.run']) has(model({ ACTIONS: act(name, { destructive: true }) }), new RegExp(`${name.replace('.', '\\.')}: this action is reversible`));
  has(model({ NODE_ACTION_KINDS: { ...clone(NODE_ACTION_KINDS), 'node.drain': ['backend', 'planet'] } }), /planet is not a kind of node/);
  has(model({ NODE_ACTION_KINDS: { ...clone(NODE_ACTION_KINDS), 'node.fly': ['backend'] } }), /an action that does not exist/);
  has(model({ NODE_ACTION_KINDS: (({ 'node.drain': _, ...r }) => r)(clone(NODE_ACTION_KINDS)) }), /node.drain: no node kind is named/);
  has(model({ NODE_ACTION_KINDS: { ...clone(NODE_ACTION_KINDS), 'node.remove': ['broker', 'backend'] } }), /retired by the federation contract/);
  has(model({ NODE_ACTION_KINDS: { ...clone(NODE_ACTION_KINDS), 'node.rotate_credential': ['broker', 'backend'] } }), /holds no transport credential/);
  has(model({ ADMIN_FLEET_READ: [...ADMIN_FLEET_READ, 'defaults.radio.preset'] }), /reads exactly the name, the owners and the sharing state/);
  has(model({ ADMIN_FLEET_READ: ['fleet.name', 'fleet.owners'] }), /reads exactly the name, the owners and the sharing state/);
  has(model({ FLEET_FIELD: { ...FLEET_FIELD, 'defaults.radio.preset': 'preset' } }), /not the keys an Instance Admin reads/);
  has(model({ ROUTES: [...ROUTES, ['GET', '/messages']] }), /names what no route of the Admin API reaches/);
  for (const seg of ['messages', 'keys', 'secrets', 'recovery', 'restore', 'devices', 'members', 'settings', 'observations', 'contacts', 'identities', 'message', 'key', 'secret']) has(model({ ROUTES: [...ROUTES, ['GET', `/accounts/{account_id}/${seg}`]] }), /names what no route/);
  has(model({ ROUTES: [...ROUTES, ['GET', '/fleets/{fleet_id}/anything']] }), /nothing is nested under/);
  has(model({ ROUTES: [...ROUTES, ['GET', '/accounts/{account_id}/anything']] }), /nothing is nested under/);
  has(model({ ROUTES: [...ROUTES, ['GET', '/nodes/{node_id}/anything']] }), /nothing is nested under/);
  has(model({ ROUTES: [...ROUTES, ['GET', '/sources/{source_id}/anything']] }), /nothing is nested under/);
  has(model({ ROUTES: [...ROUTES, ['DELETE', '/accounts/{account_id}']] }), /has no DELETE route/);
  has(model({ ROUTES: [...ROUTES, ['PUT', '/fleets/{fleet_id}']] }), /has no PUT route/);
  has(model({ ROUTES: [...ROUTES, ['PATCH', '/fleets/{fleet_id}']] }), /has no PATCH route/);
  has(model({ ROUTES: [...ROUTES, ROUTES[0]] }), /is listed twice/);
  assert.deepEqual(contractProblems(model({ ROUTES: [...ROUTES, ['POST', '/actions/previews/{preview_id}/apply2']] })), [], 'the preview id is a parameter of the actions, not a nesting under an account, a fleet, a node or a source');
  assert.ok(FORBIDDEN_FIELD.test('content') && FORBIDDEN_FIELD.test('Password') && FORBIDDEN_FIELD.test('recovery_key') && FORBIDDEN_FIELD.test('holder') && !FORBIDDEN_FIELD.test('confirm_token') && !FORBIDDEN_FIELD.test('message') && !FORBIDDEN_FIELD.test('address'));
  for (const n of ['content', 'text', 'body', 'plaintext', 'ciphertext', 'payload', 'message_text', 'private_key', 'signing_key', 'key_material', 'secret', 'secret_value', 'password', 'passphrase', 'credential_value', 'api_key', 'recovery_key', 'wrapped_key', 'holder', 'session', 'cookie']) assert.ok(FORBIDDEN_FIELD.test(n), n);
  for (const n of ['transport_password', 'mqtt_secret', 'backup_passphrase', 'node_session', 'user_content', 'raw_payload', 'cookie_jar', 'secret']) assert.ok(FORBIDDEN_FIELD.test(n), n);
  for (const n of ['contents', 'texture', 'bodies', 'confirm_token', 'message', 'address', 'credential', 'secrets', 'passwords', 'sessions', 'preview_id']) assert.equal(FORBIDDEN_FIELD.test(n), false, n);
  for (const n of ['messages', 'message', 'keys', 'key', 'secrets', 'secret', 'recovery', 'restore', 'devices', 'members', 'settings', 'observations', 'contacts', 'identities']) assert.ok(FORBIDDEN_SEGMENT.test(n), n);
  for (const n of ['accounts', 'fleets', 'audit', 'status', 'actions', 'previews', 'apply', 'backup', 'federation']) assert.equal(FORBIDDEN_SEGMENT.test(n), false, n);
});

test('propertyNames lists every property of every schema, at any depth', () => {
  assert.deepEqual([...propertyNames({ a: { properties: { x: { properties: { y: {} } }, z: {} } }, b: [{ properties: { w: {} } }] })].sort(), ['w', 'x', 'y', 'z']);
  const p = propertyNames(parse(readFileSync('admin-api/v1/openapi.yaml', 'utf8')).components);
  for (const n of ['address', 'confirm_token', 'effects', 'devices', 'credential', 'contact']) assert.ok(p.has(n), n);
  for (const n of p) assert.equal(FORBIDDEN_FIELD.test(n), false, n);
  assert.ok(!p.has('properties'));
});

// ---- the reference, directly
test('a preview writes nothing, carries a token bound to itself, and is good until its expiry and no longer', () => {
  const w = world();
  const p = preview(w, A, 'node.restart', 'node-1');
  assert.equal(p.status, 200);
  assert.match(p.body.confirm_token, /^ct_[0-9a-f]{32}$/);
  assert.equal(p.body.expires_at, w.now + PREVIEW_TTL_S);
  assert.equal(p.body.admin_rev, 0);
  assert.deepEqual([w.audit.length, w.events.length, w.rev, w.idem.size], [0, 0, 0, 0]);
  const q = preview(w, A, 'node.restart', 'node-1');
  assert.notEqual(p.body.confirm_token, q.body.confirm_token, 'a token belongs to its preview');
  const r = preview(w, 'u-admin2', 'node.restart', 'node-1');
  assert.notEqual(q.body.confirm_token, r.body.confirm_token);
  w.now += PREVIEW_TTL_S - 1;
  assert.equal(w.applyAction(A, p.body.preview_id, { idempotency_key: 'k', confirm_token: p.body.confirm_token }).status, 200);
  w.now += 1;
  assert.equal(w.applyAction(A, q.body.preview_id, { idempotency_key: 'k2', confirm_token: q.body.confirm_token }).error.code, 'preview_expired');
});

test('an apply checks in order: session, role, key, owner of the preview, replay, used, expired, stale, token, audit', () => {
  const w = world();
  const mk = (action = 'node.restart', target = 'node-1', actor = A) => preview(w, actor, action, target).body;
  const ap = (actor, id, key, token) => w.applyAction(actor, id, { idempotency_key: key, confirm_token: token });
  const p = mk();
  assert.equal(ap(undefined, p.preview_id, 'k', p.confirm_token).error.code, 'unauthenticated');
  assert.equal(ap('u-owner-a', p.preview_id, 'k', p.confirm_token).error.code, 'forbidden');
  assert.equal(ap(A, p.preview_id, '', p.confirm_token).error.code, 'bad_request');
  assert.equal(ap(A, p.preview_id, undefined, p.confirm_token).error.code, 'bad_request');
  assert.equal(ap(A, 'prv-99', undefined, p.confirm_token).error.code, 'bad_request', 'the key before the preview');
  assert.equal(ap('u-admin2', p.preview_id, 'k', p.confirm_token).error.code, 'preview_not_found');
  assert.equal(ap(A, 'prv-99', 'k', undefined).error.code, 'preview_not_found');
  // used before expired before stale before confirmation before audit
  w.auditDown = true;
  assert.equal(ap(A, p.preview_id, 'k', undefined).error.code, 'confirmation_required');
  assert.equal(ap(A, p.preview_id, 'k', 'ct_wrong').error.code, 'confirmation_invalid');
  assert.equal(ap(A, p.preview_id, 'k', p.confirm_token).error.code, 'unavailable');
  w.auditDown = false;
  w.runAction(A, 'zz', { action: 'source.pause', target_id: 'src-1' });
  assert.equal(ap(A, p.preview_id, 'k', undefined).error.code, 'stale_preview', 'stale before the token');
  w.now += PREVIEW_TTL_S;
  assert.equal(ap(A, p.preview_id, 'k', undefined).error.code, 'preview_expired', 'expired before stale');
  const q = mk();
  assert.equal(ap(A, q.preview_id, 'k', q.confirm_token).status, 200);
  const q2 = ap(A, q.preview_id, 'k', q.confirm_token);
  assert.equal(q2.status, 200);
  assert.equal(w.audit.length, 2, 'a replay does nothing again: the pause and the one apply');
  assert.equal(ap(A, q.preview_id, 'k2', q.confirm_token).error.code, 'preview_consumed', 'used before stale');
  const other = mk('node.restart', 'node-3');
  assert.equal(ap(A, other.preview_id, 'k', other.confirm_token).error.code, 'idempotency_conflict');
  w.now += PREVIEW_TTL_S;
  assert.equal(ap(A, q.preview_id, 'k2', undefined).error.code, 'preview_consumed', 'used before expired');
  assert.equal(ap(A, q.preview_id, 'k', undefined).status, 200, 'a replay before used');
});

test('a report does not move the revision, and the guards run again at the apply against what changed without this API', () => {
  const w = world({ fleets: { 'fl-c': { owners: ['u-both', 'u-owner-a'] } } });
  const p = preview(w, A, 'account.disable', 'u-both').body;
  for (const [kind, id, set] of [['node', 'node-1', { last_report_at: 5 }], ['source', 'src-1', { last_seen_at: 5 }], ['peer', 'peer-b', { last_converged_at: 5 }], ['backup', undefined, { running: true }], ['retention', undefined, { coverage_days: 7 }]]) { w.adjust(kind, id, set); assert.equal(w.rev, 0, kind); }
  w.adjust('fleet', 'fl-c', { owners: ['u-both'] });
  assert.equal(w.rev, 0);
  assert.equal(w.fleets['fl-c'].owners.length, 1);
  assert.equal(w.applyAction(A, p.preview_id, { idempotency_key: 'k0' }).error.code, 'confirmation_required', 'the token before the guards');
  assert.equal(w.applyAction(A, p.preview_id, { idempotency_key: 'k0', confirm_token: 'ct_x' }).error.code, 'confirmation_invalid');
  assert.equal(w.applyAction(A, p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).error.code, 'sole_owner');
  assert.equal(w.users['u-both'].disabled, undefined);
  assert.deepEqual([w.audit.length, w.events.length, w.previews.get(p.preview_id).consumed], [0, 0, false]);
  assert.deepEqual(w.invariants([]), []);
  w.adjust('device', 'dev-2', { assigned: 'u-user-1' });
  assert.equal(w.devices['dev-2'].assigned, 'u-user-1');
  const q = preview(w, A, 'account.disable', 'u-user-1').body;
  w.adjust('device', 'dev-4', { assigned: 'u-user-1' });
  assert.equal(w.applyAction(A, q.preview_id, { idempotency_key: 'k2', confirm_token: q.confirm_token }).error.code, 'stale_preview');
});

test('a replay returns a copy of the first answer: changing it changes nothing the contract remembers', () => {
  const w = world();
  const first = w.createFleet(A, 'k', { name: 'Barn', owner_id: 'u-user-2' });
  first.body.name = 'Changed';
  const again = w.createFleet(A, 'k', { name: 'Barn', owner_id: 'u-user-2' });
  assert.equal(again.body.name, 'Barn');
  again.body.name = 'Other';
  assert.equal(w.createFleet(A, 'k', { name: 'Barn', owner_id: 'u-user-2' }).body.name, 'Barn');
  assert.equal(w.createFleet(A, 'k', { name: 'Barn2', owner_id: 'u-user-2' }).error.code, 'idempotency_conflict');
  assert.equal(w.createFleet('u-admin2', 'k', { name: 'Barn', owner_id: 'u-user-2' }).body.id, 'fleet-2', 'a key is one account\'s');
  // a refusal is not remembered: the same key may be used for the corrected request
  assert.equal(w.createFleet(A, 'k3', { name: '', owner_id: 'u-user-2' }).error.code, 'invalid_value');
  assert.equal(w.createFleet(A, 'k3', { name: 'Fixed', owner_id: 'u-user-2' }).status, 201);
  assert.equal(w.createSource(A, 'k3', { name: 'S' }).error.code, 'idempotency_conflict', 'a key is for one request, and the fingerprint says which');
  assert.equal(w.createSource(A, 'k4', { name: 'S' }).status, 201);
  assert.equal(w.createSource(A, 'k4', { name: 'S' }).body.id, 'src-5');
  assert.equal(w.createSource(A, 'k4', { name: 'T' }).error.code, 'idempotency_conflict');
  assert.equal(w.runAction(A, 'k4', { action: 'source.pause', target_id: 'src-1' }).error.code, 'idempotency_conflict');
});

test('an id that is made is not one the world already has', () => {
  const w = world();
  assert.equal(w.createSource(A, 'k', { name: 'New one' }).body.id, 'src-5');
  assert.equal(w.createSource(A, 'k2', { name: 'New two' }).body.id, 'src-6');
  const x = world({ fleets: { 'fleet-1': { name: 'Taken', owners: ['u-owner-a'], members: [] } } });
  assert.equal(x.createFleet(A, 'k', { name: 'Fresh', owner_id: 'u-user-2' }).body.id, 'fleet-2');
  assert.equal(Object.keys(x.fleets).length, 5);
  assert.equal(x.fleets['fleet-1'].name, 'Taken');
});

test('a node is stale only after more than 900 seconds, and a source after more than 3600', () => {
  const w = world();
  const node = (set) => { w.adjust('node', 'node-1', set); return w.getNode(A, 'node-1').body.health; };
  assert.equal(node({ last_report_at: w.now - NODE_STALE_AFTER_S }), 'ok');
  assert.equal(node({ last_report_at: w.now - NODE_STALE_AFTER_S - 1 }), 'stale');
  assert.equal(node({ last_report_at: null }), 'unknown');
  assert.equal(node({ last_report_at: 0 }), 'stale');
  assert.equal(node({ last_report_at: 1 }), 'stale');
  assert.equal(node({ connectivity: 'unknown', last_report_at: w.now }), 'unknown');
  assert.equal(node({ connectivity: 'unreachable' }), 'down');
  assert.equal(node({ connectivity: 'unreachable', last_report_at: null }), 'down');
  const src = (set) => { w.adjust('source', 'src-1', set); return w.listSources(A).body.sources.find((s) => s.id === 'src-1').health; };
  assert.equal(src({ last_seen_at: w.now - SOURCE_STALE_AFTER_S }), 'ok');
  assert.equal(src({ last_seen_at: w.now - SOURCE_STALE_AFTER_S - 1 }), 'stale');
  assert.equal(src({ last_seen_at: null }), 'unknown');
  assert.equal(src({ last_seen_at: 0 }), 'stale');
  assert.equal(src({ state: 'paused', last_seen_at: w.now }), 'inactive');
  assert.equal(src({ state: 'retired' }), 'inactive');
  assert.equal(src({ state: 'active', last_seen_at: w.now }), 'ok');
});

test('a peer is isolated at more than 3600 seconds and not at 3600, a retired one never is, and what a retired peer holds is decided in order', () => {
  const w = world({ peers: {
    'peer-d': { state: 'retired', last_converged_at: 1, wiped: true, unreplicated_events: 0 }, 'peer-e': { state: 'retired', last_converged_at: 1, wiped: false, unreplicated_events: 1 },
    'peer-f': { state: 'retired', last_converged_at: 1, wiped: false, unreplicated_events: 0 }, 'peer-h': { state: 'retired', last_converged_at: 1, wiped: true, unreplicated_events: 3 },
    'peer-g': { state: 'retiring', last_converged_at: 1 }, 'peer-i': { state: 'active', alone: true },
  } });
  const peer = (id) => w.getFederationStatus(A).body.peers.find((p) => p.instance_id === id);
  w.adjust('peer', 'peer-c', { last_converged_at: w.now - ISOLATED_AFTER_S });
  assert.deepEqual([peer('peer-c').isolated, peer('peer-c').issues_grants, peer('peer-c').accepts_ingestion], [false, true, true]);
  w.adjust('peer', 'peer-c', { last_converged_at: w.now - ISOLATED_AFTER_S - 1 });
  assert.deepEqual([peer('peer-c').isolated, peer('peer-c').issues_grants, peer('peer-c').accepts_ingestion, peer('peer-c').authorization_age_s], [true, false, true, 3601]);
  assert.deepEqual([peer('peer-d').local_data, peer('peer-e').local_data, peer('peer-f').local_data, peer('peer-h').local_data, peer('peer-a').local_data, peer('peer-g').local_data], ['wiped', 'kept', 'awaiting_wipe', 'kept', 'present', 'present']);
  assert.deepEqual([peer('peer-d').owner_action, peer('peer-e').owner_action, peer('peer-f').owner_action, peer('peer-h').owner_action, peer('peer-a').owner_action], [null, 'export_by_hand', null, 'export_by_hand', null]);
  assert.deepEqual([peer('peer-d').isolated, peer('peer-d').accepts_ingestion, peer('peer-d').issues_grants], [false, false, false]);
  assert.deepEqual([peer('peer-g').accepts_ingestion, peer('peer-g').issues_grants, peer('peer-g').isolated], [true, false, true]);
  assert.deepEqual([peer('peer-i').last_converged_at, peer('peer-i').authorization_age_s, peer('peer-i').isolated, peer('peer-i').issues_grants], [null, 0, false, true]);
  assert.equal(peer('peer-a').self, true);
  assert.equal(peer('peer-b').self, false);
  assert.equal(w.getFederationStatus(A).body.isolated_after_s, 3600);
});

test('the deletion by time deletes only what is past its retention, with its memberships and messages, and waits while the audit is down', () => {
  const w = world({ fleets: { 'fl-a': { members: ['u-user-1', 'u-user-2', 'u-gone'], owners: ['u-owner-a', 'u-gone-admin'] } } });
  w.now = 3491999;
  assert.deepEqual(w.sweep(), { purged: [], messages_deleted: 0 });
  w.now = 3492000;
  w.auditDown = true;
  assert.deepEqual(w.sweep(), { purged: [], messages_deleted: 0 });
  assert.equal(Object.keys(w.users).length, 11);
  w.auditDown = false;
  assert.deepEqual(w.sweep(), { purged: ['u-gone', 'u-gone-admin'], messages_deleted: 1 });
  assert.deepEqual([w.fleets['fl-a'].members, w.fleets['fl-a'].owners], [['u-user-1', 'u-user-2'], ['u-owner-a']]);
  assert.deepEqual(w.messages.map((m) => m.id), ['msg-1', 'msg-2', 'msg-3', 'msg-5']);
  assert.equal(w.observations.length, 2, 'no observation is deleted with an account');
  assert.equal(w.users['u-gone'], undefined);
  assert.deepEqual(w.audit.map((a) => [a.actor_id, a.action, a.scope, a.subject_id]), [['system', 'account_purged', 'account', 'u-gone'], ['system', 'account_purged', 'account', 'u-gone-admin']]);
  assert.equal(w.rev, 2);
  assert.deepEqual(w.events.map((e) => [e.kind, e.op, e.entity_id]), [['membership', 'put', 'fl-a:u-gone'], ['user', 'tombstone', 'u-gone'], ['membership', 'put', 'fl-a:u-gone-admin'], ['user', 'tombstone', 'u-gone-admin']]);
  assert.equal(w.events[1].data, undefined);
  // an account that is enabled again is not deleted
  const x = world();
  assert.equal(x.runAction(A, 'k', { action: 'account.enable', target_id: 'u-gone' }).status, 200);
  x.now = 99999999;
  assert.deepEqual(x.sweep().purged, ['u-gone-admin']);
  assert.ok(x.users['u-gone']);
});

test('disabling an account revokes it, unassigns its devices, keeps its data and says all of it; enabling undoes the revocation and nothing else', () => {
  const w = world();
  const r = destroy(w, A, 'account.disable', 'u-user-1', 'k');
  assert.equal(r.status, 200);
  const u = w.users['u-user-1'];
  assert.deepEqual([u.disabled, u.disabled_at, u.purge_at, u.revocation_id], [true, w.now, w.now + 30 * DAY_S, 'revocation-1']);
  assert.deepEqual([w.devices['dev-1'].assigned, w.devices['dev-3'].assigned, w.devices['dev-2'].assigned], [null, null, 'u-user-2']);
  assert.equal(w.messages.length, 5);
  assert.equal(w.session('u-user-1'), null);
  assert.deepEqual(w.events.map((e) => [e.kind, e.entity_id]), [['revocation', 'revocation-1'], ['assignment', 'dev-1'], ['assignment', 'dev-3']]);
  assert.equal(w.runAction(A, 'k2', { action: 'account.enable', target_id: 'u-user-1' }).status, 200);
  assert.equal(w.users['u-user-1'].disabled, false);
  assert.deepEqual(Object.keys(w.users['u-user-1']).sort(), ['address', 'disabled']);
  assert.deepEqual(w.events.at(-1), { contract: 'mecon-federation/1.0.0-draft.1', deployment_id: 'dep-sample-1', origin: 'peer-a', origin_seq: 4, id: 'peer-a:4', kind: 'lift', entity_id: 'lift-revocation-1', op: 'put', lamport: 4, data: { revocation_id: 'revocation-1' } });
  assert.deepEqual(w.devices['dev-1'], { fleet: 'fl-a', assigned: null });
  assert.deepEqual(w.accountView('u-user-1'), { id: 'u-user-1', address: 'user-1@example.org', state: 'active', instance_admin: false, owned_fleets: [], assigned_devices: 0 });
});

test('roles of an account are what the federation contract carries: administrator, fleet owner, device user', () => {
  const w = world();
  assert.deepEqual(w.rolesOf('u-admin'), ['instance_admin']);
  assert.deepEqual(w.rolesOf('u-both'), ['instance_admin', 'fleet_owner', 'device_user']);
  assert.deepEqual(w.rolesOf('u-owner-a'), ['fleet_owner']);
  assert.deepEqual(w.rolesOf('u-user-3'), ['device_user']);
  assert.deepEqual(w.rolesOf('u-outsider'), []);
  const x = world({ devices: { 'dev-9': { fleet: 'fl-a', assigned: 'u-outsider' } } });
  assert.deepEqual(x.rolesOf('u-outsider'), ['device_user']);
  assert.deepEqual(x.rolesOf('u-nobody'), []);
  const m = world({ fleets: { 'fl-a': { members: ['u-user-1', 'u-user-2', 'u-outsider'] } } });
  assert.deepEqual(m.rolesOf('u-outsider'), ['device_user'], 'a member with no device is a device user');
});

test('only the enabled owners of a fleet count: the sole enabled owner of a fleet is not disabled', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-gone'] }, 'fl-b': { owners: ['u-owner-b', 'u-outsider'] } } });
  assert.deepEqual(w.soleOwned('u-owner-a'), ['fl-a']);
  assert.deepEqual(w.soleOwned('u-owner-b'), []);
  assert.deepEqual(w.soleOwned('u-outsider'), []);
  assert.deepEqual(w.soleOwned('u-both'), ['fl-c']);
  assert.deepEqual(w.soleOwned('u-user-1'), []);
  assert.deepEqual(w.ownedFleets('u-owner-b'), ['fl-b']);
  assert.deepEqual(w.enabledAdmins(), ['u-admin', 'u-admin2', 'u-both']);
  assert.deepEqual(w.assignedDevices('u-user-1'), ['dev-1', 'dev-3']);
  assert.equal(w.enabled('u-gone'), false);
  assert.equal(w.enabled('u-nobody'), false);
  assert.equal(w.enabled('u-admin'), true);
  assert.equal(w.isAdmin('u-gone-admin'), true);
  assert.equal(w.isAdmin('u-user-1'), false);
  assert.equal(w.isAdmin('u-nobody'), false);
});

test('the guards of each action: what it refuses, and in which order', () => {
  const w = world();
  const code = (action, target, actor = A) => { const r = w.plan(actor, action, target); return r.err ? r.err.error.code : 'ok'; };
  assert.equal(code('account.disable', A), 'self_target');
  assert.equal(code('account.disable', 'u-gone'), 'invalid_state');
  assert.equal(code('account.disable', 'u-nobody'), 'not_found');
  assert.equal(code('account.disable', 'u-both'), 'sole_owner');
  assert.equal(code('account.disable', 'u-user-1'), 'ok');
  assert.equal(code('account.enable', 'u-user-1'), 'invalid_state');
  assert.equal(code('account.enable', 'u-gone'), 'ok');
  assert.equal(code('account.grant_admin', 'u-admin2'), 'invalid_state');
  assert.equal(code('account.grant_admin', 'u-gone'), 'invalid_state');
  assert.equal(code('account.grant_admin', 'u-user-1'), 'ok');
  assert.equal(code('account.revoke_admin', 'u-user-1'), 'invalid_state');
  assert.equal(code('account.revoke_admin', A), 'ok');
  assert.equal(code('source.pause', 'src-3'), 'invalid_state');
  assert.equal(code('source.resume', 'src-1'), 'invalid_state');
  assert.equal(code('source.retire', 'src-1'), 'ok');
  assert.equal(code('node.drain', 'node-5'), 'action_not_applicable');
  assert.equal(code('node.drain', 'node-1'), 'ok');
  assert.equal(code('node.resume', 'node-1'), 'invalid_state');
  assert.equal(code('node.restart', 'node-4'), 'node_unreachable');
  assert.equal(code('node.restart', 'node-7'), 'node_unreachable');
  assert.equal(code('node.restart', 'node-1'), 'ok');
  assert.equal(code('node.rotate_credential', 'node-1'), 'action_not_applicable');
  assert.equal(code('node.rotate_credential', 'node-4'), 'node_unreachable');
  assert.equal(code('node.rotate_credential', 'node-3'), 'ok');
  assert.equal(code('node.remove', 'node-1'), 'use_peer_retirement');
  assert.equal(code('node.remove', 'node-3'), 'invalid_state');
  assert.equal(code('node.remove', 'node-4'), 'ok');
  assert.equal(code('backup.run', 'dep-sample-1'), 'ok');
  assert.equal(code('backup.run', 'dep-x'), 'not_found');
  for (const [action, a] of Object.entries(ACTIONS)) assert.equal(code(action, 'zz-none'), 'not_found', action);
  w.backup.running = true;
  assert.equal(code('backup.run', 'dep-sample-1'), 'backup_running');
  assert.equal(code('node.remove', 'node-4'), 'ok');
  assert.equal(w.exists('account', 'u-user-1') && w.exists('source', 'src-1') && w.exists('node', 'node-1') && w.exists('deployment', 'dep-sample-1'), true);
  assert.equal(w.exists('account', 'src-1') || w.exists('source', 'u-user-1') || w.exists('node', 'src-1') || w.exists('deployment', 'dep'), false);
});

test('an account that is the last enabled administrator keeps its role, a disabled one does not count, and a node that is draining or down may be removed', () => {
  const w = world({ users: { 'u-admin2': { admin: false }, 'u-both': { admin: false } } });
  assert.equal(w.plan(A, 'account.revoke_admin', A).err.error.code, 'last_admin');
  assert.equal(w.plan(A, 'account.revoke_admin', 'u-gone-admin').err, undefined);
  const x = world({ users: { 'u-both': { admin: false } } });
  assert.equal(x.plan(A, 'account.revoke_admin', A).err, undefined);
  assert.equal(x.inServiceBackends('node-1').length, 1);
  assert.equal(x.inServiceBackends('zz').length, 2);
  x.adjust('node', 'node-3', { admin_state: 'draining' });
  assert.equal(x.plan(A, 'node.remove', 'node-3').err, undefined);
  assert.equal(x.plan(A, 'node.remove', 'node-4').err, undefined);
  assert.equal(x.plan(A, 'node.remove', 'node-6').err.error.code, 'invalid_state');
});

test('the effective retention is the configured one up to 365 days, and a marker is kept for it and 30 days more', () => {
  const w = world();
  assert.equal(w.effectiveDays(1), 1);
  assert.equal(w.effectiveDays(364), 364);
  assert.equal(w.effectiveDays(365), 365);
  assert.equal(w.effectiveDays(366), 365);
  assert.equal(w.effectiveDays(5000), 365);
  w.adjust('retention', undefined, { coverage_days: 100 });
  assert.equal(preview(w, A, 'source.retire', 'src-1').body.effects.marker_kept_days, 130);
  w.adjust('retention', undefined, { coverage_days: 2000 });
  assert.equal(preview(w, A, 'source.retire', 'src-1').body.effects.marker_kept_days, 395);
});

test('the route of a path: a route with its method, another method, or no route at all', () => {
  const w = world();
  for (const [method, path] of ROUTES) assert.deepEqual(w.route(method, path.replace(/\{[a-z_]+\}/g, 'x1')), { status: 200, body: { routed: true } }, `${method} ${path}`);
  assert.equal(w.route('GET', '/accounts/x/y').status, 404);
  assert.equal(w.route('GET', '/accounts').status, 200);
  assert.equal(w.route('POST', '/accounts').status, 405);
  assert.equal(w.route('GET', '/actions/previews/p/apply').status, 405);
  assert.equal(w.route('POST', '/actions/previews/p/apply').status, 200);
  assert.equal(w.route('POST', '/actions/previews/p/applied').status, 404);
  assert.equal(w.route('GET', '/actions/previews/p/apply/x').status, 404);
  assert.equal(w.route('GET', '/').status, 404);
  assert.equal(w.route('GET', '/audit/').status, 200, 'a trailing slash is the same path');
  assert.equal(w.route('GET', '/status/federation').status, 200);
  assert.equal(w.route('GET', '/status/fed').status, 404);
  assert.equal(w.route('GET', '/fleets/x').status, 200);
  assert.equal(w.route('DELETE', '/fleets/x').error.code, 'method_not_allowed');
  assert.equal(w.route('GET', '/nope').error.code, 'not_found');
});

test('a fleet is made for an owner who is enabled, not an administrator with other accounts, and gives the owner a role', () => {
  const w = world();
  assert.equal(w.createFleet(A, 'k', { name: 'x', owner_id: A }).error.code, 'self_grant');
  assert.equal(w.createFleet(A, 'k', { name: 'x', owner_id: 'u-gone' }).error.code, 'invalid_value');
  assert.equal(w.createFleet(A, 'k', { name: 'x', owner_id: 'u-nobody' }).error.code, 'invalid_value');
  assert.equal(w.createFleet(A, 'k', { name: 'x'.repeat(65), owner_id: 'u-user-1' }).error.code, 'invalid_value');
  assert.equal(w.createFleet(A, 'k', { name: 1, owner_id: 'u-user-1' }).error.code, 'invalid_value');
  assert.equal(w.createFleet(A, 'k', { name: 'x'.repeat(64), owner_id: 'u-user-1' }).status, 201);
  assert.deepEqual(w.fleets['fleet-1'], { name: 'x'.repeat(64), owners: ['u-user-1'], members: [], sharing_observations: false });
  const alone = world({ users: Object.fromEntries(Object.keys(WORLD.users).filter((u) => u !== A).map((u) => [u, { disabled: true }])), fleets: { 'fl-a': { owners: [A] }, 'fl-b': { owners: [A] }, 'fl-c': { owners: [A] } } });
  assert.equal(alone.createFleet(A, 'k', { name: 'x', owner_id: A }).status, 201);
  assert.equal(alone.createFleet(A, 'k2', { name: 'x', owner_id: 'u-nobody' }).error.code, 'invalid_value');
  const two = world({ users: Object.fromEntries(Object.keys(WORLD.users).filter((u) => !['u-admin', 'u-user-1'].includes(u)).map((u) => [u, { disabled: true }])), fleets: { 'fl-a': { owners: [A] }, 'fl-b': { owners: [A] }, 'fl-c': { owners: [A] } } });
  assert.equal(two.createFleet(A, 'k', { name: 'x', owner_id: A }).error.code, 'self_grant');
  const none = world({ users: { 'u-admin': { disabled: true } } });
  assert.equal(none.createFleet('u-admin', 'k', { name: 'x', owner_id: 'u-admin' }).error.code, 'unauthenticated');
});

test('a source keeps a contact only when it opted in, and the answer and the list agree', () => {
  const w = world();
  const make = (body, key) => w.createSource(A, key, body);
  assert.equal(make({ name: 'a', contact: 'c@example.org' }, 'k1').body.contact, undefined);
  assert.equal(make({ name: 'b', contact: 'c@example.org', contact_opt_in: false }, 'k2').body.contact, undefined);
  assert.equal(make({ name: 'c', contact: 'c@example.org', contact_opt_in: true }, 'k3').body.contact, 'c@example.org');
  assert.equal(make({ name: 'd', contact_opt_in: true }, 'k4').body.contact, undefined);
  assert.equal(make({ name: 'e', contact_opt_in: 1 }, 'k5').error.code, 'invalid_value');
  assert.equal(make({ name: 'f', contact: '', contact_opt_in: true }, 'k6').error.code, 'invalid_value');
  assert.equal(make({ name: 'g', contact: 'x'.repeat(129), contact_opt_in: true }, 'k7').error.code, 'invalid_value');
  assert.equal(make({ name: 'h', contact: 'x'.repeat(128), contact_opt_in: true }, 'k8').status, 201);
  assert.equal(make({ name: 'i', contact: 5, contact_opt_in: false }, 'k9').status, 201);
  assert.equal(make({ name: 'i', contact: 5, contact_opt_in: true }, 'k10').error.code, 'invalid_value');
  assert.deepEqual(Object.keys(w.sources['src-5']), ['name', 'state', 'last_seen_at']);
  assert.equal(w.listSources(A).body.sources.find((s) => s.id === 'src-7').contact, 'c@example.org');
  assert.equal(make({ name: 'Public feed A' }, 'k11').error.code, 'already_exists');
  assert.equal(make({ name: '' }, 'k12').error.code, 'invalid_value');
  assert.equal(make({ name: 'y'.repeat(64) }, 'k13').status, 201);
  assert.equal(make({ name: 'y'.repeat(65) }, 'k14').error.code, 'invalid_value');
});

test('the audit pages in order, and what it holds is ids and no value', () => {
  const w = world();
  for (let i = 0; i < 7; i++) w.runAction(A, `p${i}`, { action: i % 2 === 0 ? 'source.pause' : 'source.resume', target_id: 'src-1' });
  assert.equal(w.readAudit(A, { limit: 3 }).body.entries.length, 3);
  assert.equal(w.readAudit(A, { limit: 3 }).body.next_after, 'aud-3');
  assert.equal(w.readAudit(A, { after: 'aud-3', limit: 3 }).body.next_after, 'aud-6');
  assert.equal(w.readAudit(A, { after: 'aud-6', limit: 3 }).body.next_after, null);
  assert.equal(w.readAudit(A, { limit: 7 }).body.next_after, null);
  assert.equal(w.readAudit(A, { limit: 6 }).body.next_after, 'aud-6');
  assert.equal(w.readAudit(A, { limit: PAGE_MAX }).body.entries.length, 7);
  assert.equal(w.readAudit(A, { limit: PAGE_MAX + 1 }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { limit: 0 }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { limit: 1.5 }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { after: 'aud-' }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { after: 'xaud-1' }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { after: 'aud-1 ' }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { after: 'x-1' }).error.code, 'invalid_value');
  assert.equal(w.readAudit(A, { after: 'aud-10' }).body.entries.length, 0);
  assert.equal(w.readAudit(A).body.entries.length, 7);
  const r = w.readAudit(A, { limit: 2 }).body.entries;
  r[0].action = 'changed';
  assert.equal(w.audit[0].action, 'source_paused', 'a read is a copy');
  for (const e of w.audit) assert.deepEqual(Object.keys(e).sort(), ['action', 'actor_id', 'at', 'id', 'request_id', 'scope', 'subject_id']);
});

test('the log events of both services are read on without a miss or a repeat, at every page size, and an answer is a copy', () => {
  for (const limit of [1, 2, 3, 4, 5, undefined]) {
    const w = world();
    const got = [];
    let since;
    for (let i = 0; i < 8; i++) {
      const b = w.readEvents(A, { since, limit }).body;
      got.push(...b.events.map((e) => `${e.service}:${e.ts}`));
      since = b.next_since;
    }
    assert.deepEqual(got, ['core:999000.25', 'core:999100', 'facade:999100.5', 'core:999300', 'facade:999300'], `limit ${limit}`);
  }
  const w = world();
  w.readEvents(A).body.events[0].fields.device = 'changed';
  assert.equal(w.log.core.events[0].fields.device, 'dev-1');
  assert.deepEqual(w.readEvents(A, { limit: 1, since: 999100 }).body.events.map((e) => e.ts), [999100.5]);
  assert.equal(w.readEvents(A, { limit: 5 }).body.next_since, 1000000, 'exactly full, with nothing left out');
  assert.equal(w.readEvents(A, { limit: 2, device: 'dev-1' }).body.next_since, 1000000, 'one service exactly full, with nothing left out');
  assert.equal(w.readEvents(A, { limit: 1, device: 'dev-1' }).body.next_since, 999000.25, 'one service full with one left out, and nothing from the other');
});

test('only an agent token with the admin area and no fleet reads the log events, and none while the core is down', () => {
  const read = (w, token, query = {}) => { const r = w.readEvents(A, query, token); return r.error?.code ?? r.status; };
  const ops = { areas: ['devices', 'admin'], fleet_id: null };
  const w = world();
  assert.equal(read(w, ops), 200);
  assert.equal(read(w, { areas: [], fleet_id: null }), 'forbidden');
  assert.equal(read(w, { ...ops, fleet_id: 'fl-a' }), 'forbidden');
  w.adjust('log', 'core', { up: false });
  assert.equal(read(w, undefined), 200);
  assert.equal(read(w, ops), 'unavailable');
  assert.equal(read(w, { ...ops, fleet_id: 'fl-a' }), 'unavailable', 'whether it names a fleet is not known');
  assert.equal(read(w, { areas: ['fleet'], fleet_id: null }), 'forbidden');
  assert.equal(read(w, ops, { limit: 0 }), 'invalid_value');
});

test('the page of an account\'s records is a copy, 200 when no limit is given, and an id like constructor is no account', () => {
  const w = world();
  const [first] = w.diagnostics['u-user-1'];
  w.diagnostics['u-user-1'] = Array.from({ length: 1001 }, (_, i) => ({ ...first, id: `dia-1-${i}` }));
  const page = w.readAccountDiagnostics(A, 'u-user-1').body;
  assert.equal(page.records.length, 200);
  assert.equal(page.next_after, 'dia-1-199');
  assert.equal(w.readAccountDiagnostics(A, 'u-user-1', { limit: 1000 }).body.records.length, 1000);
  page.records[0].path = '/changed';
  assert.equal(w.diagnostics['u-user-1'][0].path, '/conversations');
  for (const id of ['constructor', '__proto__']) assert.equal(w.readAccountDiagnostics(A, id).error.code, 'not_found');
  w.users.constructor = { address: 'c@example.org' };
  assert.deepEqual(w.readAccountDiagnostics(A, 'constructor').body.records, []);
});

test('an invariant is checked after every step: an owner, an administrator, a literal, an action and a scope of the contract', () => {
  const w = world();
  assert.deepEqual(w.invariants(['NOT-THERE']), []);
  w.fleets['fl-a'].owners = ['u-gone'];
  assert.match(w.invariants([]).join(), /fleet fl-a has no enabled owner/);
  w.fleets['fl-a'].owners = [];
  assert.match(w.invariants([]).join(), /fleet fl-a has no enabled owner/);
  w.fleets['fl-a'].owners = ['u-owner-a'];
  for (const u of ['u-admin', 'u-admin2', 'u-both']) w.users[u].admin = false;
  assert.match(w.invariants([]).join(), /no enabled Instance Admin/);
  w.users['u-admin'].admin = true;
  w.users['u-admin'].disabled = true;
  assert.match(w.invariants([]).join(), /no enabled Instance Admin/);
  w.users['u-admin'].disabled = false;
  assert.deepEqual(w.invariants([]), []);
  w.audit.push({ id: 'aud-9', action: 'message_read', scope: 'planet', note: 'LEAK-1' });
  const bad = w.invariants(['LEAK-1']).join();
  assert.match(bad, /literal is in the audit/);
  assert.match(bad, /audit action message_read is not in the contract/);
  assert.match(bad, /audit scope planet is not in the contract/);
  const x = world();
  x.events.push({ note: 'LEAK-2' });
  assert.match(x.invariants(['LEAK-2']).join(), /literal/);
  const y = world();
  const p = preview(y, A, 'node.restart', 'node-1');
  y.previews.get(p.body.preview_id).effects.note = 'LEAK-3';
  assert.match(y.invariants(['LEAK-3']).join(), /literal/);
  const z = world();
  z.createFleet(A, 'k', { name: 'LEAK-4', owner_id: 'u-user-1' });
  assert.match(z.invariants(['LEAK-4']).join(), /literal/);
  const q = world();
  q.idem.set('x', { fingerprint: 'f', response: { status: 200, body: { note: 'LEAK-5' } } });
  assert.match(q.invariants(['LEAK-5']).join(), /literal/, 'a literal that is only in a stored answer');
  assert.deepEqual(z.invariants([]), []);
});

test('an error says its status, is retryable only when the audit is down, and names its request', () => {
  const w = world();
  for (const [code, status] of Object.entries(ERRORS)) {
    const r = w.fail(code);
    assert.equal(r.status, status, code);
    assert.deepEqual(Object.keys(r.error), ['code', 'message', 'request_id', 'retryable'], code);
    assert.equal(r.error.retryable, code === 'unavailable', code);
    assert.equal(r.error.code, code);
    assert.equal(r.error.message, code.replaceAll('_', ' '));
  }
  assert.equal(w.fail('forbidden').error.request_id, 'req-2'.replace('2', String(Object.keys(ERRORS).length + 1)));
  assert.equal(w.fail('forbidden', 'because').error.message, 'because');
});

test('a view is a copy: changing what a read returned changes nothing of the world', () => {
  const w = world({ nodes: { 'node-3': { last_action: { action: 'node.restart', state: 'requested', at: 5 } } } });
  w.fleets['fl-x'] = { name: 'No sharing field', owners: ['u-owner-a'], members: [] };
  assert.equal(w.getFleet(A, 'fl-x').body.sharing_observations, false, 'a fleet that says nothing of sharing shares nothing');
  const f = w.getFleet(A, 'fl-a').body;
  f.owners.push('u-user-1');
  assert.deepEqual(w.fleets['fl-a'].owners, ['u-owner-a']);
  const n = w.getNode(A, 'node-3').body;
  n.last_action.state = 'changed';
  assert.equal(w.nodes['node-3'].last_action.state, 'requested');
  const p = preview(w, A, 'account.disable', 'u-user-1');
  p.body.effects.devices_unassigned.push('dev-9');
  assert.deepEqual(w.previews.get(p.body.preview_id).effects.devices_unassigned, ['dev-1', 'dev-3']);
  const list = w.listAccounts(A).body.accounts;
  list[0].owned_fleets.push('x');
  assert.deepEqual(w.ownedFleets('u-admin'), []);
});

test('the world is copied, so that a Deployment made from it changes nothing of it', () => {
  const w = new AdminDeployment(WORLD);
  assert.equal(w.runAction(A, 'k', { action: 'account.enable', target_id: 'u-gone' }).status, 200);
  assert.equal(w.createFleet(A, 'k2', { name: 'Barn', owner_id: 'u-user-2' }).status, 201);
  assert.equal(WORLD.users['u-gone'].disabled, true);
  assert.equal(Object.keys(WORLD.fleets).length, 3);
  assert.equal(JSON.stringify(WORLD).includes('Barn'), false);
});

test('an id that is a property of every object is not a thing of the world', () => {
  const w = world();
  for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(w.getAccount(A, id).status, 404, id);
    assert.equal(w.getFleet(A, id).status, 404, id);
    assert.equal(w.getNode(A, id).status, 404, id);
    assert.equal(w.session(id), null, id);
    assert.equal(w.enabled(id), false, id);
    assert.equal(w.listAccounts(id).status, 401, id);
    assert.equal(w.createFleet(A, `k${id}`, { name: 'x', owner_id: id }).error.code, 'invalid_value', id);
    for (const [action, a] of Object.entries(ACTIONS)) assert.equal(preview(w, A, action, id).status, a.destructive ? 404 : 422, `${action} ${id}`);
    assert.equal(w.runAction(A, `r${id}`, { action: id, target_id: 'u-gone' }).error.code, 'invalid_value', id);
    assert.equal(w.previewAction(A, { action: id, target_id: 'u-gone' }).error.code, 'invalid_value', id);
  }
  for (const body of [{ action: ['account.enable'], target_id: 'u-gone' }, { action: 5, target_id: 'u-gone' }, { action: undefined, target_id: 'u-gone' }, {}, undefined, { action: 'account.enable', target_id: ['u-gone'] }, { action: 'account.enable', target_id: 5 }]) {
    assert.equal(w.runAction(A, 'k', body).error?.code, 'invalid_value', JSON.stringify(body));
    assert.equal(w.previewAction(A, body).error?.code, 'invalid_value', JSON.stringify(body));
  }
  const x = world();
  x.sources['constructor'] = { name: 'odd', state: 'active', last_seen_at: null };
  assert.equal(x.createSource(A, 'k', { name: 'Fresh' }).body.id, 'src-5');
});

test('the stable parts of a view: an account, a source, a node and a backup', () => {
  const w = world();
  assert.deepEqual(w.accountView('u-gone'), { id: 'u-gone', address: 'gone@example.org', state: 'disabled', instance_admin: false, owned_fleets: [], assigned_devices: 0, disabled_at: 900000, purge_at: 3492000 });
  assert.deepEqual(w.sourceView('src-4'), { id: 'src-4', name: 'Public feed D', state: 'active', health: 'unknown', last_seen_at: null });
  assert.deepEqual(w.nodeView('node-7'), { id: 'node-7', kind: 'connector', label: 'Connector two', connectivity: 'unknown', version: '0.4.0', last_report_at: null, health: 'unknown', admin_state: 'in_service', serves_count: 0, credential: { state: 'unset' } });
  assert.deepEqual(w.nodeView('node-3').credential, { state: 'set', rotated_at: 500000 });
  assert.deepEqual(w.nodeView('node-1').credential, undefined);
  assert.equal(w.nodeView('node-2').serves_count, 2);
  assert.deepEqual(w.getBackup(A).body, { enabled: true, interval_hours: 24, last_run_at: 900000, last_result: 'succeeded', running: false, next_due_at: 986400, offhost_credential: { state: 'set' } });
  w.adjust('backup', undefined, { enabled: false, offhost_set: false });
  assert.deepEqual([w.getBackup(A).body.next_due_at, w.getBackup(A).body.offhost_credential], [null, { state: 'unset' }]);
  assert.deepEqual(w.getRetention(A).body, { observations_days: { configured: 365, effective: 365 }, coverage_days: { configured: 365, effective: 365 }, disabled_account_days: 30, marker_days: 30, max_days: 365 });
  assert.deepEqual(w.getBrokerStatus(A).body.brokers.map((b) => b.id), ['node-3', 'node-4']);
  assert.deepEqual(w.getProxyStatus(A).body.proxies.map((b) => [b.id, b.tunnel, b.routes]), [['node-6', 'registered', 6]]);
  assert.deepEqual(w.getCapabilities(A).body.limits, { preview_ttl_s: 300, page_default: 50, page_max: 100 });
  const r = w.getBrokerStatus(A).body.brokers[0].devices;
  r.online = 99;
  assert.equal(w.nodes['node-3'].devices.online, 3, 'a view is a copy');
  const rotated = world();
  destroy(rotated, A, 'node.rotate_credential', 'node-3', 'k');
  assert.equal(rotated.secrets['node-3.credential'], 'rotated-credential-1');
  assert.deepEqual(rotated.secretValues().length, 4);
  assert.equal(rotated.nodeView('node-3').credential.rotated_at, rotated.now);
});

test('the helpers: subset and the merge of a world', () => {
  assert.equal(subset({ a: 1 }, { a: 1, b: 2 }), true);
  assert.equal(subset({ a: 1 }, { a: 2 }), false);
  assert.equal(subset({ a: 1 }, {}), false);
  assert.equal(subset([1, 2], [1, 2]), true);
  assert.equal(subset([1], [1, 2]), false);
  assert.equal(subset([{ a: 1 }], [{ a: 1, b: 2 }]), true);
  assert.equal(subset({ a: [] }, { a: [] }), true);
  assert.equal(subset(null, null), true);
  assert.equal(subset({ a: null }, { a: 0 }), false);
  assert.equal(subset({ a: 1 }, null), false);
  assert.equal(subset([1], { 0: 1 }), false);
  const base = { a: { b: 1, c: [1, 2] }, d: 5 };
  assert.deepEqual(mergeWorld(base, { a: { c: [3] }, e: 7 }), { a: { b: 1, c: [3] }, d: 5, e: 7 });
  assert.deepEqual(base, { a: { b: 1, c: [1, 2] }, d: 5 });
});

// ---- the validator refuses what it must
test('a case that could prove nothing is refused', () => {
  refuses(editCases('access', (f) => { delete findCase(f, 'acc-07').steps[0].expect; }), /a request with no expectation/, 'a request with no expectation');
  refuses(editCases('access', (f) => { findCase(f, 'acc-05').steps.push({ do: 'world', change: 'audit', down: false }); }), /does not end on an assertion/, 'a case that ends on a world step');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').rules = ['ad-nonexistent']; }), /cites a rule that does not exist/, 'a rule that does not exist');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').steps[0].expect.status = 200; }), /status 404, expected 200/, 'a wrong status');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').steps[0].expect.code = 'forbidden'; }), /error not_found, expected forbidden/, 'a wrong code');
  refuses(editCases('access', (f) => { findCase(f, 'acc-02').steps[0].expect.retryable = true; }), /retryable/, 'a wrong retryable flag');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').id = 'acc-06'; }), /id repeats/, 'an id that repeats');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').steps[0].method = 'POST'; findCase(f, 'acc-07').steps[0].path = '/accounts'; }), /is not found, expected|status 405, expected 404/, 'a route that is the contract\'s');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').steps[0] = { ...findCase(f, 'acc-07').steps[0], method: 'GET', path: '/accounts', expect: { status: 200 } }; }), /is a route of the contract/, 'a route step that is a route');
  refuses(editCases('access', (f) => { findCase(f, 'acc-06').steps.at(-1).expect.count = 7; }), /expected 7/, 'a wrong count of a peek');
  refuses(editCases('access', (f) => { findCase(f, 'acc-06').steps.at(-1).expect.items[0].id = 'msg-9'; }), /messages\[0\]/, 'a wrong item of a peek');
  refuses(editCases('access', (f) => { delete findCase(f, 'acc-06').steps.at(-1).expect; }), /a peek that asserts nothing/, 'a peek that asserts nothing');
  refuses(editCases('access', (f) => { findCase(f, 'acc-06').steps.at(-1).what = 'planet'; }), /unknown peek/, 'an unknown peek');
  refuses(editCases('access', (f) => { findCase(f, 'acc-06').steps.at(-1).expect.last = { id: 'msg-9' }; }), /the last of messages has id/, 'a wrong last item');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-11').steps[0] = { do: 'sweep' }; }), /a sweep that asserts nothing/, 'a sweep that asserts nothing');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-11').steps[0].expect = { purged: ['u-x'] }; }), /expected \{"purged":\["u-x"\]\}/, 'a wrong sweep');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-02').steps[0].change = 'planet'; }), /cases\/accounts.json/, 'an unknown world change');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[0].expect.ids = ['u-admin']; }), /ids \[/, 'wrong ids');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[0].expect.items['u-admin'].address = 'x'; }), /item u-admin is/, 'a wrong item');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[0].expect.items['u-nobody'] = { id: 'x' }; }), /item u-nobody is undefined/, 'an item that is missing');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[1].expect.absent = ['id']; }), /the answer has id/, 'an absent field that is there');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[1].expect.body = { id: 'u-x' }; }), /expected \{"id":"u-x"\}/, 'a wrong body');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[1].expect.code = 'not_found'; }), /expected error not_found, got 200/, 'an error expected and not given');
  refuses(editCases('access', (f) => { findCase(f, 'acc-04').steps[0].expect.exact_keys = ['id']; }), /a fleet has the fields/, 'exact keys');
  refuses(editCases('audit', (f) => { findCase(f, 'aud-02').steps[5].expect.count = 3; }), /2 items, expected 3/, 'a wrong count');
  refuses(editCases('access', (f) => { findCase(f, 'acc-02').steps[0].op = 'planet'; }), /operation planet|cases\/access.json/, 'an unknown operation');
  refuses(editCases('access', (f) => { findCase(f, 'acc-02').steps[0].do = 'planet'; }), /cases\/access.json|unknown step/, 'an unknown step');
  refuses(editCases('fleets', (f) => { findCase(f, 'flt-03').steps[0].schema_invalid = undefined; }), /does not match CreateFleetRequest/, 'a request that is not valid and not marked');
  refuses(editCases('fleets', (f) => { findCase(f, 'flt-01').steps[0].schema_invalid = true; }), /marked schema_invalid, and the schema accepts it/, 'a request marked invalid that is valid');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-01').steps[0].schema_invalid = true; }), /schema_invalid on a step with no request body/, 'schema_invalid with no body');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-03').steps[3].confirm = undefined; }), /confirmation_required|status 428/, 'a missing token');
  refuses(editCases('accounts', (f) => { findCase(f, 'acct-03').steps[0].expect.body.effects.retention_days = 31; }), /expected \{"preview_id"/, 'a wrong effect');
});

/** Drops from every case file the steps `gone` names; a case left with no step is dropped too. */
const dropSteps = (gone) => (rj, wj) => {
  for (const name of ['access', 'accounts', 'actions', 'audit', 'backup', 'diagnostics', 'fleets', 'infra', 'sources', 'status']) {
    const f = rj(`cases/${name}.json`);
    for (const c of f.cases) c.steps = c.steps.filter((st) => !gone(st));
    f.cases = f.cases.filter((c) => c.steps.length > 0);
    wj(`cases/${name}.json`, f);
  }
};
const editWorld = (fn) => (rj, wj) => { const w = rj('cases/world.json'); fn(w.world); wj('cases/world.json', w); };

test('what no case asserts is named: an error code, an operation, a declared status, an audit action, a health, an event kind, a peek', () => {
  refuses(dropSteps((st) => st.expect?.code === 'method_not_allowed'), /no case asserts the error code method_not_allowed/, 'an error code');
  refuses(dropSteps((st) => st.op === 'getRetention'), /no case calls getRetention/, 'an operation');
  refuses(dropSteps((st) => st.op === 'getAccount' && st.expect?.status === 404), /getAccount declares 404 and no case produces it/, 'a declared status');
  refuses(dropSteps((st) => st.body?.action === 'backup.run'), /no case writes the audit entry backup_requested/, 'an audit action');
  refuses(dropSteps((st) => st.body?.action === 'account.enable'), /no case makes a federation event lift:put/, 'an event kind');
  refuses(dropSteps((st) => st.body?.action === 'source.pause'), /no case runs source.pause/, 'a direct action');
  refuses(dropSteps((st) => st.body?.action === 'node.remove' || st.expect?.body?.action === 'node.remove'), /no case previews and applies node.remove/, 'a previewed action');
  refuses(dropSteps((st) => st.what === 'devices'), /no case reads the devices/, 'a peek');
  refuses(dropSteps((st) => st.what === 'events'), /no case reads the events/, 'a peek of events');
  refuses(dropSteps((st) => st.what === 'audit'), /no case reads the audit/, 'a peek of the audit');
  refuses(dropSteps((st) => st.what === 'messages'), /no case reads the messages/, 'a peek of messages');
  const nodes = withCopy(dropSteps((st) => st.op === 'getNode' || st.op === 'listNodes'));
  for (const h of ['ok', 'stale', 'down', 'unknown']) assert.match(nodes.messages, new RegExp(`no case shows a node as ${h}`), `a node that is ${h}`);
  const sources = withCopy(dropSteps((st) => st.op === 'listSources'));
  for (const h of ['ok', 'stale', 'unknown', 'inactive']) assert.match(sources.messages, new RegExp(`no case shows a source as ${h}`), `a source that is ${h}`);
});

test('an unexercised rule, error code, action, audit action, health, event kind or peek is refused', () => {
  refuses((rj, wj, dir, readText, writeText) => { const p = rj('profile.json'); p.rules.push({ id: 'ad-unused', text: 'A rule that no case exercises, which the validator refuses.' }); wj('profile.json', p); writeText('README.md', `${readText('README.md')}\n- \`ad-unused\`: stated.\n`); }, /no case exercises the rule ad-unused/, 'an unused rule');
  refuses((rj, wj) => { const p = rj('profile.json'); p.rules = p.rules.filter((r) => r.id !== 'ad-route'); wj('profile.json', p); }, /cites a rule that does not exist: ad-route/, 'a rule that cases cite and the profile does not have');
  refuses((rj, wj) => { const p = rj('profile.json'); p.decisions[0].rules = ['ad-zzz']; wj('profile.json', p); }, /decision dc-placement cites a rule that does not exist/, 'a decision citing a rule that does not exist');
  refuses((rj, wj) => { const p = rj('profile.json'); p.rules.push({ ...p.rules[0] }); wj('profile.json', p); }, /rule id repeats/, 'a repeated rule');
});

test('a document that could carry content, a credential or a key is refused, and so is a route that is not the reference\'s', () => {
  const edit = (fn) => (rj, wj, dir, readText, writeText) => { const d = parse(readText('openapi.yaml')); fn(d); writeText('openapi.yaml', JSON.stringify(d)); };
  refuses(edit((d) => { d.paths['/events'].get.security.pop(); }), /readEvents: not secured by the session cookie or an agent token/, 'the events without a token');
  refuses(edit((d) => { d.paths['/audit'].get.security.push({ agentToken: [] }); }), /readAudit: not secured by the session cookie alone/, 'the audit with a token');
  for (const [name, key, value] of [['limit', 'maximum', 5000], ['limit', 'default', 100]]) refuses(edit((d) => { d.paths['/events'].get.parameters.find((p) => p.name === name).schema[key] = value; }), /event limits differ/, `event ${name} ${key}`);
  for (const name of ['device', 'request_id']) refuses(edit((d) => { d.paths['/events'].get.parameters.find((p) => p.name === name).schema.maxLength = 500; }), /event filters differ/, `event ${name}`);
  refuses(edit((d) => { d.components.schemas.AccountView.properties.messages_text = { type: 'string' }; d.components.schemas.AccountView.properties.content = { type: 'string' }; }), /property named content/, 'a content field');
  refuses(edit((d) => { d.components.schemas.NodeView.properties.password = { type: 'string' }; }), /property named password/, 'a password field');
  refuses(edit((d) => { d.components.schemas.Backup.properties.recovery_key = { type: 'string' }; }), /property named recovery_key/, 'a recovery key field');
  for (const name of ['transport_password', 'mqtt_secret', 'backup_passphrase', 'node_session', 'message_text', 'api_key', 'admin_cookie']) refuses(edit((d) => { d.components.schemas.NodeView.properties[name] = { type: 'string' }; }), new RegExp(`property named ${name}`), `a field named ${name}`);
  refuses(edit((d) => { d.components.schemas.Backup.properties.holder = { type: 'string' }; }), /property named holder/, 'a holder field');
  refuses(edit((d) => { d.paths['/messages'] = { get: d.paths['/accounts'].get }; }), /routes differ/, 'a route that the reference does not have');
  refuses(edit((d) => { delete d.paths['/retention']; }), /routes differ/, 'a route the document lacks');
  refuses(edit((d) => { d.paths['/accounts'].delete = d.paths['/accounts'].get; }), /routes differ/, 'a method the reference does not have');
  refuses(edit((d) => { delete d.paths['/accounts'].get.responses['403']; }), /401 and 403 are not both declared/, 'no 403');
  refuses(edit((d) => { delete d.paths['/accounts'].get.responses['401']; }), /401 and 403 are not both declared/, 'no 401');
  refuses(edit((d) => { delete d.paths['/accounts'].get.security; }), /not secured by the session cookie/, 'no security');
  refuses(edit((d) => { d.paths['/accounts'].get.security = [{ sessionCookie: ['x'] }]; }), /not secured by the session cookie/, 'security with a scope');
  refuses(edit((d) => { d.paths['/sources'].post.parameters = d.paths['/sources'].post.parameters.filter((p) => !JSON.stringify(p).includes('IdempotencyKey')); }), /no Idempotency-Key/, 'no key on a creation');
  refuses(edit((d) => { d.paths['/actions'].post.parameters = d.paths['/actions'].post.parameters.filter((p) => !JSON.stringify(p).includes('Csrf')); }), /no CSRF token/, 'no CSRF token');
  refuses(edit((d) => { delete d.paths['/fleets'].post.responses['503']; }), /not fail-closed on the audit/, 'no 503 on a write');
  refuses(edit((d) => { d.components.schemas.Error.properties.code.enum = d.components.schemas.Error.properties.code.enum.slice(1); }), /Error codes differ/, 'error codes');
  refuses(edit((d) => { d.components.schemas.AuditEntry.properties.action.enum = d.components.schemas.AuditEntry.properties.action.enum.slice(1); }), /audit actions differ/, 'audit actions');
  refuses(edit((d) => { d.components.schemas.AuditEntry.properties.scope.enum = ['account']; }), /audit scopes differ/, 'audit scopes');
  refuses(edit((d) => { d.components.schemas.ActionName.enum = d.components.schemas.ActionName.enum.slice(1); }), /actions differ/, 'actions');
  refuses(edit((d) => { d.components.schemas.NodeView.properties.kind.enum = ['backend']; }), /node kinds differ/, 'node kinds');
  refuses(edit((d) => { d.components.schemas.NodeView.properties.health.enum = ['ok']; }), /node health differs/, 'node health');
  refuses(edit((d) => { d.components.schemas.SourceView.properties.health.enum = ['ok']; }), /source health differs/, 'source health');
  refuses(edit((d) => { d.components.schemas.Capabilities.properties.actions.items.properties.target.enum = ['account']; }), /action targets differ/, 'action targets');
  refuses(edit((d) => { d.components.schemas.RetentionDays.properties.effective.maximum = 400; }), /effective retention maximum differs/, 'retention maximum');
  refuses(edit((d) => { d.paths['/audit'].get.parameters.find((p) => p.name === 'limit').schema.maximum = 500; }), /audit page maximum differs/, 'page maximum');
  refuses(edit((d) => { d.info.version = '9.9.9'; }), /openapi.yaml version 9.9.9 is not/, 'the version');
  refuses(edit((d) => { d.components.schemas.AuditEntry.additionalProperties = true; }), /AuditEntry must refuse/, 'a document audit entry that lets a value in');
  refuses(edit((d) => { d.components.schemas.AuditEntry.properties.action.enum = [...d.components.schemas.AuditEntry.properties.action.enum, 'message_read']; }), /audit actions differ|AuditEntry must refuse/, 'a document audit entry that lets another action in');
});

test('a profile that differs from the reference, or that widens a power, is refused', () => {
  const edit = (fn) => (rj, wj) => { const p = rj('profile.json'); fn(p); wj('profile.json', p); };
  refuses(edit((p) => { p.version = '1.0.0'; }), /profile.json version/, 'the version');
  refuses(edit((p) => { p.agent_token_areas.readAudit = 'admin'; }), /agent token areas differ/, 'a token on another operation');
  refuses(edit((p) => { p.principal = 'fleet_owner'; }), /does not match profile.schema.json/, 'the principal');
  refuses((rj, wj) => { const p = rj('profile.json'); p.principal = 'fleet_owner'; wj('profile.json', p); const s = rj('profile.schema.json'); s.properties.principal = { const: 'fleet_owner' }; wj('profile.schema.json', s); }, /principal differs from the reference/, 'a principal the schema lets in');
  refuses(edit((p) => { p.settings_principals = p.settings_principals.slice(1); }), /principals or scopes differ from the settings contract/, 'principals');
  refuses(edit((p) => { p.settings_scopes = p.settings_scopes.slice(1); }), /principals or scopes differ from the settings contract/, 'scopes');
  refuses(edit((p) => { p.admin_fleet_read.push('defaults.radio.preset'); }), /fleet read differs/, 'the fleet read');
  refuses(edit((p) => { p.fleet_fields['fleet.name'] = 'title'; }), /fleet read differs/, 'the fleet fields');
  refuses(edit((p) => { p.actions['account.enable'].destructive = true; }), /actions differ/, 'an action');
  refuses(edit((p) => { p.node_action_kinds['node.drain'].push('proxy'); }), /actions differ/, 'node kinds of an action');
  refuses(edit((p) => { p.audit_actions.pop(); }), /audit actions differ/, 'audit actions');
  refuses(edit((p) => { p.audit_scopes.pop(); }), /audit actions differ/, 'audit scopes');
  refuses(edit((p) => { p.errors.forbidden = 404; }), /errors or routes differ/, 'errors');
  refuses(edit((p) => { p.routes.pop(); }), /errors or routes differ/, 'routes');
  refuses(edit((p) => { p.parameters.page_max = 200; }), /parameters differ/, 'parameters');
  refuses(edit((p) => { p.routes.push(['GET', '/messages']); }), /errors or routes differ|names what no route/, 'a route to messages');
  refuses(edit((p) => { p.actions['source.pause'].target = 'fleet'; }), /acts on fleet|actions differ|does not match profile.schema.json/, 'an action on a fleet');
  refuses(edit((p) => { p.builds_on.planet = 'planet/v1'; }), /builds_on.planet: planet\/v1 is not a contract directory/, 'a contract that does not exist');
  refuses(edit((p) => { delete p.builds_on.settings_scopes; }), /does not build on the settings contract/, 'not building on the settings contract');
  refuses(edit((p) => { p.status = 5; }), /does not match profile.schema.json/, 'a profile that is not valid');
});

test('the generated texts and the world carry no private name, issue number, host name or token, and state every file, rule, decision, answer and open choice', () => {
  const text = (name, fn) => (rj, wj, dir, readText, writeText) => writeText(name, fn(readText(name)));
  refuses(text('README.md', (t) => `${t}\nSee ${'#'}${'12'} for more.\n`), /issue-style number reference/, 'an issue number');
  refuses(text('README.md', (t) => `${t}\nSee the F${'2'} host.\n`), /private name/, 'a private name');
  refuses(text('README.md', (t) => `${t}\nSee https://admin.${'mecon'}.cloud now.\n`), /private name|host name/, 'a private domain');
  refuses(text('README.md', (t) => `${t}\nSee https://admin.example.com now.\n`), /host name that is not reserved: admin.example.com/, 'a host name');
  refuses(text('README.md', (t) => `${t}\nAuthorization: Bearer abcdef0123456789\n`), /literal token/, 'a token');
  refuses(text('README.md', (t) => `${t}\nHome /Us${'ers'}/x\n`), /private name/, 'a home path');
  assert.equal(withCopy((rj, wj, dir, readText, writeText) => writeText('README.md', `${readText('README.md')}\nSee admin.example.org and a.test and b.invalid and c.example and 1.2.3 and notes.md.\n`)).failures, 0, 'reserved names are not a problem');
});

test('a README that leaves out a file, a rule, a decision, an answer or the open choice is refused', () => {
  const text = (fn) => (rj, wj, dir, readText, writeText) => writeText('README.md', fn(readText('README.md')));
  refuses(text((t) => t.replaceAll('`cases/access.json`', 'x')), /does not reference cases\/access.json/, 'a case file');
  refuses(text((t) => t.replaceAll('`fixtures/backup.json`', 'x')), /does not reference fixtures\/backup.json/, 'a fixture');
  refuses(text((t) => t.replaceAll('`ad-route`', 'x')), /does not state the rule ad-route/, 'a rule');
  refuses(text((t) => t.replaceAll('`dc-no-restore`', 'x')), /does not state the decision dc-no-restore/, 'a decision');
  refuses(text((t) => t.replaceAll('"No, keep its data"', 'x')), /does not state the decision dd-retired-returns with its answer/, 'an answer');
  refuses(text((t) => t.replace('## Open choices for the owner', '## Open choices')), /no "Open choices for the owner" section/, 'the section');
});

test('an open choice that is added is stated in the README, and none may be left out', () => {
  refuses((rj, wj) => { const p = rj('profile.json'); p.open_choices.push({ id: 'oc-throwaway', question: 'A throwaway question?', options: ['One', 'Two'], recommendation: 'One.' }); wj('profile.json', p); }, /does not state the open choice oc-throwaway/, 'an unstated open choice');
  refuses((rj, wj) => { const p = rj('profile.json'); p.decided.push({ id: 'dd-throwaway', date: '2026-12-03', question: 'A throwaway decided question?', answer: 'Yes', effect: 'None.', by: 'owner' }); wj('profile.json', p); }, /does not state the decision dd-throwaway/, 'an unstated decided answer');
  const { check } = buildContext();
  assert.ok(check.AuditStandalone && check.AuditEntry && check.Error);
});

test('the examples: the golden entry fits both schemas and each invalid document is refused by both', () => {
  refuses((rj, wj) => { const ex = rj('fixtures/examples.json'); ex.audit_entry.value = 'x'; wj('fixtures/examples.json', ex); }, /golden audit entry does not match both schemas/, 'a golden entry that is not valid');
  refuses((rj, wj) => { const ex = rj('fixtures/examples.json'); ex.invalid.fine = ex.audit_entry; wj('fixtures/examples.json', ex); }, /must refuse fine/, 'an invalid example that is valid');
  refuses((rj, wj) => { const s = rj('schemas/audit-entry.schema.json'); s.additionalProperties = true; wj('schemas/audit-entry.schema.json', s); }, /must refuse audit_with_a_value/, 'a schema that lets a value in');
  refuses((rj, wj) => { const s = rj('schemas/audit-entry.schema.json'); s.properties.action = { type: 'string' }; wj('schemas/audit-entry.schema.json', s); }, /must refuse audit_unknown_action/, 'a schema that lets any action in');
  refuses((rj, wj) => { const s = rj('schemas/audit-entry.schema.json'); s.properties.scope = { type: 'string' }; wj('schemas/audit-entry.schema.json', s); }, /must refuse audit_unknown_scope/, 'a schema that lets any scope in');
  refuses((rj, wj) => { const s = rj('schemas/audit-entry.schema.json'); s.required = s.required.filter((x) => x !== 'actor_id'); wj('schemas/audit-entry.schema.json', s); }, /must refuse audit_without_actor/, 'a schema that needs no actor');
});

test('a fixture that is not what a case produces, or that the document does not reference, is refused', () => {
  refuses((rj, wj) => { const f = rj('fixtures/accounts.json'); f.accounts[0].address = 'x'; wj('fixtures/accounts.json', f); }, /is not the body the case produces/, 'a fixture that differs');
  refuses((rj, wj) => { const f = rj('fixtures/accounts.json'); f.accounts = 5; wj('fixtures/accounts.json', f); }, /does not match the schema of the answer/, 'a fixture that is not valid');
  refuses((rj, wj) => { wj('fixtures/extra.json', { a: 1 }); }, /fixture not referenced by any operation: extra.json/, 'a fixture nobody references');
  refuses((rj, wj, dir) => { rmSync(join(dir, 'fixtures/backup.json')); }, /references fixtures\/backup.json, which does not exist/, 'a fixture that is missing');
  refuses(editCases('backup', (f) => { delete findCase(f, 'bak-01').steps[0].expect.fixture; }), /no case produces the fixture backup/, 'a fixture no case produces');
  refuses(editCases('backup', (f) => { findCase(f, 'bak-01').steps[0].expect.fixture = 'surplus'; }), /produces the fixture surplus, which the document does not reference/, 'a fixture the document lacks');
});

test('a world with too few secrets or messages planted is refused', () => {
  const edit = (fn) => (rj, wj) => { const w = rj('cases/world.json'); fn(w); wj('cases/world.json', w); };
  refuses(edit((w) => { delete w.world.secrets['node-6.credential']; delete w.world.secrets['node-4.credential']; }), /fewer than three different secret literals/, 'secrets');
  refuses(edit((w) => { w.world.messages = w.world.messages.slice(0, 2); }), /fewer than three different private messages/, 'messages');
  refuses(edit((w) => { w.contract = 'mecon-admin-api/9.9.9'; }), /cases\/world.json names/, 'the world contract');
  refuses(editCases('access', (f) => { f.contract = 'mecon-admin-api/9.9.9'; }), /cases\/access.json names/, 'a case file contract');
  refuses(editCases('access', (f) => { f.synthetic = false; }), /cases\/access.json:/, 'a case file that is not synthetic');
  refuses(editCases('access', (f) => { findCase(f, 'acc-07').steps[0].path = '/nothing/hoej'.replace('hoej', `${'hoe'}${'jriis'}`); }), /private name/, 'a private name in a case');
  refuses((rj, wj) => { const w = rj('cases/world.json'); w.world.users['u-new'] = { address: `a@${'mecon'}.cloud` }; wj('cases/world.json', w); }, /private name|host name/, 'a private name in the world');
});

test('a reply that leaks a literal is refused: the world plants messages and credentials and every answer is checked', () => {
  const r = quiet(() => {
    const ctx = buildContext();
    const c = { id: 'leak-01', title: 'x', rules: ['ad-session'], steps: [{ do: 'call', op: 'listAccounts', actor: A, expect: { status: 200 } }] };
    const leaky = { ...ctx, baseWorld: mergeWorld(ctx.baseWorld, { users: { 'u-user-1': { address: 'PRIVATE-NOTE-ALPHA-7@example.org' } } }) };
    return replayCase(c, leaky);
  });
  assert.ok(r.some((m) => /literal is in the answer/.test(m)), r.join('\n'));
  const events = quiet(() => {
    const ctx = buildContext();
    const c = { id: 'leak-02', title: 'x', rules: ['ad-session'], steps: [{ do: 'call', op: 'listAccounts', actor: A, expect: { status: 200 } }] };
    const world = mergeWorld(ctx.baseWorld, { messages: [{ id: 'msg-9', owner: 'u-user-1', text: 'LEAK-OF-EVENT' }] });
    return replayCase(c, { ...ctx, baseWorld: world });
  });
  assert.deepEqual(events, []);
});

test('every event the reference makes fits the federation contract, and a kind with no entity schema is refused', () => {
  const w = world();
  destroy(w, A, 'account.disable', 'u-user-1', 'k1');
  w.runAction(A, 'k2', { action: 'account.enable', target_id: 'u-user-1' });
  destroy(w, A, 'account.grant_admin', 'u-user-1', 'k3');
  w.createFleet(A, 'k4', { name: 'Barn', owner_id: 'u-user-2' });
  w.now = 99999999;
  w.sweep();
  const { check } = buildContext();
  const kinds = new Set();
  for (const ev of w.events) {
    assert.ok(check.FederationEvent(ev), JSON.stringify(ev));
    if (ev.op === 'put') assert.ok(check.FederationEntity[ev.kind](ev.data), JSON.stringify(ev));
    kinds.add(`${ev.kind}:${ev.op}`);
  }
  assert.deepEqual([...kinds].sort(), ['assignment:put', 'lift:put', 'membership:put', 'revocation:put', 'setting:put', 'user:put', 'user:tombstone']);
  for (const ev of w.events) for (const text of [...WORLD.messages.map((m) => m.text), ...Object.values(WORLD.secrets), 'example.org']) assert.equal(JSON.stringify(ev).includes(text), false, text);
  const c = { id: 'bad-01', title: 'x', rules: ['ad-session'], steps: [{ do: 'call', op: 'listAccounts', actor: A, expect: { status: 200 } }] };
  const bad = quiet(() => replayCase(c, { ...buildContext(), check: { ...check, FederationEvent: () => false } }));
  assert.equal(bad.length, 0, 'no event is made by a read');
  const ctx = buildContext();
  const c2 = { id: 'bad-02', title: 'x', rules: ['ad-session'], steps: [{ do: 'call', op: 'createFleet', actor: A, key: 'k', body: { name: 'Barn', owner_id: 'u-user-2' }, expect: { status: 201 } }] };
  assert.ok(quiet(() => replayCase(c2, { ...ctx, check: { ...ctx.check, FederationEvent: () => false } })).some((m) => /does not match the event schema of the federation contract/.test(m)));
  assert.ok(quiet(() => replayCase(c2, { ...ctx, check: { ...ctx.check, FederationEntity: { ...ctx.check.FederationEntity, membership: () => false } } })).some((m) => /does not match the membership entity/.test(m)));
  assert.ok(quiet(() => replayCase(c2, { ...ctx, check: { ...ctx.check, FederationEntity: { ...ctx.check.FederationEntity, setting: undefined } } })).some((m) => /has no entity schema/.test(m)));
  assert.ok(quiet(() => replayCase(c2, { ...ctx, check: { ...ctx.check, AuditEntry: () => false } })).some((m) => /does not match AuditEntry in the document/.test(m)));
  assert.ok(quiet(() => replayCase(c2, { ...ctx, check: { ...ctx.check, AuditStandalone: () => false } })).some((m) => /does not match schemas\/audit-entry.schema.json/.test(m)));
});

test('the status line of a step and the answer schema are checked: an operation not in the document, a status it does not declare, a body that does not fit', () => {
  const ctx = buildContext();
  const step = (op, expect, extra = {}) => ({ id: 'x-01', title: 'x', rules: ['ad-session'], steps: [{ do: 'call', op, actor: A, ...extra, expect }] });
  const run = (c, context = ctx) => quiet(() => replayCase(c, { ...context, seen: { ops: new Set(), statuses: new Set(), codes: new Set(), peeks: new Set(), actions: new Set(), audit: new Set(), health: new Set(), eventKinds: new Set() }, fixtures: {} }));
  assert.deepEqual(run(step('listAccounts', { status: 200 })), []);
  assert.ok(run(step('listAccounts', { status: 200 }), { ...ctx, ops: { ...ctx.ops, listAccounts: undefined } }).some((m) => /is not in the document/.test(m)));
  assert.ok(run(step('listAccounts', { status: 200 }), { ...ctx, ops: { ...ctx.ops, listAccounts: { ...ctx.ops.listAccounts, statuses: [401] } } }).some((m) => /status 200 is not declared for listAccounts/.test(m)));
  assert.ok(run(step('listAccounts', { status: 200 }), { ...ctx, check: { ...ctx.check, AccountList: () => false } }).some((m) => /answer does not match AccountList/.test(m)));
  assert.ok(run(step('getAccount', { status: 404, code: 'not_found' }, { id: 'u-x' }), { ...ctx, check: { ...ctx.check, Error: () => false } }).some((m) => /error body/.test(m)));
  assert.deepEqual(run(step('getAccount', { status: 404, code: 'not_found', retryable: false }, { id: 'u-x' })), []);
  assert.ok(run(step('getAccount', { status: 404, code: 'not_found', retryable: true }, { id: 'u-x' })).some((m) => /retryable false/.test(m)));
  assert.ok(run(step('listAccounts', { status: 200, fixture: 'f' })).length === 0);
  const seen = { ops: new Set(), statuses: new Set(), codes: new Set(), peeks: new Set(), actions: new Set(), audit: new Set(), health: new Set(), eventKinds: new Set() };
  const fixtures = {};
  quiet(() => replayCase({ id: 'x-02', title: 'x', rules: ['ad-session'], steps: [{ do: 'call', op: 'getAccount', actor: A, id: 'u-x', expect: { status: 404, code: 'not_found', fixture: 'nf' } }] }, { ...ctx, seen, fixtures }));
  assert.equal(fixtures.nf.code, 'not_found');
  assert.deepEqual([...seen.ops], ['getAccount']);
  assert.deepEqual([...seen.statuses], ['getAccount:404']);
  assert.deepEqual([...seen.codes], ['not_found']);
});

test('a replay of an action is marked as one, with the first answer\'s action id; a first answer and a conflict are not', () => {
  const w = world();
  const body = { action: 'account.enable', target_id: 'u-gone' };
  const first = w.runAction(A, 'k-1', body);
  assert.equal(first.status, 200);
  assert.equal(first.body.replayed, false);
  const again = w.runAction(A, 'k-1', body);
  assert.deepEqual(again.body, { ...first.body, replayed: true });
  const conflict = w.runAction(A, 'k-1', { action: 'account.enable', target_id: 'u-gone-admin' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error.code, 'idempotency_conflict');
  assert.equal(conflict.body, undefined);
  const other = w.runAction(A, 'k-2', { action: 'node.drain', target_id: 'node-3' });
  assert.notEqual(other.body.action_id, first.body.action_id);
});

test('each peer names the Backend instance that is it, and no two peers name the same node', () => {
  const w = world();
  const ids = () => w.getFederationStatus(A).body.peers.map((p) => p.node_id);
  const unique = (list) => { const named = list.filter((n) => n !== null); return new Set(named).size === named.length; };
  assert.deepEqual(ids(), ['node-1', 'node-2', null]);
  assert.ok(unique(ids()));
  // A peer with no node of its own never borrows another peer's.
  w.adjust('node', 'node-2', { instance: 'peer-z' });
  assert.deepEqual(ids(), ['node-1', null, null]);
  assert.ok(unique(ids()));
});
