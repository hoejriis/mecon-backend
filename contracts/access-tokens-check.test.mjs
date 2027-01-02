// Tests of the access tokens contract checks: that the shipped contract passes, that the reference's live check agrees,
// for every class, minter and change of role, with an oracle written from the table of classes, that the bounds of each
// class are exactly their numbers, that no token mints, lists or revokes, that a secret and its hash are never anywhere
// but the answer of the mint, that the refusals cannot be told apart, that the changes of the world end exactly the
// tokens they must, and that the validator refuses what it must (a vacuous case, an unexercised rule, a document or a
// profile that drifts from the reference, a fixture that is not what a case produces, a private name, a secret that is
// not a placeholder). The mutation script (scripts/mutation-access-tokens.mjs) breaks the reference and the checks one
// rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAccessTokens, replayCase, buildContext, subset, scan } from './validate-access-tokens.mjs';
import {
  TokenService, mergeWorld, sha256, expiryProblem, bindingProblem, isoOf, CLASSES, CLASS_LIFETIMES, EXPIRY_FLOOR_S, AREAS, RATE_DEFAULT_PER_MIN,
  RATE_CAP_PER_MIN, LAST_USED_GRANULARITY_S, ERRORS, REVOKE_REASONS, REDACTED_REASONS, AUDIT_ACTIONS, SECRET_PATTERN, HOLD_ACCEPTED, HOLD_REFUSED, DFU_REFUSED,
} from './access-tokens-reference.mjs';
import { WORLD } from './scripts/access-tokens/world.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contracts that it reads; returns its failure count and its messages. */
const withCopy = (edit) => {
  const root = mkdtempSync(join(tmpdir(), 'at-'));
  const dir = join(root, 'access-tokens/v1');
  const messages = [];
  const e = console.error;
  try {
    cpSync('access-tokens/v1', dir, { recursive: true });
    cpSync('session-lookup/v1', join(root, 'session-lookup/v1'), { recursive: true });
    for (const c of ['connector-hold/v1', 'admin-api/v1', 'settings-scopes/v1']) cpSync(c, join(root, c), { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir, root);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateAccessTokens(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(root, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages.slice(0, 600)}`); };
const world = (patch) => new TokenService(mergeWorld(WORLD, patch ?? {}));
const agentBody = (areas, access, more = {}) => ({ class: 'agent', label: 'agent', binding: { areas, access }, ...more });
const devBody = (cls, device, more = {}) => ({ class: cls, label: cls, binding: { device_id: device }, ...more });
const minted = (d, actor, body) => { const r = d.mint(actor, body); assert.equal(r.status, 201, JSON.stringify(r)); return r.body; };
const T0 = WORLD.now;

test('the access tokens contract validates, with 50 cases', () => {
  const r = quiet(() => validateAccessTokens());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 50);
});

test('the generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-access-tokens.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

// ---- the bounds of each class, number by number
test('each class has its own default and cap: agent 30 and 365 days, bridge 24 hours and 7 days, connector 90 and 365 days; the floor is 60 seconds', () => {
  assert.deepEqual(CLASS_LIFETIMES, { agent: { default_s: 30 * 86400, cap_s: 365 * 86400 }, bridge: { default_s: 86400, cap_s: 7 * 86400 }, connector: { default_s: 90 * 86400, cap_s: 365 * 86400 } });
  assert.equal(EXPIRY_FLOOR_S, 60);
  const body = { agent: agentBody(['devices'], 'read'), bridge: devBody('bridge', 'dev-1'), connector: devBody('connector', 'dev-1') };
  for (const cls of CLASSES) {
    const cap = CLASS_LIFETIMES[cls].cap_s;
    const d = world();
    assert.equal(minted(d, 'u-admin', body[cls]).token.expires_at, T0 + CLASS_LIFETIMES[cls].default_s, `${cls}: the default`);
    assert.equal(minted(d, 'u-admin', { ...body[cls], expires_in_s: cap }).token.expires_at, T0 + cap, `${cls}: the cap itself`);
    assert.equal(minted(d, 'u-admin', { ...body[cls], expires_in_s: 60 }).token.expires_at, T0 + 60, `${cls}: the floor itself`);
    for (const bad of [cap + 1, 59, 0, -1, null, 1.5, '3600', undefined]) {
      const r = d.mint('u-admin', { ...body[cls], expires_in_s: bad });
      assert.equal(r.status, 422, `${cls}: ${bad}`);
      assert.equal(r.error.code, 'invalid_expiry', `${cls}: ${bad} is refused, not clamped`);
    }
    assert.ok(expiryProblem(cls, cap + 1) && expiryProblem(cls, 59) && !expiryProblem(cls, cap) && !expiryProblem(cls, 60));
  }
  // a bridge cap is not the agent's: a bridge of 8 days is refused, an agent of 8 days is not
  assert.equal(world().mint('u-admin', { ...body.bridge, expires_in_s: 8 * 86400 }).status, 422);
  assert.equal(world().mint('u-admin', { ...body.agent, expires_in_s: 8 * 86400 }).status, 201);
  assert.equal(world().mint('u-admin', { ...body.connector, expires_in_s: 8 * 86400 }).status, 201);
});

test('an agent binding is a non-empty set of known areas, each once, and read or write; the label is 1 to 64 characters', () => {
  assert.equal(bindingProblem({ areas: ['devices'], access: 'read' }), null);
  for (const b of [null, [], {}, { areas: [], access: 'read' }, { areas: ['devices', 'devices'], access: 'read' }, { areas: ['x'], access: 'read' }, { areas: ['devices'], access: 'admin' }, { areas: 'devices', access: 'read' }]) assert.ok(bindingProblem(b), JSON.stringify(b));
  const d = world();
  assert.equal(d.mint('u-admin', agentBody(AREAS, 'write')).status, 201);
  for (const label of ['', 'x'.repeat(65), 5, undefined]) assert.equal(d.mint('u-admin', agentBody(['devices'], 'read', { label })).error?.code, 'invalid_value', String(label));
  assert.equal(d.mint('u-admin', agentBody(['devices'], 'read', { label: 'x'.repeat(64) })).status, 201);
  assert.equal(d.mint('u-admin', { class: 'agent', label: 'x', binding: { areas: ['devices'], access: 'read', extra: 1 } }).error.code, 'invalid_value');
  assert.equal(d.mint('u-admin', { class: 'bridge', label: 'x', binding: { device_id: 'dev-1', extra: 1 } }).error.code, 'invalid_value');
  assert.equal(d.mint('u-admin', { class: 'Agent', label: 'x', binding: { areas: ['devices'], access: 'read' } }).error.code, 'invalid_value');
});

// ---- the secret
test('the secret is 256 bits in 64 hex digits, returned once, stored only as its SHA-256, and never in a record, the audit, the feed or a frame', () => {
  const d = world();
  const a = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  const b = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  for (const m of [a, b]) {
    assert.match(m.secret, new RegExp(SECRET_PATTERN));
    const row = d.tokens.get(m.token.id);
    assert.equal(row.hash, sha256(m.secret));
    assert.ok(!JSON.stringify(row).includes(m.secret), 'the stored row has no secret');
    assert.ok(!('secret' in m.token) && !('hash' in m.token), 'the record of the mint has neither');
  }
  assert.notEqual(a.secret, b.secret);
  d.useHold(b.secret, 'dev-1');
  d.revoke('u-admin', a.token.id);
  d.revoke('u-owner-a', b.token.id);
  const everywhere = JSON.stringify([d.list('u-admin').body, d.audit, d.feed, d.frames]);
  for (const m of [a, b]) {
    assert.ok(!everywhere.includes(m.secret), 'no secret');
    assert.ok(!everywhere.includes(sha256(m.secret)), 'no hash');
  }
  assert.deepEqual(d.invariants(), []);
  // a token is found by the hash of what is presented, so a prefix or the hash itself opens nothing
  assert.equal(d.useApi(a.secret.slice(0, 40), { area: 'devices' }).status, 401);
  assert.equal(world().useApi(sha256(a.secret), { area: 'devices' }).status, 401);
});

// ---- minting is a person's act
test('a token presented to mint, list or revoke is refused first, whatever it is and whoever else asks', () => {
  for (const cls of CLASSES) {
    const d = world();
    const m = minted(d, 'u-admin', cls === 'agent' ? agentBody(['admin'], 'write') : devBody(cls, 'dev-1'));
    for (const bearer of [m.secret, `mtk_${'e'.repeat(64)}`, '', 'x']) {
      for (const actor of ['u-admin', null, 'u-gone']) {
        assert.equal(d.mint(actor, agentBody(['admin'], 'write'), { bearer }).error?.code, 'token_cannot_mint', `${cls} mint ${actor}`);
        assert.equal(d.mint(actor, { class: 'nope' }, { bearer }).error?.code, 'token_cannot_mint');
        assert.equal(d.list(actor, { bearer }).error?.code, 'token_cannot_mint', `${cls} list ${actor}`);
        assert.equal(d.revoke(actor, m.token.id, { bearer }).error?.code, 'token_cannot_mint', `${cls} revoke ${actor}`);
      }
    }
    assert.equal(d.tokens.size, 1);
    assert.equal(d.tokens.get(m.token.id).revoked_at, null);
    assert.equal(ERRORS.token_cannot_mint, 403);
  }
});

test('who mints which class: an agent token is an Instance Admin\'s; a bridge token the assigned user\'s, an owner\'s or an Instance Admin\'s; a connector token an owner\'s or an Instance Admin\'s', () => {
  const who = { 'u-admin': [201, 201, 201], 'u-owner-a': [403, 201, 201], 'u-owner-a2': [403, 201, 201], 'u-user-1': [403, 201, 403], 'u-owner-b': [403, 404, 404], 'u-outsider': [403, 404, 404], 'u-gone': [401, 401, 401], [null]: [401, 401, 401] };
  for (const [actor, want] of Object.entries(who)) {
    const a = actor === 'null' ? null : actor;
    const got = [world().mint(a, agentBody(['devices'], 'read')).status, world().mint(a, devBody('bridge', 'dev-1')).status, world().mint(a, devBody('connector', 'dev-1')).status];
    assert.deepEqual(got, want, `${actor}`);
  }
  const d = world();
  d.users['u-admin'].admin = false;
  assert.equal(d.mint('u-admin', agentBody(['devices'], 'read')).status, 403, 'an account whose role is withdrawn');
  assert.equal(d.mint('u-admin', devBody('connector', 'dev-1')).status, 404);
  assert.equal(world().mint('u-admin', devBody('bridge', 'dev-nobody')).error.code, 'not_found');
  const r = world({ devices: { 'dev-1': { retired: true } } }).mint('u-admin', devBody('bridge', 'dev-1'));
  assert.equal(r.error.code, 'not_found');
});

// ---- the live check against an oracle
/** What the table of classes says: whether a token minted by `minter` still opens its device (or the API) in world `w`. */
const oracle = (w, cls, minter, device) => {
  const u = w.users[minter];
  if (!u || u.disabled) return false;
  const admin = u.admin === true;
  if (cls === 'agent') return admin;
  const dev = w.devices[device];
  if (!dev || dev.retired) return false;
  const owner = w.fleets[dev.fleet]?.owners.includes(minter) === true;
  if (cls === 'bridge') return dev.assigned === minter || owner || admin;
  return owner || admin;
};
test('for every class, minter and change of role, the live check is the table of classes, and nothing is cached', () => {
  const changes = [
    ['nothing', () => {}],
    ['admin withdrawn', (d, m) => { d.users[m].admin = false; }],
    ['admin granted', (d, m) => { d.users[m].admin = true; }],
    ['disabled', (d, m) => { d.users[m].disabled = true; }],
    ['owner removed without a revocation', (d, m) => { d.fleets['fl-a'].owners = d.fleets['fl-a'].owners.filter((u) => u !== m); }],
    ['made an owner', (d, m) => { d.fleets['fl-a'].owners.push(m); }],
    ['unassigned', (d) => { d.devices['dev-1'].assigned = null; }],
    ['assigned', (d, m) => { d.devices['dev-1'].assigned = m; }],
    ['retired without a revocation', (d) => { d.devices['dev-1'].retired = true; }],
  ];
  let checked = 0;
  for (const cls of CLASSES) {
    for (const minter of ['u-admin', 'u-owner-a', 'u-user-1']) {
      for (const [name, change] of changes) {
        const d = world();
        const r = d.mint(minter, cls === 'agent' ? agentBody(['devices'], 'read') : devBody(cls, 'dev-1'));
        if (r.status !== 201) continue;
        const first = cls === 'agent' ? d.useApi(r.body.secret, { area: 'devices' }).status : d.useHold(r.body.secret, 'dev-1').status;
        assert.equal(first, cls === 'agent' ? 200 : HOLD_ACCEPTED, `${cls} by ${minter}: works when minted`);
        change(d, minter);
        const want = oracle(d, cls, minter, 'dev-1');
        const row = d.tokens.get(r.body.token.id);
        assert.equal(d.bindingHolds(row), want, `${cls} by ${minter}, ${name}`);
        const got = cls === 'agent' ? d.useApi(r.body.secret, { area: 'devices' }).status === 200 : d.useHold(r.body.secret, 'dev-1').status === HOLD_ACCEPTED;
        assert.equal(got, want, `${cls} by ${minter}, ${name}: the use`);
        if (cls === 'connector') assert.equal(d.useDfu(r.body.secret, 'job-1').status === 200, want, `connector by ${minter}, ${name}: the DFU fetch`);
        checked++;
      }
    }
  }
  assert.equal(checked, 54, `${checked} combinations`);
});

test('a connector token whose minter is no longer an owner is refused even while they stay the assigned user; a bridge token is not', () => {
  const d = world({ devices: { 'dev-1': { assigned: 'u-owner-a' } } });
  const c = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  const b = minted(d, 'u-owner-a', devBody('bridge', 'dev-1'));
  d.fleets['fl-a'].owners = ['u-owner-a2'];
  assert.equal(d.useHold(c.secret, 'dev-1').status, HOLD_REFUSED);
  assert.equal(d.useDfu(c.secret, 'job-1').status, DFU_REFUSED);
  assert.equal(d.useHold(b.secret, 'dev-1').status, HOLD_ACCEPTED);
});

test('a token is good before its expiry and not at it, at every way in', () => {
  const d = world();
  const a = minted(d, 'u-admin', agentBody(['devices'], 'read', { expires_in_s: 120 }));
  const c = minted(d, 'u-owner-a', devBody('connector', 'dev-1', { expires_in_s: 120 }));
  d.now = T0 + 119;
  assert.equal(d.useApi(a.secret, { area: 'devices' }).status, 200);
  assert.equal(d.useHold(c.secret, 'dev-1').status, HOLD_ACCEPTED);
  assert.equal(d.useDfu(c.secret, 'job-1').status, 200);
  assert.equal(d.lookup({ credential: a.secret, credential_kind: 'agent_token', purpose: 'read' }).status, 200);
  d.now = T0 + 120;
  assert.equal(d.useApi(a.secret, { area: 'devices' }).status, 401);
  assert.equal(d.useHold(c.secret, 'dev-1').status, HOLD_REFUSED);
  assert.equal(d.useDfu(c.secret, 'job-1').status, DFU_REFUSED);
  assert.equal(d.lookup({ credential: a.secret, credential_kind: 'agent_token', purpose: 'read' }).body.reason, 'unknown');
});

test('each class opens its own surface and no other', () => {
  const d = world();
  const a = minted(d, 'u-admin', agentBody(AREAS, 'write'));
  const b = minted(d, 'u-admin', devBody('bridge', 'dev-1'));
  const c = minted(d, 'u-admin', devBody('connector', 'dev-1'));
  assert.deepEqual([d.useApi(a.secret, { area: 'devices' }).status, d.useHold(a.secret, 'dev-1').status, d.useDfu(a.secret, 'job-1').status], [200, 403, 404]);
  assert.deepEqual([d.useApi(b.secret, { area: 'devices' }).status, d.useHold(b.secret, 'dev-1').status, d.useDfu(b.secret, 'job-1').status], [401, 101, 404]);
  assert.deepEqual([d.useApi(c.secret, { area: 'devices' }).status, d.useHold(c.secret, 'dev-1').status, d.useDfu(c.secret, 'job-1').status], [401, 101, 200]);
  assert.equal(d.useHold(b.secret, 'dev-2').status, 403);
  assert.equal(d.useHold(c.secret, 'dev-2').status, 403);
  assert.equal(d.useDfu(c.secret, 'job-2').status, 404, 'another device\'s job');
  assert.equal(d.useDfu(c.secret, 'job-9').status, 404, 'a closed job');
  assert.equal(d.useDfu(c.secret, 'job-x').status, 404, 'no job');
  assert.equal(d.lookup({ credential: b.secret, credential_kind: 'agent_token', purpose: 'read' }).body.reason, 'unknown');
  assert.equal(d.lookup({ credential: c.secret, credential_kind: 'agent_token', purpose: 'read' }).body.reason, 'unknown');
});

test('an agent token opens its areas and access only, and a fleet-bound one its fleet\'s devices only', () => {
  const d = world();
  const r = minted(d, 'u-admin', agentBody(['devices', 'events'], 'read', { fleet_id: 'fl-a' }));
  const w = minted(d, 'u-admin', agentBody(['devices'], 'write'));
  for (const area of AREAS) assert.equal(d.useApi(r.secret, { area }).status, ['devices', 'events'].includes(area) ? 200 : 403, area);
  assert.equal(d.useApi(r.secret, { area: 'devices', write: true }).status, 403);
  assert.equal(d.useApi(w.secret, { area: 'devices', write: true }).status, 200);
  assert.equal(d.useApi(r.secret, { area: 'devices', device: 'dev-2' }).status, 200);
  assert.equal(d.useApi(r.secret, { area: 'devices', device: 'dev-3' }).status, 404);
  assert.equal(d.useApi(w.secret, { area: 'devices', device: 'dev-3' }).status, 200, 'an unbound token sees every fleet its account sees');
  assert.equal(d.mint('u-admin', agentBody(['devices'], 'read', { fleet_id: 'fl-nobody' })).error.code, 'not_found');
  assert.equal(d.mint('u-admin', devBody('connector', 'dev-1', { fleet_id: 'fl-b' })).error.code, 'fleet_mismatch');
  assert.equal(d.mint('u-admin', devBody('bridge', 'dev-1', { fleet_id: 'fl-a' })).status, 201);
  const b = minted(d, 'u-admin', devBody('connector', 'dev-1', { fleet_id: 'fl-a' }));
  d.devices['dev-1'].fleet = 'fl-b';
  assert.equal(d.useHold(b.secret, 'dev-1').status, HOLD_REFUSED);
  d.devices['dev-1'].fleet = 'fl-a';
  assert.equal(d.useHold(b.secret, 'dev-1').status, HOLD_ACCEPTED);
});

// ---- one refusal
test('an unknown, expired, revoked and unbound token get the same answer at every way in, apart from the request id', () => {
  const d = world();
  const exp = minted(d, 'u-admin', agentBody(['devices'], 'read', { expires_in_s: 60 }));
  const rev = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  const unb = minted(d, 'u-admin-2', agentBody(['devices'], 'read'));
  const cexp = minted(d, 'u-owner-a', devBody('connector', 'dev-1', { expires_in_s: 60 }));
  const crev = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  const cunb = minted(d, 'u-admin-2', devBody('connector', 'dev-1'));
  d.revoke('u-admin', rev.token.id);
  d.revoke('u-owner-a', crev.token.id);
  d.users['u-admin-2'].admin = false;
  d.now += 60;
  const strip = (r) => ({ ...r, error: r.error && { ...r.error, request_id: 'x' } });
  const unknown = `mtk_${'e'.repeat(64)}`;
  const api = [unknown, exp.secret, rev.secret, unb.secret, undefined, 42].map((s) => JSON.stringify(strip(d.useApi(s, { area: 'devices' }))));
  assert.equal(new Set(api).size, 1, api.join('\n'));
  assert.equal(JSON.parse(api[0]).status, 401);
  const hold = [unknown, cexp.secret, crev.secret, cunb.secret].map((s) => JSON.stringify(d.useHold(s, 'dev-1')));
  assert.deepEqual(new Set(hold), new Set([JSON.stringify({ status: 403 })]));
  const dfu = [unknown, cexp.secret, crev.secret, cunb.secret].map((s) => JSON.stringify(d.useDfu(s, 'job-1')));
  assert.deepEqual(new Set(dfu), new Set([JSON.stringify({ status: 404 })]));
  const look = [unknown, exp.secret, rev.secret, unb.secret].map((s) => JSON.stringify(d.lookup({ credential: s, credential_kind: 'agent_token', purpose: 'write' })));
  assert.deepEqual(new Set(look), new Set([JSON.stringify({ status: 403, body: { reason: 'unknown', retryable: false } })]));
});

// ---- revocation, its signals and the changes that end tokens
test('a revoke ends the token at once, signals it once, and is audited once; a revoke of a revoked token changes nothing', () => {
  const d = world();
  const a = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  const b = minted(d, 'u-user-1', devBody('bridge', 'dev-1'));
  d.useHold(b.secret, 'dev-1');
  d.useHold(b.secret, 'dev-1');
  assert.equal(d.revoke('u-admin', a.token.id).body.revoked_reason, 'revoked');
  assert.equal(d.useApi(a.secret, { area: 'devices' }).status, 401);
  assert.deepEqual(d.feed, [{ type: 'revocation', session_ref: a.token.id, reason: 'revoked' }]);
  d.revoke('u-user-1', b.token.id);
  assert.equal(d.frames.length, 2, 'each open socket gets the frame');
  for (const f of d.frames) assert.deepEqual(f, { token_id: b.token.id, device_id: 'dev-1', frame: { type: 'refused', reason: 'connector token revoked' }, close: 1008 });
  assert.equal(d.holds.length, 0);
  const n = d.audit.length;
  const again = d.revoke('u-admin', a.token.id);
  assert.equal(again.status, 200);
  assert.equal(again.body.revoked_at, T0);
  assert.equal(d.audit.length, n);
  assert.equal(d.feed.length, 1);
  assert.deepEqual(d.audit.map((e) => [e.action, e.token_id, e.reason]), [['token_minted', 'tok-1', undefined], ['token_minted', 'tok-2', undefined], ['token_revoked', 'tok-1', 'revoked'], ['token_revoked', 'tok-2', 'revoked']]);
  for (const e of d.audit) assert.deepEqual(Object.keys(e).filter((k) => !['reason', 'area'].includes(k)), ['id', 'at', 'actor_id', 'action', 'class', 'token_id', 'binding', 'fleet_id', 'expires_at']);
});

test('each caller sees and revokes by id only the tokens they minted, whoever they are; anyone else\'s id is the answer a missing token gets', () => {
  const d = world();
  const a = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  const b = minted(d, 'u-user-1', devBody('bridge', 'dev-1'));
  const c = minted(d, 'u-owner-b', devBody('connector', 'dev-3'));
  const o = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  const sees = (u) => d.list(u).body.tokens.map((t) => t.id);
  assert.deepEqual(sees('u-admin'), ['tok-1']);
  assert.deepEqual(sees('u-admin-2'), []);
  assert.deepEqual(sees('u-user-1'), ['tok-2']);
  assert.deepEqual(sees('u-owner-a'), ['tok-4']);
  assert.deepEqual(sees('u-owner-a2'), []);
  assert.deepEqual(sees('u-owner-b'), ['tok-3']);
  assert.deepEqual(sees('u-outsider'), []);
  assert.ok(!JSON.stringify(d.list('u-owner-a').body).includes('u-user-1'), 'the assignee is not shown to the owner');
  assert.equal(d.list(null).status, 401);
  assert.equal(d.list('u-gone').status, 401);
  const missing = d.revoke('u-owner-a', 'tok-99');
  for (const [u, t] of [['u-owner-a', a], ['u-owner-a', b], ['u-owner-a2', o], ['u-admin', b], ['u-admin-2', a], ['u-admin', c], ['u-outsider', b], ['u-user-1', c], ['u-owner-b', o]]) {
    const r = d.revoke(u, t.token.id);
    assert.equal(r.status, 404, `${u} ${t.token.id}`);
    assert.deepEqual({ ...r.error, request_id: null }, { ...missing.error, request_id: null }, `${u} ${t.token.id}: the answer a missing token gets`);
  }
  for (const t of [a, b, c, o]) assert.equal(d.tokens.get(t.token.id).revoked_at, null);
  assert.equal(d.audit.filter((x) => x.action === 'token_revoked').length, 0);
  assert.equal(d.revoke('u-user-1', b.token.id).status, 200);
  assert.equal(d.revoke('u-admin', a.token.id).status, 200);
  assert.equal(d.revoke('u-owner-b', c.token.id).status, 200);
  assert.equal(d.revoke('u-owner-a', o.token.id).status, 200);
});

test('ending or changing a device\'s assignment revokes, at once, the device tokens the former assignee minted for it, and only those', () => {
  const d = world({ devices: { 'dev-2': { assigned: 'u-user-1' } } });
  const b1 = minted(d, 'u-user-1', devBody('bridge', 'dev-1'));
  const b2 = minted(d, 'u-user-1', devBody('bridge', 'dev-2'));
  const own = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  const adm = minted(d, 'u-admin', devBody('bridge', 'dev-1'));
  const ag = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  d.useHold(b1.secret, 'dev-1');
  d.assignDevice('dev-1', 'u-user-1', 'u-owner-a');
  assert.equal(d.tokens.get(b1.token.id).revoked_at, null, 'the same assignee again ends nothing');
  d.assignDevice('dev-1', null, 'u-owner-a');
  assert.equal(d.devices['dev-1'].assigned, null);
  assert.equal(d.tokens.get(b1.token.id).revoked_reason, 'minter_lost_role');
  for (const t of [b2, own, adm, ag]) assert.equal(d.tokens.get(t.token.id).revoked_at, null, t.token.id);
  assert.equal(d.useHold(b2.secret, 'dev-2').status, HOLD_ACCEPTED, 'the token for the device they still hold works');
  assert.deepEqual(d.frames.map((f) => [f.token_id, f.close]), [[b1.token.id, 1008]]);
  assert.deepEqual(d.audit.filter((x) => x.action === 'token_revoked').map((x) => [x.token_id, x.reason, x.actor_id]), [[b1.token.id, 'minter_lost_role', 'u-owner-a']]);
  d.assignDevice('dev-2', 'u-outsider', 'u-admin');
  assert.equal(d.tokens.get(b2.token.id).revoked_reason, 'minter_lost_role');
  assert.equal(d.devices['dev-2'].assigned, 'u-outsider');
  d.assignDevice('dev-1', 'u-user-1', 'u-owner-a');
  assert.equal(d.audit.filter((x) => x.action === 'token_revoked').length, 2, 'an assignment that starts ends nothing');
  const e = world({ devices: { 'dev-2': { assigned: 'u-admin' } } });
  const agentOfAssignee = minted(e, 'u-admin', agentBody(['devices'], 'read'));
  const bridgeOfAssignee = minted(e, 'u-admin', devBody('bridge', 'dev-2'));
  e.assignDevice('dev-2', null, 'u-owner-a');
  assert.equal(e.tokens.get(bridgeOfAssignee.token.id).revoked_reason, 'minter_lost_role');
  assert.equal(e.tokens.get(agentOfAssignee.token.id).revoked_at, null, 'an agent token is not a device token: the assignment does not end it');
});

test('an enrolment revoked, a device retired and an account disabled end exactly the tokens bound to them, each with its reason and entry', () => {
  const setup = (d) => [
    minted(d, 'u-user-1', devBody('bridge', 'dev-1')),
    minted(d, 'u-owner-a', devBody('connector', 'dev-1')),
    minted(d, 'u-owner-a', devBody('connector', 'dev-2')),
    minted(d, 'u-admin-2', agentBody(['devices'], 'read')),
    minted(d, 'u-admin', agentBody(['devices'], 'read')),
  ];
  const reasons = (d) => [...d.tokens.values()].map((r) => r.revoked_reason);
  let d = world();
  setup(d);
  d.revokeEnrolment('dev-1', 'u-owner-a');
  assert.deepEqual(reasons(d), ['enrolment_revoked', 'enrolment_revoked', null, null, null]);
  d = world();
  setup(d);
  d.retireDevice('dev-1', 'u-admin');
  assert.deepEqual(reasons(d), ['device_retired', 'device_retired', null, null, null]);
  d = world();
  setup(d);
  d.disableAccount('u-admin-2', 'u-admin');
  assert.deepEqual(reasons(d), [null, null, null, 'account_disabled', null]);
  d.disableAccount('u-owner-a', 'u-admin');
  assert.deepEqual(reasons(d), [null, 'account_disabled', 'account_disabled', 'account_disabled', null]);
  assert.equal(d.audit.filter((e) => e.action === 'token_revoked').length, 3);
  assert.ok(d.audit.filter((e) => e.action === 'token_revoked').every((e) => e.actor_id === 'u-admin' && e.reason === 'account_disabled'));
  assert.deepEqual(d.invariants(), []);
  // a token already revoked keeps its first revocation, and is not revoked or audited again
  d = world();
  const t = minted(d, 'u-user-1', devBody('bridge', 'dev-1'));
  d.revoke('u-user-1', t.token.id);
  d.now += 10;
  d.revokeEnrolment('dev-1', 'u-owner-a');
  d.disableAccount('u-user-1', 'u-admin');
  assert.equal(d.tokens.get(t.token.id).revoked_reason, 'revoked');
  assert.equal(d.tokens.get(t.token.id).revoked_at, T0);
  assert.equal(d.audit.length, 2);
});

test('an owner removed loses, at once, every bridge and connector token they minted for that fleet\'s devices, and only those', () => {
  const d = world({ fleets: { 'fl-b': { owners: ['u-owner-b', 'u-owner-a'] } }, devices: { 'dev-1': { assigned: 'u-owner-a' } } });
  const mine = [minted(d, 'u-owner-a', devBody('connector', 'dev-1')), minted(d, 'u-owner-a', devBody('bridge', 'dev-1')), minted(d, 'u-owner-a', devBody('bridge', 'dev-2'))];
  const other = minted(d, 'u-owner-a', devBody('connector', 'dev-3'));
  const coOwner = minted(d, 'u-owner-a2', devBody('connector', 'dev-1'));
  const user = minted(d, 'u-admin', devBody('bridge', 'dev-2'));
  d.useHold(mine[0].secret, 'dev-1');
  d.removeOwner('fl-a', 'u-owner-a', 'u-owner-a2');
  for (const m of mine) assert.equal(d.tokens.get(m.token.id).revoked_reason, 'minter_lost_role', m.token.id);
  for (const m of [other, coOwner, user]) assert.equal(d.tokens.get(m.token.id).revoked_at, null, m.token.id);
  assert.equal(d.useHold(mine[1].secret, 'dev-1').status, HOLD_REFUSED, 'a bridge token they minted is ended though they stay the assigned user');
  const entries = d.audit.filter((e) => e.action === 'token_revoked');
  assert.deepEqual(entries.map((e) => [e.token_id, e.reason, e.actor_id]), mine.map((m) => [m.token.id, 'minter_lost_role', 'u-owner-a2']));
  assert.equal(d.frames.length, 1);
  assert.deepEqual(d.fleets['fl-a'].owners, ['u-owner-a2']);
});

test('a fleet transferred ends every bridge and connector token for its devices, whoever minted it, and nothing else', () => {
  const d = world();
  const ended = [minted(d, 'u-admin', devBody('connector', 'dev-1')), minted(d, 'u-user-1', devBody('bridge', 'dev-1')), minted(d, 'u-owner-a2', devBody('connector', 'dev-2')), minted(d, 'u-owner-a', devBody('bridge', 'dev-2'))];
  const kept = [minted(d, 'u-owner-b', devBody('connector', 'dev-3')), minted(d, 'u-admin', agentBody(['devices'], 'read', { fleet_id: 'fl-a' })), minted(d, 'u-admin', devBody('bridge', 'dev-3'))];
  d.useHold(ended[1].secret, 'dev-1');
  d.transferFleet('fl-a', 'u-owner-a', 'u-outsider', 'u-owner-a');
  for (const m of ended) assert.equal(d.tokens.get(m.token.id).revoked_reason, 'fleet_transferred', m.token.id);
  for (const m of kept) assert.equal(d.tokens.get(m.token.id).revoked_at, null, m.token.id);
  assert.deepEqual(d.fleets['fl-a'].owners, ['u-outsider', 'u-owner-a2']);
  assert.equal(d.audit.filter((e) => e.action === 'token_revoked' && e.reason === 'fleet_transferred').length, ended.length);
  assert.equal(d.frames.length, 1);
  assert.equal(d.useApi(kept[1].secret, { area: 'devices', device: 'dev-1' }).status, 200);
  assert.deepEqual(REVOKE_REASONS, ['revoked', 'enrolment_revoked', 'device_retired', 'account_disabled', 'minter_lost_role', 'fleet_transferred']);
});

// ---- the rate limit, the last use and the audit of a write
test('the rate limit: 120 by default, at most 600, counted by clock minute, with Retry-After to the next minute', () => {
  assert.equal(RATE_DEFAULT_PER_MIN, 120);
  assert.equal(RATE_CAP_PER_MIN, 600);
  const d = world();
  assert.equal(minted(d, 'u-admin', agentBody(['devices'], 'read')).token.rate_limit_per_min, 120);
  for (const bad of [0, 601, 1.5, '10']) assert.equal(d.mint('u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: bad })).error?.code, 'invalid_value', String(bad));
  assert.equal(minted(d, 'u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 600 })).token.rate_limit_per_min, 600);
  assert.equal(minted(d, 'u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 1 })).token.rate_limit_per_min, 1);
  for (const cls of ['bridge', 'connector']) assert.equal(d.mint('u-admin', devBody(cls, 'dev-1', { rate_limit_per_min: 5 })).error?.code, 'invalid_value');
  const e = world();
  const t = minted(e, 'u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 3 }));
  e.now = T0 + 10;
  for (let k = 0; k < 3; k++) assert.equal(e.useApi(t.secret, { area: 'devices' }).status, 200, `request ${k + 1}`);
  const over = e.useApi(t.secret, { area: 'devices' });
  assert.equal(over.status, 429);
  assert.equal(over.error.code, 'rate_limited');
  assert.equal(over.error.retryable, true);
  assert.equal(over.retry_after_s, 50);
  e.now = T0 + 59;
  assert.equal(e.useApi(t.secret, { area: 'devices' }).retry_after_s, 1);
  e.now = T0 + 60;
  assert.equal(e.useApi(t.secret, { area: 'devices' }).status, 200, 'a new minute');
  const other = minted(e, 'u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 3 }));
  assert.equal(e.useApi(other.secret, { area: 'devices' }).status, 200, 'the limit is per token');
});

test('last_used_at is set by an accepted use and moves at most once a minute', () => {
  assert.equal(LAST_USED_GRANULARITY_S, 60);
  const d = world();
  const t = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  const row = () => d.tokens.get(t.token.id);
  d.useApi(t.secret, { area: 'messaging' });
  assert.equal(row().last_used_at, null, 'a refused request is not a use');
  d.useApi(t.secret, { area: 'devices' });
  assert.equal(row().last_used_at, T0);
  d.now = T0 + 59;
  d.useApi(t.secret, { area: 'devices' });
  assert.equal(row().last_used_at, T0);
  d.now = T0 + 60;
  d.useApi(t.secret, { area: 'devices' });
  assert.equal(row().last_used_at, T0 + 60);
  d.now = T0 + 200;
  d.lookup({ credential: t.secret, credential_kind: 'agent_token', purpose: 'read' });
  assert.equal(row().last_used_at, T0 + 200);
  const c = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  d.useDfu(c.secret, 'job-1');
  assert.equal(d.tokens.get(c.token.id).last_used_at, T0 + 200);
  d.now = T0 + 300;
  d.useHold(c.secret, 'dev-1');
  assert.equal(d.tokens.get(c.token.id).last_used_at, T0 + 300);
});

test('a write with an agent token is audited with the token id beside the account; a read and a refused write are not', () => {
  const d = world();
  const t = minted(d, 'u-admin', agentBody(['devices'], 'write'));
  const r = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  d.useApi(t.secret, { area: 'devices' });
  d.useApi(r.secret, { area: 'devices', write: true });
  d.useApi(t.secret, { area: 'events', write: true });
  d.useApi(t.secret, { area: 'devices', write: true });
  const writes = d.audit.filter((e) => e.action === 'token_write');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].actor_id, 'u-admin');
  assert.equal(writes[0].token_id, t.token.id);
  assert.equal(writes[0].area, 'devices');
  assert.deepEqual(AUDIT_ACTIONS, ['token_minted', 'token_revoked', 'token_write']);
});

// ---- session lookup draft 9
test('the session lookup of an agent token: a Caller with credential agent_token, its id as session_ref, every other area forbidden; write needs write; no CSRF', () => {
  const d = world();
  const r = minted(d, 'u-admin', agentBody(['devices', 'events'], 'read'));
  const w = minted(d, 'u-admin', agentBody(['admin'], 'write'));
  const c = d.lookup({ credential: r.secret, credential_kind: 'agent_token', purpose: 'read' });
  assert.equal(c.status, 200);
  assert.deepEqual(c.body, { user_id: 'u-admin', session_ref: r.token.id, role: 'instance_admin', break_glass: false, display_name: 'Admin (synthetic)', capabilities: { devices: 'available', messaging: 'forbidden', send: 'forbidden', events: 'available', observations: 'forbidden', fleet: 'forbidden', admin: 'forbidden' }, expires_at: isoOf(T0 + 30 * 86400), credential: 'agent_token' });
  assert.deepEqual(d.lookup({ credential: r.secret, credential_kind: 'agent_token', purpose: 'write' }), { status: 403, body: { reason: 'out_of_scope', retryable: false } });
  for (const purpose of ['write', 'session', 'stream', 'read']) {
    const x = d.lookup({ credential: w.secret, credential_kind: 'agent_token', purpose, origin: 'https://elsewhere.example.test', sec_fetch_site: 'cross-site' });
    assert.equal(x.status, 200, purpose);
    assert.ok(!('csrf_token' in x.body), purpose);
  }
  assert.equal(d.lookup({ credential: r.secret, purpose: 'read' }).body.reason, 'unknown', 'a token sent as a cookie');
  assert.equal(d.lookup({ credential: r.secret, credential_kind: 'cookie', purpose: 'read' }).body.reason, 'unknown');
  d.revoke('u-admin', w.token.id);
  assert.equal(d.lookup({ credential: w.secret, credential_kind: 'agent_token', purpose: 'read' }).body.reason, 'unknown');
  assert.equal(isoOf(0), '1970-01-01T00:00:00.000Z');
});

// ---- the invariants and the helpers
test('the invariants see a secret or a hash where it must not be, a lifetime out of bounds, a missing audit entry and an open socket on a revoked token', () => {
  const fresh = () => { const d = world(); const m = minted(d, 'u-admin', agentBody(['devices'], 'read')); return { d, m, row: d.tokens.get(m.token.id) }; };
  let { d, m, row } = fresh();
  assert.deepEqual(d.invariants(), []);
  d.audit[0].note = m.secret;
  assert.ok(d.invariants().some((x) => /a secret is in/.test(x)));
  ({ d, m, row } = fresh());
  d.feed.push({ x: row.hash });
  assert.ok(d.invariants().some((x) => /hash of the secret/.test(x)));
  ({ d, m, row } = fresh());
  row.secret = m.secret;
  assert.ok(d.invariants().some((x) => /secret is stored/.test(x)));
  ({ d, m, row } = fresh());
  row.expires_at = row.created_at + 365 * 86400 + 1;
  assert.ok(d.invariants().some((x) => /outside the class's bounds/.test(x)));
  ({ d, m, row } = fresh());
  row.expires_at = row.created_at + 59;
  assert.ok(d.invariants().some((x) => /outside the class's bounds/.test(x)));
  ({ d, m, row } = fresh());
  d.audit.length = 0;
  assert.ok(d.invariants().some((x) => /mint entries/.test(x)));
  ({ d, m, row } = fresh());
  row.revoked_at = T0;
  assert.ok(d.invariants().some((x) => /revoked token without/.test(x)));
  ({ d, m, row } = fresh());
  d.audit.push({ ...d.audit[0], action: 'token_read' });
  assert.ok(d.invariants().some((x) => /not in the contract/.test(x)));
  ({ d } = fresh());
  const c = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  d.useHold(c.secret, 'dev-1');
  d.tokens.get(c.token.id).revoked_at = T0;
  d.audit.push({ ...d.audit[1], action: 'token_revoked', reason: 'revoked' });
  assert.ok(d.invariants().some((x) => /hold socket stays open/.test(x)));
});

test('a device token revoked because its minter lost access lists with device_id null, and only that one; the stored row and the audit keep the id', () => {
  const d = world({ fleets: { 'fl-b': { owners: ['u-owner-b', 'u-owner-a'] } } });
  const lost = minted(d, 'u-owner-a', devBody('connector', 'dev-3'));
  const moved = minted(d, 'u-owner-a', devBody('bridge', 'dev-1'));
  const plain = minted(d, 'u-owner-a', devBody('bridge', 'dev-2'));
  const enrol = minted(d, 'u-owner-a', devBody('connector', 'dev-2'));
  const ag = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  const live = minted(d, 'u-owner-a', devBody('connector', 'dev-1'));
  d.revoke('u-owner-a', plain.token.id);
  d.removeOwner('fl-b', 'u-owner-a', 'u-admin');
  d.revokeEnrolment('dev-2', 'u-admin');
  d.transferFleet('fl-a', 'u-owner-a2', 'u-outsider', 'u-admin');
  d.revoke('u-admin', ag.token.id);
  const shown = Object.fromEntries(d.list('u-owner-a').body.tokens.map((x) => [x.id, [x.binding.device_id, x.revoked_reason]]));
  assert.deepEqual(shown, {
    [lost.token.id]: [null, 'minter_lost_role'], [moved.token.id]: [null, 'fleet_transferred'], [plain.token.id]: ['dev-2', 'revoked'],
    [enrol.token.id]: ['dev-2', 'enrolment_revoked'], [live.token.id]: [null, 'fleet_transferred'],
  });
  assert.deepEqual(d.list('u-admin').body.tokens[0].binding, { areas: ['devices'], access: 'read' });
  assert.equal(d.tokens.get(lost.token.id).binding.device_id, 'dev-3', 'the stored row keeps the id');
  assert.ok(d.audit.filter((x) => x.action === 'token_revoked').every((x) => x.class === 'agent' || typeof x.binding.device_id === 'string'), 'the audit keeps the id');
  for (const x of d.list('u-owner-a').body.tokens) assert.ok(REDACTED_REASONS.includes(x.revoked_reason) === (x.binding.device_id === null), x.id);
  assert.deepEqual(REDACTED_REASONS, ['minter_lost_role', 'fleet_transferred']);
});

test('the record schemas allow device_id null only on a token revoked with minter_lost_role or fleet_transferred; a mint and an audit entry never', () => {
  const { check } = buildContext();
  const rec = (device_id, revoked_reason) => ({ id: 'tok-1', class: 'bridge', label: 'bridge', binding: { device_id }, fleet_id: null, minted_by: 'u-owner-a', created_at: 1, expires_at: 2, last_used_at: null, revoked_at: revoked_reason ? 1 : null, revoked_reason });
  for (const [r, ok] of [[rec(null, 'minter_lost_role'), true], [rec(null, 'fleet_transferred'), true], [rec('dev-1', 'minter_lost_role'), true], [rec('dev-1', 'revoked'), true], [rec('dev-1', null), true],
    [rec(null, 'revoked'), false], [rec(null, 'enrolment_revoked'), false], [rec(null, 'device_retired'), false], [rec(null, 'account_disabled'), false], [rec(null, null), false]]) {
    assert.equal(check.Token(r), ok, `Token ${JSON.stringify([r.binding, r.revoked_reason])}`);
    assert.equal(check.TokenStandalone(r), ok, `token.schema.json ${JSON.stringify([r.binding, r.revoked_reason])}`);
  }
  assert.equal(check.MintRequest({ class: 'bridge', label: 'b', binding: { device_id: null } }), false);
  const ex = JSON.parse(readFileSync('access-tokens/v1/fixtures/examples.json', 'utf8'));
  assert.equal(check.AuditStandalone(ex.audit_entry), true);
  const nulled = { ...ex.audit_entry, class: 'bridge', binding: { device_id: null } };
  assert.equal(check.AuditStandalone(nulled), false);
  assert.equal(check.AuditEntry(nulled), false);
});

test('the validator refuses a record that hides its device id for another reason, or shows it after its minter lost access', () => {
  const ctx = buildContext();
  const c12 = ctx.files['bridge.json'].cases.find((x) => x.id === 'bridge-12');
  const c06 = ctx.files['shared.json'].cases.find((x) => x.id === 'shared-06');
  const view = TokenService.prototype.view;
  TokenService.prototype.view = function (row) { const v = view.call(this, row); if (row.class !== 'agent' && row.revoked_reason) v.binding = { device_id: this.tokens.get(row.id).binding.device_id }; return v; };
  try { assert.ok(replayCase(c12, ctx).some((m) => /revoked with minter_lost_role, still shows its device id/.test(m))); } finally { TokenService.prototype.view = view; }
  TokenService.prototype.view = function (row) { const v = view.call(this, row); if (row.class !== 'agent' && row.revoked_reason) v.binding = { device_id: null }; return v; };
  try { assert.ok(replayCase(c06, ctx).some((m) => /hides its device id, and it is not revoked because its minter lost access/.test(m))); } finally { TokenService.prototype.view = view; }
  refuses((r, w) => { const f = r('cases/connector.json'); f.cases = f.cases.filter((x) => x.id !== 'connector-13'); w('cases/connector.json', f); }, /no case lists a device token revoked with fleet_transferred, its device id hidden/, 'no redacted transfer');
});

test('the merge of a world and subset', () => {
  const base = { a: { b: 1, c: [1, 2] }, d: 1 };
  assert.deepEqual(mergeWorld(base, { a: { c: [3] }, e: 2 }), { a: { b: 1, c: [3] }, d: 1, e: 2 });
  assert.deepEqual(base, { a: { b: 1, c: [1, 2] }, d: 1 });
  assert.ok(subset({ a: 1 }, { a: 1, b: 2 }));
  assert.ok(!subset({ a: [1] }, { a: [1, 2] }));
  assert.ok(!subset({ a: 1 }, { a: 2 }));
  assert.ok(!subset({ a: {} }, { a: null }));
});

test('the codes are the statuses the document declares', () => {
  assert.deepEqual(ERRORS, { unauthenticated: 401, token_cannot_mint: 403, forbidden: 403, not_found: 404, invalid_value: 422, invalid_expiry: 422, fleet_mismatch: 422, rate_limited: 429 });
  assert.deepEqual([HOLD_ACCEPTED, HOLD_REFUSED, DFU_REFUSED], [101, 403, 404]);
  const d = world();
  for (const code of Object.keys(ERRORS)) { const f = d.fail(code); assert.equal(f.status, ERRORS[code]); assert.equal(f.error.retryable, code === 'rate_limited'); }
});

// ---- the validator refuses what it must
test('the validator refuses a case that proves nothing, a rule nobody exercises and a citation of a rule that does not exist', () => {
  refuses((r, w) => { const f = r('cases/agent.json'); delete f.cases[8].steps[4].expect; w('cases/agent.json', f); }, /agent-09 step 5 \(peek\): a peek that asserts nothing/, 'a vacuous peek');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[5].steps.push({ do: 'tick', seconds: 1 }); w('cases/agent.json', f); }, /does not end on an assertion/, 'a case ending on an action');
  refuses((r, w) => { const f = r('cases/agent.json'); delete f.cases[5].steps[1].expect; w('cases/agent.json', f); }, /a use with no expectation/, 'a use with no expectation');
  refuses((r, w) => { const f = r('cases/agent.json'); delete f.cases[0].steps[0].expect; w('cases/agent.json', f); }, /a request with no expectation/, 'a request with no expectation');
  refuses((r, w) => { const f = r('cases/lookup.json'); delete f.cases[0].steps[1].expect; w('cases/lookup.json', f); }, /a lookup with no expectation/, 'a lookup with no expectation');
  refuses((r, w) => { const f = r('cases/lookup.json'); f.cases[1].rules = ['at-lookup-agent']; w('cases/lookup.json', f); }, /no case exercises the rule at-lookup-scope/, 'an uncited rule');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[0].rules.push('at-nothing'); w('cases/agent.json', f); }, /cites a rule that does not exist: at-nothing/, 'a rule that does not exist');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[1].id = f.cases[0].id; w('cases/agent.json', f); }, /id repeats/, 'a repeated id');
  refuses((r, w) => { const f = r('cases/connector.json'); f.cases = f.cases.filter((c) => !['connector-11', 'connector-12', 'connector-13'].includes(c.id)); w('cases/connector.json', f); }, /no case revokes a token with the reason fleet_transferred|no case makes the change transfer/, 'a reason no case reaches');
  refuses((r, w) => { const f = r('cases/bridge.json'); f.cases = f.cases.filter((c) => c.id !== 'bridge-12'); w('cases/bridge.json', f); }, /no case makes the change end_assignment/, 'a change no case makes');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases = f.cases.filter((c) => c.id !== 'agent-13'); w('cases/agent.json', f); }, /no case asserts the error code rate_limited/, 'an error code no case asserts');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[1].steps[0].expect.status = 201; w('cases/agent.json', f); }, /status 422, expected 201/, 'a wrong expectation');
  refuses((r, w) => { const f = r('cases/agent.json'); delete f.cases[1].steps[0].schema_invalid; w('cases/agent.json', f); }, /request body does not match MintRequest/, 'a body the schema refuses, unmarked');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[0].steps[0].schema_invalid = true; w('cases/agent.json', f); }, /marked schema_invalid, and the schema accepts it/, 'a valid body marked invalid');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[5].steps[1].via = 'socket'; w('cases/agent.json', f); }, /unknown way in socket|steps\/1\/via/, 'an unknown way in');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[10].steps[2].op = 'promote'; w('cases/agent.json', f); }, /unknown world action promote/, 'an unknown world action');
  refuses((r, w) => { const f = r('cases/bridge.json'); f.cases[5].steps[2].what = 'secrets'; w('cases/bridge.json', f); }, /unknown peek secrets/, 'an unknown peek');
  refuses((r, w) => { const f = r('cases/agent.json'); f.cases[12].steps[5].expect.retry_after_s = 31; w('cases/agent.json', f); }, /retry_after_s 30, expected 31/, 'a wrong Retry-After');
  refuses((r, w) => { const f = r('cases/lookup.json'); f.cases[0].steps[1].expect.body.credential = 'session'; w('cases/lookup.json', f); }, /expected .*credential/, 'a wrong lookup body');
  refuses((r, w) => { const f = r('cases/lookup.json'); f.cases[1].steps[1].expect.status = 200; w('cases/lookup.json', f); }, /status 403, expected 200/, 'a wrong lookup status');
  refuses((r, w) => { const f = r('cases/connector.json'); f.cases[8].steps[12].expect.count = 5; w('cases/connector.json', f); }, /6 audit, expected 5/, 'a wrong count');
  refuses((r, w) => { const f = r('cases/shared.json'); f.cases[0].steps[3].expect.body.tokens[0].label = 'other'; w('cases/shared.json', f); }, /expected/, 'a wrong list');
});

test('the validator refuses a document, a profile or a fixture that disagrees with the reference', () => {
  refuses((r, w, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace('expires_in_s: { type: integer, minimum: 60, maximum: 604800', 'expires_in_s: { type: integer, minimum: 60, maximum: 604801')); }, /bounds the expiry of bridge/, 'a bridge cap in the document');
  refuses((r, w, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace('version: 1.0.0-draft.1', 'version: 1.0.0-draft.2')); }, /is not the reference's/, 'another version');
  refuses((r, w, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace('enum: [unauthenticated, token_cannot_mint, forbidden,', 'enum: [unauthenticated, forbidden,')); }, /Error codes differ/, 'an error code missing');
  refuses((r, w, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace("enum: [devices, messaging, send, events, observations, fleet, admin]\n      description: 'An area", "enum: [devices, messaging, send, events, observations, fleet]\n      description: 'An area")); }, /areas differ/, 'an area missing');
  refuses((r, w, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace("        rate_limit_per_min: { type: integer, minimum: 1, maximum: 600, description: 'An agent token only.' }", "        rate_limit_per_min: { type: integer, minimum: 1, maximum: 600, description: 'An agent token only.' }\n        secret_sha256: { type: string }")); }, /a member for the secret or its hash/, 'a hash in the record');
  refuses((r, w, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace("pattern: '^mtk_[0-9a-f]{64}$'", () => "pattern: '^mtk_[0-9a-f]{32}$'")); }, /secret pattern differs/, 'a shorter secret');
  refuses((r, w) => { const p = r('profile.json'); p.classes[1].cap_s = 8 * 86400; w('profile.json', p); }, /classes differ/, 'a cap in the profile');
  refuses((r, w) => { const p = r('profile.json'); p.parameters.rate_cap_per_min = 1000; w('profile.json', p); }, /parameters differ/, 'a parameter in the profile');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ ...p.rules[0] }); w('profile.json', p); }, /rule id repeats/, 'a repeated rule');
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].rules.push('at-gone'); w('profile.json', p); }, /cites a rule that does not exist: at-gone/, 'a decision citing nothing');
  refuses((r, w) => { const f = r('fixtures/revoked.json'); f.revoked_at = 1; w('fixtures/revoked.json', f); }, /is not the body the case produces/, 'a fixture that drifts');
  refuses((r, w) => { const f = r('fixtures/token-list.json'); f.tokens[0].secret = `mtk_${'0'.repeat(63)}1`; w('fixtures/token-list.json', f); }, /does not match the schema|is not the body/, 'a secret in a list fixture');
  refuses((r, w) => { const ex = r('fixtures/examples.json'); ex.invalid.token_ok = ex.token_record; w('fixtures/examples.json', ex); }, /must refuse token_ok/, 'a document the schema accepts');
  refuses((r, w) => { const x = r('cases/world.json'); x.contract = 'mecon-access-tokens/9.9.9'; w('cases/world.json', x); }, /cases\/world.json names/, 'a world of another contract');
  refuses((r, w) => { const f = r('cases/agent.json'); f.contract = 'mecon-access-tokens/9.9.9'; w('cases/agent.json', f); }, /cases\/agent.json names mecon-access-tokens\/9.9.9/, 'a case file of another contract');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replace('`at-fleet-transferred`:', '`at-fleet-gone`:').replaceAll('`at-fleet-transferred`', 'at-fleet-transferred')); }, /does not state the rule at-fleet-transferred/, 'a rule missing from the README');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replaceAll('`dc-new-owner-chooses`', 'dc-new-owner-chooses')); }, /does not state the decision dc-new-owner-chooses/, 'a decision missing from the README');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replaceAll('`fixtures/revoked.json`', 'revoked')); }, /does not reference fixtures\/revoked.json/, 'a file missing from the README');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replace('## Open choices for the owner', '## Open questions')); }, /no "Open choices for the owner"/, 'no open choices section');
});

test('the validator refuses a session lookup document of another major or without the agent token members', () => {
  const edit = (from, to) => (r, w, dir, root) => { const p = join(root, 'session-lookup/v1/openapi.yaml'); const t = readFileSync(p, 'utf8'); assert.ok(t.includes(from), from); writeFileSync(p, t.replace(from, to)); };
  refuses(edit('version: 1.0.0-', 'version: 0.9.0-'), /presents agent tokens through major 1/, 'another major');
  const bumped = withCopy((r, w, dir, root) => { const p = join(root, 'session-lookup/v1/openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace(/version: 1\.0\.0-draft\.\d+/, 'version: 1.0.0-draft.999')); });
  assert.equal(bumped.failures, 0, bumped.messages);
  refuses(edit('enum: [expired, revoked, unknown, csrf_failed, origin_rejected, out_of_scope, authorization_stale]', 'enum: [expired, revoked, unknown, csrf_failed, origin_rejected, authorization_stale]'), /session-lookup Denied has no out_of_scope/, 'no out_of_scope');
  refuses(edit('enum: [cookie, agent_token]', 'enum: [cookie]'), /no credential_kind/, 'no agent_token kind');
  refuses(edit('enum: [session, agent_token]', 'enum: [session]'), /session-lookup Caller has no optional credential/, 'no agent_token caller');
  refuses(edit('    | `out_of_scope` | 403 |', '    | `beyond` | 403 |'), /no row for out_of_scope/, 'no facade row');
  refuses((r, w, dir, root) => rmSync(join(root, 'session-lookup'), { recursive: true }), /is not beside this contract/, 'no session lookup');
});

test('the validator refuses a private name, an issue number, a host name, a literal token and a secret that is not a placeholder', () => {
  const at = (f) => (r, w) => { const x = r('cases/world.json'); x.note = f; w('cases/world.json', x); };
  const j = (...p) => p.join('');
  refuses(at(`see ${j('#', '41')}4`), /issue-style number/, 'an issue number');
  refuses(at(j('dei', 'mos')), /private name/, 'a private name');
  refuses(at(j('bil', 'bo')), /private name/, 'a board name');
  refuses(at('api.real-host.com'), /host name that is not reserved/, 'a host name');
  refuses(at('Bearer abcdefgh12345'), /literal token/, 'a literal token');
  refuses(at(`mtk_${'0123456789abcdef'.repeat(4)}`), /not an obvious placeholder/, 'a secret that looks random');
  const msgs = [];
  scan('x', `mtk_${'0'.repeat(63)}1 mtk_${'e'.repeat(64)} host.example.test`, (m) => msgs.push(m));
  assert.deepEqual(msgs, []);
  scan('x', `mtk_${'0'.repeat(30)}${'7f'.repeat(17)}`, (m) => msgs.push(m));
  assert.equal(msgs.length, 1);
});

test('the validator refuses an answer, an audit entry or a lookup that does not match its schema', () => {
  const ctx = buildContext();
  const c = ctx.files['agent.json'].cases[0];
  assert.deepEqual(replayCase(c, ctx), []);
  const broken = { ...ctx, check: { ...ctx.check, MintResult: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(c, broken).some((m) => /does not match MintResult/.test(m)));
  const noAudit = { ...ctx, check: { ...ctx.check, AuditStandalone: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(c, noAudit).some((m) => /audit-entry.schema.json/.test(m)));
  const noAuditDoc = { ...ctx, check: { ...ctx.check, AuditEntry: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(c, noAuditDoc).some((m) => /AuditEntry in the document/.test(m)));
  const noRecord = { ...ctx, check: { ...ctx.check, TokenStandalone: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(c, noRecord).some((m) => /token.schema.json/.test(m)));
  const l = ctx.files['lookup.json'].cases[0];
  const noCaller = { ...ctx, check: { ...ctx.check, Caller: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(l, noCaller).some((m) => /session lookup's Caller/.test(m)));
  const noReq = { ...ctx, check: { ...ctx.check, LookupRequest: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(l, noReq).some((m) => /LookupRequest/.test(m)));
  const fb = ctx.files['agent.json'].cases.find((x) => x.id === 'agent-09');
  const noFeed = { ...ctx, check: { ...ctx.check, RevocationItem: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(fb, noFeed).some((m) => /RevocationItem/.test(m)));
  const err = { ...ctx, check: { ...ctx.check, Error: Object.assign(() => false, { errors: [] }) } };
  assert.ok(replayCase(ctx.files['agent.json'].cases[3], err).some((m) => /error body/.test(m)));
  assert.ok(replayCase(ctx.files['agent.json'].cases[5], err).some((m) => /error body/.test(m)));
  // the reference's own secret, sent as a list answer, is caught
  const leaky = { ...ctx.files['shared.json'].cases[0], steps: [...ctx.files['shared.json'].cases[0].steps] };
  const orig = TokenService.prototype.view;
  TokenService.prototype.view = function (row) { return { ...orig.call(this, row), label: this.issued[0] ?? row.label }; };
  try { assert.ok(replayCase(leaky, ctx).some((m) => /a secret is in the answer/.test(m))); } finally { TokenService.prototype.view = orig; }
  TokenService.prototype.view = function (row) { return { ...orig.call(this, row), label: row.hash.slice(0, 64) }; };
  try { assert.ok(replayCase(leaky, ctx).some((m) => /hash of a secret is in the answer/.test(m))); } finally { TokenService.prototype.view = orig; }
});

test('one refusal per way in: the validator refuses a reference that tells an expired token from an unknown one', () => {
  const orig = TokenService.prototype.useApi;
  TokenService.prototype.useApi = function (secret, o) {
    const r = orig.call(this, secret, o);
    const row = this.byHash(secret);
    if (r.status === 401 && row && this.now >= row.expires_at) r.error.message = 'expired';
    return r;
  };
  try {
    const r = withCopy(() => {});
    assert.ok(r.failures > 0 && /answers an unusable token in more than one way/.test(r.messages), r.messages.slice(0, 400));
  } finally { TokenService.prototype.useApi = orig; }
  const h = TokenService.prototype.useHold;
  TokenService.prototype.useHold = function (secret, device) { const r = h.call(this, secret, device); return r.status === 403 && !this.byHash(secret) ? { status: 401 } : r; };
  try {
    const r = withCopy(() => {});
    assert.ok(r.failures > 0 && /hold socket refuses in more than one way/.test(r.messages), r.messages.slice(0, 400));
  } finally { TokenService.prototype.useHold = h; }
});

test('the validator refuses a replay that fails a check it makes per step: a use status, a peek item, an undeclared status, a stored hash, a CSRF token, a way in, an invariant', () => {
  const ctx = buildContext();
  const file = (f) => ctx.files[`${f}.json`].cases;
  const edited = (c, fn) => { const x = JSON.parse(JSON.stringify(c)); fn(x); return x; };
  const has = (msgs, re, why) => assert.ok(msgs.some((m) => re.test(m)), `${why}: ${msgs.join(' | ').slice(0, 500)}`);
  // a use whose status differs from the expectation, with the same code
  has(replayCase(edited(file('agent')[5], (c) => { c.steps[3].expect.status = 401; }), ctx), /agent-06 step 4 \(use api\): status 403, expected 401/, 'a use status');
  // a peek item that differs
  has(replayCase(edited(file('agent')[8], (c) => { c.steps[4].expect.items[0].reason = 'device_retired'; }), ctx), /feed\[0\] is .*, expected .*device_retired/, 'a peek item');
  // a way in the replay does not know, past the schema
  has(replayCase(edited(file('agent')[5], (c) => { c.steps[1].via = 'socket'; }), ctx), /unknown way in socket/, 'a way in');
  // an answer with a status the document does not declare
  const rv = TokenService.prototype.revoke;
  TokenService.prototype.revoke = function (...a) { const r = rv.apply(this, a); return r.status === 200 ? { ...r, status: 409 } : r; };
  try { has(replayCase(file('agent')[8], ctx), /status 409 is not declared for revokeToken/, 'an undeclared status'); } finally { TokenService.prototype.revoke = rv; }
  // a stored hash that is not the SHA-256 of the secret handed out
  const mint = TokenService.prototype.mint;
  TokenService.prototype.mint = function (...a) { const r = mint.apply(this, a); if (r.status === 201) this.tokens.get(r.body.token.id).hash = sha256(`x${r.body.secret}`); return r; };
  try { has(replayCase(file('agent')[0], ctx), /the stored hash is not the SHA-256 of the secret/, 'a stored hash'); } finally { TokenService.prototype.mint = mint; }
  // a CSRF token in the Caller of an agent token
  const lookup = TokenService.prototype.lookup;
  TokenService.prototype.lookup = function (b) { const r = lookup.call(this, b); return r.status === 200 ? { ...r, body: { ...r.body, csrf_token: 'synthetic-csrf' } } : r; };
  try { has(replayCase(file('lookup')[0], ctx), /a CSRF token for an agent token/, 'a CSRF token'); } finally { TokenService.prototype.lookup = lookup; }
  // whatever the invariants report is a failure of the step
  const inv = TokenService.prototype.invariants;
  TokenService.prototype.invariants = function () { return ['synthetic invariant broken']; };
  try { has(replayCase(file('agent')[0], ctx), /step 1 \(mint\): synthetic invariant broken/, 'an invariant'); } finally { TokenService.prototype.invariants = inv; }
});

test('the validator refuses cases in which no token ends with a reason, even when the change that should end it is made', () => {
  const end = TokenService.prototype.end;
  TokenService.prototype.end = function (row, reason, actor) { return end.call(this, row, reason === 'minter_lost_role' ? 'revoked' : reason, actor); };
  try {
    const r = withCopy(() => {});
    assert.ok(r.failures > 0 && /no case revokes a token with the reason minter_lost_role/.test(r.messages), r.messages.slice(0, 400));
  } finally { TokenService.prototype.end = end; }
});

test('a prefix of a secret, or the secret with one digit changed, opens nothing', () => {
  const d = world();
  const { secret } = minted(d, 'u-admin', agentBody(['devices'], 'read'));
  assert.equal(d.useApi(secret, { area: 'devices' }).status, 200);
  for (const s of [secret.slice(0, 12), secret.slice(0, 40), secret.slice(0, -1), `${secret.slice(0, -1)}${secret.endsWith('0') ? '1' : '0'}`]) {
    assert.equal(d.useApi(s, { area: 'devices' }).status, 401, s.length);
    assert.deepEqual(d.lookup({ credential: s, credential_kind: 'agent_token', purpose: 'read' }).body, { reason: 'unknown', retryable: false });
  }
});

test('the generator writes the same files twice and refuses nothing when nothing changed', () => {
  const a = spawnSync('node', ['scripts/gen-access-tokens.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /the committed files are what the generators produce/);
});

test('every case file replays on a fresh context, and every lookup fits the session lookup\'s schemas', () => {
  const ctx = buildContext();
  for (const name of ['LookupRequest', 'Caller', 'Denied', 'RevocationItem', 'MintRequest', 'Token', 'AuditEntry', 'TokenStandalone', 'AuditStandalone']) assert.equal(typeof ctx.check[name], 'function', name);
  for (const [f, cf] of Object.entries(ctx.files)) for (const c of cf.cases) assert.deepEqual(replayCase(c, ctx), [], `${f} ${c.id}`);
  for (const via of ['api', 'hold', 'dfu']) assert.ok(ctx.refusals[via].size >= 1, via);
});

test('the validator refuses a profile that builds on no contract', () => {
  refuses((r, w) => { const p = r('profile.json'); p.builds_on.x = 'nowhere/v1'; w('profile.json', p); }, /builds_on\.x: nowhere\/v1 is not a contract directory/, 'a contract that is not there');
});
