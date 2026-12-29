// Tests of the settings and fleet scopes contract checks: that the shipped contract passes, that the authorization of the
// reference agrees, for every account and every subject, with an oracle written from the roles and permissions tables, that
// the helpers behave (a value check, the confirmation modes, the merge of a world), that a secret is never in an answer, and
// that the validator refuses what it must (a vacuous case, an unexercised rule, a permission the catalogue widens, a fixture
// that is not what a case produces, a private name). The mutation script (scripts/mutation-settings-scopes.mjs) breaks the
// reference and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSettingsScopes, replayCase, buildContext, catalogueProblems, subset } from './validate-settings-scopes.mjs';
import { fold, KINDS, cmpStamp } from '../federation-reference.mjs';
import { INVITE_PENDING_MAX, INVITE_DAILY_MAX, INVITE_WINDOW_S, Deployment, stampOf, compareStamps, toFederationEvent, mergeWorld, JOB_TTL_S, invalidValue, needsConfirmation, CATALOGUE, SCOPES, PRINCIPALS, ERRORS, PREVIEW_TTL_S, INVITATION_TTL_S, MAX_SECRET_LENGTH, NO_PREVIEW_FOR } from '../settings-scopes-reference.mjs';
import { WORLD } from './scripts/settings-scopes/world.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'ss-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('archive/settings-scopes/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateSettingsScopes(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages.slice(0, 600)}`); };
const world = (patch) => new Deployment(mergeWorld(WORLD, patch ?? {}));
const doc = (name) => JSON.parse(readFileSync(`archive/settings-scopes/v1/cases/${name}.json`, 'utf8'));
const findCase = (f, id) => f.cases.find((c) => c.id === id);
const clone = (v) => JSON.parse(JSON.stringify(v));
const keyOf = (scope, key) => CATALOGUE.find((c) => c.scope === scope && c.key === key);

test('the settings and fleet scopes contract validates, with 88 cases', () => {
  const r = quiet(() => validateSettingsScopes());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 88);
  assert.ok(r.cases >= 40);
});

test('the generated files are what the generators produce', () => {
  const r = spawnSync('node', ['archive/scripts/gen-settings-scopes.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

// ---- an oracle written from the roles and permissions tables, in terms of roles and not of principals
const facts = (w, actor) => ({
  admin: w.users[actor]?.admin === true,
  owns: (f) => w.fleets[f]?.owners.includes(actor) === true,
  member: (f) => w.fleets[f]?.members.includes(actor) === true,
});
/** What the documents say: whether the caller may know the subject, whether each key is readable, whether it is writable. */
const oracle = (w, actor, scope, subject, spec) => {
  const f = facts(w, actor);
  if (scope === 'user') { const self = actor === subject; return { related: self || f.admin, read: self, write: self && !spec.readonly }; }
  if (scope === 'application') { const mine = w.installations[subject].user === actor; return { related: mine, read: mine, write: mine && !spec.readonly }; }
  if (scope === 'device') {
    const dev = w.devices[subject];
    const assigned = dev.assigned === actor;
    const connected = dev.connected_by === actor;
    const owner = f.owns(dev.fleet);
    const related = assigned || connected || owner || f.member(dev.fleet) || f.admin;
    const read = spec.key === 'wifi.psk' ? owner : assigned || owner;
    const write = spec.readonly ? false : spec.cls === 'personal' ? (assigned && connected) || owner : owner;
    return { related, read, write: write && dev.capabilities.includes(spec.key) };
  }
  if (scope === 'fleet') { const owner = f.owns(subject); return { related: owner || f.member(subject) || f.admin, read: owner || (f.admin && ['fleet.name', 'fleet.owners', 'sharing.observations'].includes(spec.key)), write: owner && !spec.readonly }; }
  if (scope === 'deployment') return { related: true, read: f.admin, write: f.admin && !spec.readonly };
  const serving = w.nodes[subject].serves.some((x) => f.owns(x));
  return { related: f.admin || serving, read: f.admin || (serving && spec.cls === 'summary'), write: f.admin && !spec.readonly };
};
const subjectsOf = (w) => ({ user: Object.keys(w.users), application: Object.keys(w.installations), device: Object.keys(w.devices), fleet: Object.keys(w.fleets), deployment: [w.id], infrastructure: Object.keys(w.nodes) });

test('for every account and every subject, what the reference lets be read and written is what the documents say, and nothing else', () => {
  const w = world({ features: { co_owners: true }, fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  let combos = 0;
  for (const actor of Object.keys(w.users)) {
    for (const scope of SCOPES) {
      for (const subject of subjectsOf(w)[scope]) {
        const specs = CATALOGUE.filter((c) => c.scope === scope);
        const o = specs.map((spec) => [spec, oracle(w, actor, scope, subject, spec)]);
        const r = w.readSettings(actor, scope, subject);
        const caps = w.capabilities(actor, { scope, subject_id: subject });
        const label = `${actor} on ${scope}/${subject}`;
        if (w.users[actor].disabled) { assert.equal(r.status, 401, label); continue; }
        const related = o[0][1].related;
        const readable = o.filter(([, x]) => x.read).map(([s]) => s.key);
        if (!related) { assert.equal(r.status, 404, label); assert.equal(caps.status, 404, label); continue; }
        if (!readable.length) { assert.equal(r.status, 403, `${label} ${JSON.stringify(r)}`); } else {
          assert.equal(r.status, 200, label);
          assert.deepEqual(r.body.settings.map((s) => s.key).sort(), readable.sort(), label);
        }
        assert.equal(caps.status, 200, label);
        for (const [spec, x] of o) {
          const k = caps.body.subject.keys.find((y) => y.key === spec.key);
          if (!x.read && !x.write) { assert.equal(k, undefined, `${label} ${spec.key}`); continue; }
          assert.equal(k.read, x.read, `${label} ${spec.key} read`);
          assert.equal(k.write, x.write, `${label} ${spec.key} write`);
        }
        // a write is attempted for every writable key and every key that is not: the answer says which
        for (const [spec, x] of o.filter(([s]) => !s.secret)) {
          const answer = w.previewChanges(actor, scope, subject, { changes: [{ key: spec.key, value: spec.default }] });
          if (x.write) assert.equal(answer.status, 200, `${label} ${spec.key} preview ${JSON.stringify(answer)}`);
          else assert.notEqual(answer.status, 200, `${label} ${spec.key} preview must be refused`);
        }
        combos++;
      }
    }
  }
  assert.ok(combos > 80, `${combos} combinations`);
});

test('an Instance Admin holds no fleet principal, an owner none of the Deployment, an account that is both holds both', () => {
  const w = world();
  assert.deepEqual([...w.standing('u-admin', 'fleet', 'fl-a').held], ['instance_admin']);
  assert.deepEqual([...w.standing('u-both', 'fleet', 'fl-a').held], ['instance_admin']);
  assert.deepEqual([...w.standing('u-both', 'fleet', 'fl-c').held].sort(), ['fleet_owner', 'instance_admin']);
  assert.deepEqual([...w.standing('u-admin', 'device', 'dev-1').held], []);
  assert.deepEqual([...w.standing('u-owner-a', 'deployment', w.id).held], []);
    assert.deepEqual([...w.standing('u-both', 'deployment', w.id).held], ['instance_admin']);
  assert.deepEqual([...w.standing('u-owner-a', 'infrastructure', 'node-1').held], ['fleet_owner']);
  assert.deepEqual([...w.standing('u-owner-b', 'infrastructure', 'node-1').held], []);
  assert.deepEqual([...w.standing('u-user-1', 'device', 'dev-1').held].sort(), ['assigned_user', 'assigned_user_connected']);
  assert.deepEqual([...w.standing('u-user-2', 'device', 'dev-2').held], ['assigned_user']);
  assert.deepEqual([...w.standing('u-outsider', 'device', 'dev-3').held], []);
  assert.equal(w.standing('u-outsider', 'device', 'dev-3').related, true);
  assert.equal(w.standing('u-outsider', 'device', 'dev-1').related, false);
  assert.equal(w.standing('u-admin', 'application', 'app-1').related, false);
  assert.equal(w.standing('u-admin', 'user', 'u-user-1').related, true);
  assert.equal(w.standing('u-user-2', 'user', 'u-user-1').related, false);
  assert.equal(w.standing('u-owner-b', 'fleet', 'fl-a').related, false);
  assert.equal(w.standing('u-user-1', 'fleet', 'fl-a').related, true);
  assert.equal(w.standing('u-user-1', 'fleet', 'fl-nobody').exists, false);
  assert.equal(w.standing('u-user-1', 'device', 'dev-9').exists, false);
  assert.equal(w.standing('u-user-1', 'infrastructure', 'node-9').exists, false);
  assert.equal(w.standing('u-user-1', 'application', 'app-9').exists, false);
  assert.equal(w.standing('u-user-1', 'user', 'u-nobody').exists, false);
  assert.equal(w.standing('u-user-1', 'deployment', 'dep-x').exists, false);
});

test('the catalogue widens no permission, and the check that says so catches each way it could', () => {
  assert.deepEqual(catalogueProblems(), []);
  const edit = (scope, key, change) => CATALOGUE.map((c) => (c.scope === scope && c.key === key ? { ...c, ...change } : c));
  const has = (cat, re) => assert.ok(catalogueProblems(cat).some((m) => re.test(m)), JSON.stringify(catalogueProblems(cat)));
  has(edit('fleet', 'alerts.default_level', { read: ['fleet_owner', 'instance_admin'] }), /reads exactly the name, the owners and the sharing state/);
  has(edit('fleet', 'fleet.name', { read: ['fleet_owner'] }), /reads exactly the name, the owners and the sharing state/);
  has(edit('fleet', 'sharing.anonymous', { read: ['fleet_owner', 'instance_admin'] }), /reads exactly/);
  has(edit('fleet', 'defaults.wifi.psk', { read: ['fleet_owner', 'instance_admin'] }), /reads exactly/);
  has(edit('fleet', 'fleet.name', { write: ['fleet_owner', 'instance_admin'] }), /an Instance Admin writes nothing of a fleet/);
  has(edit('user', 'profile.display_name', { write: ['self', 'instance_admin'] }), /wider than the scope/);
  has(edit('deployment', 'deployment.name', { read: ['instance_admin', 'fleet_owner'] }), /wider than the scope/);
  has(edit('infrastructure', 'node.label', { write: ['instance_admin', 'fleet_owner'] }), /may not write infrastructure/);
  has(edit('infrastructure', 'node.location', { read: ['instance_admin', 'fleet_owner'] }), /only the summary/);
  has(edit('device', 'device.name', { write: ['assigned_user_connected', 'fleet_owner'] }), /only personal device keys/);
  has(edit('device', 'display.brightness', { write: ['assigned_user', 'fleet_owner'] }), /holding its connection/);
  has(edit('device', 'display.brightness', { write: [], readonly: false }), /nobody writes it/);
  has(edit('fleet', 'fleet.name', { readonly: true }), /read-only and writable/);
  has(edit('fleet', 'fleet.name', { read: [] }), /nobody reads it/);
  has(edit('fleet', 'defaults.wifi.psk', { default: 'x' }), /a secret has no default/);
  has(edit('fleet', 'defaults.wifi.psk', { confirm: 'always' }), /takes no confirmation/);
  has(edit('fleet', 'fleet.name', { secret: true }), /a secret has no default/);
  has(edit('fleet', 'fleet.name', { default: 5 }), /not a valid value/);
  has(edit('fleet', 'fleet.name', { scope: 'planet' }), /not a scope/);
  has(edit('fleet', 'fleet.name', { read: ['root'] }), /not a principal/);
  has(edit('fleet', 'fleet.name', { confirm: 'sometimes' }), /confirm sometimes/);
  has(edit('fleet', 'fleet.name', { confirm: 'decrease' }), /needs an integer/);
  has(edit('fleet', 'fleet.name', { confirm: 'to_false' }), /needs a boolean/);
  has(edit('fleet', 'fleet.name', { device: true }), /outside the device scope/);
  has(edit('device', 'display.brightness', { device: false }), /held on the device/);
  has(edit('fleet', 'fleet.name', { type: 'secret' }), /type secret without secret/);
  has([...CATALOGUE, CATALOGUE[0]], /listed twice/);
  has(CATALOGUE.filter((c) => c.scope !== 'infrastructure'), /scope infrastructure has no key/);
});

test('a value is checked against its key: type, enumeration, range, length and pattern', () => {
  const t = (scope, key, good, bad) => { for (const v of good) assert.equal(invalidValue(keyOf(scope, key), v), null, `${key} ${v}`); for (const v of bad) assert.ok(invalidValue(keyOf(scope, key), v), `${key} ${v}`); };
  t('user', 'notifications.enabled', [true, false], ['true', 1, null]);
  t('application', 'ui.theme', ['light', 'system'], ['neon', 1, true]);
  t('device', 'display.brightness', [0, 50, 100], [-1, 101, 5.5, '5', true]);
  t('deployment', 'retention.observations_days', [1, 365], [0, -5, 1.5, '1']);
  t('infrastructure', 'backup.interval_hours', [1, 720], [0, 721]);
  t('fleet', 'fleet.name', ['a', 'x'.repeat(64)], ['', 'x'.repeat(65), 5]);
  t('user', 'profile.display_name', ['', 'x'.repeat(64)], ['x'.repeat(65)]);
  t('application', 'ui.language', ['en', 'da-DK'], ['EN', 'english', 'da-dk', 'e']);
  t('deployment', 'ota.night_window_tz', ['UTC', 'Europe/Copenhagen'], ['', 'copenhagen', 'Europe/']);
});

test('which changes need the token of their preview: always, a fall, a switch off, and only when the value changes', () => {
  const m = (mode) => ({ confirm: mode });
  assert.equal(needsConfirmation(m('never'), 1, 2), false);
  assert.equal(needsConfirmation(m('always'), false, true), true);
  assert.equal(needsConfirmation(m('always'), true, false), true);
  assert.equal(needsConfirmation(m('always'), true, true), false);
  assert.equal(needsConfirmation(m('decrease'), 365, 30), true);
  assert.equal(needsConfirmation(m('decrease'), 365, 364), true);
  assert.equal(needsConfirmation(m('decrease'), 365, 366), false);
  assert.equal(needsConfirmation(m('decrease'), 365, 365), false);
  assert.equal(needsConfirmation(m('to_false'), true, false), true);
  assert.equal(needsConfirmation(m('to_false'), false, true), false);
  assert.equal(needsConfirmation(m('to_false'), false, false), false);
  assert.equal(CATALOGUE.filter((c) => c.confirm !== 'never').map((c) => `${c.scope}/${c.key}/${c.confirm}`).join(), 'fleet/sharing.observations/always,deployment/retention.observations_days/decrease,deployment/retention.coverage_days/decrease,infrastructure/backup.enabled/to_false');
  assert.equal(NO_PREVIEW_FOR(keyOf('device', 'sound.enabled')), true);
  assert.equal(NO_PREVIEW_FOR(keyOf('fleet', 'fleet.name')), false);
  assert.equal(NO_PREVIEW_FOR(keyOf('deployment', 'retention.coverage_days')), true);
});

test('the merge of a world: objects merge, arrays and scalars replace, and the base is not touched', () => {
  const base = { a: { b: 1, c: [1, 2] }, d: 5 };
  const patch = { a: { c: [3] }, e: 7, f: { g: [1] } };
  const merged = mergeWorld(base, patch);
  merged.f.g.push(2);
  merged.a.c.push(4);
  assert.deepEqual(patch, { a: { c: [3] }, e: 7, f: { g: [1] } }, 'the result shares nothing with the patch');
  assert.deepEqual(mergeWorld(base, patch), { a: { b: 1, c: [3] }, d: 5, e: 7, f: { g: [1] } });
  assert.equal(mergeWorld(base, [1]).length, 1);
  const arr = [1];
  assert.notEqual(mergeWorld(base, arr), arr);
  const merged2 = mergeWorld(base, { a: { c: [3] }, e: 7 });
  merged2.a.b = 9;
  assert.equal(base.a.b, 1);
  const merged3 = mergeWorld(base, { e: 7 });
  assert.deepEqual(merged3, { a: { b: 1, c: [1, 2] }, d: 5, e: 7 });
  merged3.a.c.push(9);
  assert.deepEqual(base, { a: { b: 1, c: [1, 2] }, d: 5 });
  assert.deepEqual(mergeWorld(base, { a: null }).a, null);
  assert.deepEqual(mergeWorld(base, {}), base);
  assert.notEqual(mergeWorld(base, {}), base);
  assert.deepEqual(mergeWorld(undefined, { x: 1 }), { x: 1 });
});

test('subset: objects by key, arrays by length and element, scalars exactly', () => {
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
});

// ---- the reference, directly
test('a preview writes nothing, makes a token only when a change needs one, and is good until its expiry and no longer', () => {
  const w = world();
  const p = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'display.brightness', value: 80 }] });
  assert.equal(p.status, 200);
  assert.equal(p.body.confirm_token, undefined);
  assert.equal(p.body.expires_at, w.now + PREVIEW_TTL_S);
  assert.equal(p.body.subject_rev, 0);
  assert.deepEqual([w.audit.length, w.events.length, w.jobs.length, w.store.size, w.revOf('device', 'dev-1')], [0, 0, 0, 0, 0]);
  w.now += PREVIEW_TTL_S - 1;
  assert.equal(w.applyChanges('u-owner-a', p.body.preview_id, { idempotency_key: 'k' }).status, 200);
  const q = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'display.brightness', value: 70 }] });
  w.now += PREVIEW_TTL_S;
  assert.equal(w.applyChanges('u-owner-a', q.body.preview_id, { idempotency_key: 'k2' }).error.code, 'preview_expired');
  const r = w.previewChanges('u-admin', 'deployment', w.id, { changes: [{ key: 'retention.coverage_days', value: 5 }] });
  assert.match(r.body.confirm_token, /^ct_[0-9a-f]{32}$/);
  const r2 = w.previewChanges('u-admin', 'deployment', w.id, { changes: [{ key: 'retention.coverage_days', value: 5 }] });
  assert.notEqual(r.body.confirm_token, r2.body.confirm_token, 'a token belongs to its preview');
});

test('a secret is in no answer, audit entry, event, job or error, and its status says only set or unset and when', () => {
  const w = world();
  const literal = 'Hunter-two-synthetic-9';
  const set = w.provisionSecret('u-owner-a', 'device', 'dev-1', 'wifi.psk', { action: 'set', value: literal });
  assert.equal(set.status, 200);
  w.now += 5;
  const seen = [
    set, w.readSettings('u-owner-a', 'device', 'dev-1'), w.readSecretStatus('u-owner-a', 'device', 'dev-1', 'wifi.psk'), w.readSecretStatus('u-owner-a', 'device', 'dev-1', 'wifi.psk', { reveal: true }),
    w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'wifi.psk', value: literal }] }), w.writeSetting('u-owner-a', 'device', 'dev-1', 'wifi.psk', { value: literal, expected_version: 0 }),
    w.provisionSecret('u-owner-a', 'device', 'dev-1', 'display.brightness', { action: 'set', value: literal }), w.provisionSecret('u-user-1', 'device', 'dev-1', 'wifi.psk', { action: 'set', value: literal }),
    w.capabilities('u-owner-a', { scope: 'device', subject_id: 'dev-1' }), w.readAudit('u-owner-a', { scope: 'device', subject_id: 'dev-1' }),
  ];
  for (const x of seen) assert.equal(JSON.stringify(x).includes(literal), false, JSON.stringify(x));
  assert.deepEqual(w.invariants([literal]), []);
  assert.deepEqual(w.readSecretStatus('u-owner-a', 'device', 'dev-1', 'wifi.psk').body, { key: 'wifi.psk', state: 'set', set_at: 1000000 });
  assert.equal(w.readSecretStatus('u-owner-a', 'device', 'dev-1', 'wifi.psk', { reveal: true }).error.code, 'secret_not_readable');
  assert.equal(w.readSecretStatus('u-owner-a', 'device', 'dev-1', 'wifi.psk', { reveal: false }).status, 200);
  assert.deepEqual(w.invariants(['sha-' + JSON.stringify(w.audit)]), []);
  w.audit.push({ id: 'aud-9', action: 'secret_read', note: literal });
  assert.equal(w.invariants([literal]).length >= 1, true, 'the invariant sees a literal and an action that is not in the contract');
  const bad = w.invariants([literal]).join();
  assert.match(bad, /secret literal/);
  assert.match(bad, /not in the contract/);
  w.fleets['fl-a'].owners = [];
  assert.match(w.invariants([]).join(), /fleet fl-a has no owner/);
});

test('a retried apply does nothing twice; a second key on a used preview, and a key of another preview, are refused', () => {
  const w = world();
  const p1 = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'display.brightness', value: 80 }] }).body.preview_id;
  const p2 = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'sound.enabled', value: false }] }).body.preview_id;
  const first = w.applyChanges('u-owner-a', p1, { idempotency_key: 'k' });
  assert.deepEqual(w.applyChanges('u-owner-a', p1, { idempotency_key: 'k' }), first);
  assert.equal(w.audit.length, 1);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.applyChanges('u-owner-a', p1, { idempotency_key: 'other' }).error.code, 'preview_consumed');
  assert.equal(w.applyChanges('u-owner-a', p2, { idempotency_key: 'k' }).error.code, 'idempotency_conflict');
  assert.equal(w.applyChanges('u-owner-a', p2, { idempotency_key: '' }).error.code, 'bad_request');
  assert.equal(w.applyChanges('u-owner-a', p2, {}).error.code, 'bad_request');
  assert.equal(w.applyChanges('u-owner-a2', p2, { idempotency_key: 'z' }).error.code, 'preview_not_found');
  assert.equal(w.applyChanges('u-owner-a', 'prv-77', { idempotency_key: 'z' }).error.code, 'preview_not_found');
  assert.equal(w.applyChanges('u-gone', p2, { idempotency_key: 'z' }).error.code, 'unauthenticated');
  assert.equal(w.applyChanges(undefined, p2, { idempotency_key: 'z' }).error.code, 'unauthenticated');
});

test('an apply is refused for a change of the device after the preview, however it came about', () => {
  for (const change of [
    (w) => w.writeSetting('u-user-1', 'user', 'u-user-1', 'notifications.enabled', { value: false, expected_version: 0 }) && w.bump('device', 'dev-1'),
    (w) => w.acknowledge('dev-1', 'display.brightness'),
    (w) => w.provisionSecret('u-owner-a', 'device', 'dev-1', 'wifi.psk', { action: 'set', value: 'abcdefgh' }),
    (w) => { const q = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'sound.enabled', value: false }] }); w.applyChanges('u-owner-a', q.body.preview_id, { idempotency_key: 'q' }); },
  ]) {
    const w = world();
    w.store.set('device/dev-1/display.brightness', { value: 60, removed: false, version: 1, acknowledged: null });
    const p = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'display.brightness', value: 80 }] });
    change(w);
    assert.equal(w.applyChanges('u-owner-a', p.body.preview_id, { idempotency_key: 'k' }).error.code, 'stale_preview');
  }
  const w = world();
  const p = w.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'display.brightness', value: 80 }] });
  w.writeSetting('u-user-1', 'user', 'u-user-1', 'notifications.enabled', { value: false, expected_version: 0 });
  assert.equal(w.applyChanges('u-owner-a', p.body.preview_id, { idempotency_key: 'k' }).status, 200, 'a write to another subject does not stale it');
});

test('direct writes: a version names the put it follows, and a key that needs a preview is refused whoever asks', () => {
  const w = world();
  assert.equal(w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A', expected_version: 1 }).error.code, 'version_conflict');
  assert.equal(w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A', expected_version: 0 }).body.version, 1);
  assert.equal(w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A', expected_version: 0 }).error.code, 'version_conflict');
  assert.equal(w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { reset: true, expected_version: 1 }).body.source, 'default');
  assert.equal(w.stored('fleet', 'fl-a', 'fleet.name').removed, true);
  assert.equal(w.revOf('fleet', 'fl-a'), 2);
  for (const [who, scope, subject, key] of [['u-admin', 'deployment', w.id, 'retention.coverage_days'], ['u-owner-a', 'fleet', 'fl-a', 'sharing.observations'], ['u-admin', 'infrastructure', 'node-1', 'backup.enabled'], ['u-owner-a', 'device', 'dev-1', 'sound.enabled']]) {
    assert.equal(w.writeSetting(who, scope, subject, key, { value: keyOf(scope, key).default, expected_version: 0 }).error.code, 'preview_required', key);
  }
  assert.equal(w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'Z', expected_version: 2 }).body.version, 3);
  w.auditDown = true;
  assert.equal(w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'Y', expected_version: 3 }).error.code, 'unavailable');
  assert.equal(w.stored('fleet', 'fl-a', 'fleet.name').version, 3);
});

test('an unsupported field is told before a missing preview and before a version', () => {
  const w = world();
  assert.equal(w.writeSetting('u-owner-a', 'device', 'dev-4', 'radio.preset', { value: 'preset-b', expected_version: 9 }).error.code, 'unsupported');
  assert.equal(w.provisionSecret('u-owner-a', 'device', 'dev-4', 'wifi.psk', { action: 'clear' }).error.code, 'unsupported');
  assert.equal(w.readSecretStatus('u-owner-a', 'device', 'dev-4', 'wifi.psk').error.code, 'unsupported');
  const v = w.readSettings('u-owner-a', 'device', 'dev-4').body.settings.find((s) => s.key === 'radio.preset');
  assert.deepEqual(Object.keys(v).sort(), ['availability', 'key', 'kind', 'reason', 'version']);
});

test('invitations: one pending per kind, subject and invitee; the expiry is a boundary; only the invitee accepts', () => {
  const w = world();
  const body = { kind: 'fleet_membership', subject_id: 'fl-a', invitee: 'u-outsider', role: 'device_user' };
  const inv = w.createInvitation('u-owner-a', body);
  assert.equal(inv.body.expires_at, w.now + INVITATION_TTL_S);
  assert.equal(w.createInvitation('u-owner-a', body).error.code, 'invitation_state');
  assert.equal(w.createInvitation('u-owner-a', { ...body, kind: 'co_owner', role: 'co_owner' }).error.code, 'not_enabled');
  assert.equal(w.acceptInvitation('u-user-3', inv.body.id).error.code, 'not_found');
  w.now += INVITATION_TTL_S;
  assert.equal(w.acceptInvitation('u-outsider', inv.body.id).error.code, 'invitation_state');
  assert.equal(w.invitations.get(inv.body.id).state, 'expired');
  assert.equal(w.createInvitation('u-owner-a', body).status, 201, 'an expired one no longer blocks a new one');
  assert.equal(w.listInvitations('u-owner-a', { subject_id: 'fl-a' }).body.invitations.length, 2);
  assert.equal(w.listInvitations('u-owner-a', { subject_id: 'dep-sample-1' }).error.code, 'forbidden');
  assert.equal(w.listInvitations('u-admin', { subject_id: 'dep-sample-1' }).body.invitations.length, 0);
  assert.equal(w.listInvitations('u-owner-b', { subject_id: 'fl-a' }).error.code, 'not_found');
  assert.equal(w.listInvitations('u-owner-a', { subject_id: 'fl-nobody' }).error.code, 'not_found');
  assert.equal(w.revokeInvitation('u-owner-b', 'inv-1').error.code, 'not_found');
});

test('an account the Backend does not know has no session, in any operation', () => {
  const w = world();
  for (const ghost of ['u-nobody', null, undefined, '']) {
    assert.equal(w.readSettings(ghost, 'user', 'u-user-1').status, 401);
    assert.equal(w.capabilities(ghost).status, 401);
    assert.equal(w.createInvitation(ghost, { kind: 'fleet_membership', subject_id: 'fl-a', invitee: 'u-outsider', role: 'device_user' }).status, 401);
    assert.equal(w.listInvitations(ghost, { subject_id: 'fl-a' }).status, 401);
    assert.equal(w.acceptInvitation(ghost, 'inv-1').status, 401);
    assert.equal(w.revokeInvitation(ghost, 'inv-1').status, 401);
    assert.equal(w.ownership(ghost, 'fl-a', 'transfer', { from_user_id: 'u-owner-a', to_user_id: 'u-owner-b', dry_run: true }).status, 401);
    assert.equal(w.readAudit(ghost, { scope: 'fleet', subject_id: 'fl-a' }).status, 401);
    assert.equal(w.provisionSecret(ghost, 'fleet', 'fl-a', 'defaults.wifi.psk', { action: 'clear' }).status, 401);
  }
  assert.equal(w.users['u-gone'].disabled, true);
  assert.equal(w.session('u-gone'), null);
  assert.equal(w.session('u-user-1'), 'u-user-1');
});

test('the invariant sees a secret literal in every place a case can see, and a fleet with no owner', () => {
  const literal = 'Hunter-two-synthetic-9';
  const probes = {
    audit: (w) => w.audit.push({ id: 'aud-1', action: 'setting_changed', note: literal }),
    events: (w) => w.events.push({ kind: 'setting', entity: 'x', data: { value: literal } }),
    jobs: (w) => w.jobs.push({ id: 'job-1', value: literal }),
    previews: (w) => w.previews.set('prv-1', { id: 'prv-1', note: literal }),
    invitations: (w) => w.invitations.set('inv-1', { id: 'inv-1', note: literal }),
  };
  for (const [where, put] of Object.entries(probes)) {
    const w = world();
    assert.deepEqual(w.invariants([literal]), []);
    put(w);
    assert.match(w.invariants([literal]).join(), /secret literal/, where);
  }
  const w = world();
  w.fleets['fl-a'].owners = [];
  assert.deepEqual(w.invariants([]), ['fleet fl-a has no owner']);
});

test('a writer must be able to read what they write, and a Fleet Owner reads a node only as a summary', () => {
  const edit = (scope, key, change) => CATALOGUE.map((c) => (c.scope === scope && c.key === key ? { ...c, ...change } : c));
  assert.deepEqual(catalogueProblems(edit('infrastructure', 'node.label', { read: ['fleet_owner'], write: ['instance_admin'] })).filter((m) => /may not read/.test(m)), ['infrastructure/node.label: instance_admin may write what it may not read']);
  assert.deepEqual(catalogueProblems(edit('device', 'display.brightness', { read: ['fleet_owner'] })).filter((m) => /may not read/.test(m)).length, 1, 'the connected assigned user may write only what the assigned user reads');
  assert.deepEqual(catalogueProblems(edit('device', 'display.brightness', { read: ['assigned_user', 'fleet_owner'], write: ['assigned_user_connected', 'fleet_owner'] })), []);
});

test('stamps are the federation stamps and order exactly as the federation contract orders them', () => {
  assert.deepEqual(stampOf('12@peer-a:3'), { lamport: 12, origin: 'peer-a', origin_seq: 3 });
  assert.ok(compareStamps('2@peer-a:1', '1@peer-b:1') > 0);
  assert.ok(compareStamps('10@peer-a:1', '9@peer-b:1') > 0, 'by number, not by text');
  assert.ok(compareStamps('1@peer-a:1', '1@peer-b:1') < 0);
  assert.ok(compareStamps('1@peer-b:1', '1@peer-a:1') > 0);
  assert.ok(compareStamps('1@B:1', '1@a:1') < 0, 'by code point: upper case first');
  assert.ok(compareStamps('1@peer-a:2', '1@peer-a:1') > 0, 'then by sequence');
  assert.equal(compareStamps('3@peer-a:1', '3@peer-a:1'), 0);
  for (const bad of ['3@peer-a', '3@peer-a:', 'peer-a:1', '@peer-a:1', '3@peer a:1']) assert.throws(() => stampOf(bad), bad);
  for (const [x, y] of [['2@a:1', '1@b:9'], ['1@a:1', '1@b:1'], ['1@a:2', '1@a:1'], ['5@Z:1', '5@a:1']]) assert.equal(Math.sign(compareStamps(x, y)), Math.sign(cmpStamp(stampOf(x), stampOf(y))), `${x} ${y}`);
});

test('for a concurrent pair the settings winner is the federation fold\'s winner, at both peers and in either order of arrival', () => {
  for (const order of [0, 1]) {
    const mk = (n) => new Deployment({ ...mergeWorld(WORLD, { features: { co_owners: true }, fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } }), instance: n });
    const [a, b] = [mk('peer-a'), mk('peer-b')];
    a.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'From A', expected_version: 0 });
    b.writeSetting('u-owner-a2', 'fleet', 'fl-a', 'fleet.name', { value: 'From B', expected_version: 0 });
    for (const ev of order ? [b.events[0]] : [a.events[0]]) (order ? a : b).receive(ev);
    for (const ev of order ? [a.events[0]] : [b.events[0]]) (order ? b : a).receive(ev);
    const fed = fold([toFederationEvent(a.events[0], a.id), toFederationEvent(b.events[0], a.id)], new Map(Object.entries(KINDS)));
    const winner = fed.state.get('setting/fleet/fl-a/fleet.name').event;
    for (const p of [a, b]) {
      assert.equal(p.applied.get('fleet/fl-a/fleet.name'), `${winner.lamport}@${winner.origin}:${winner.origin_seq}`);
      assert.equal(p.effective(keyOf('fleet', 'fleet.name'), 'fl-a'), winner.data.value);
    }
  }
  const a = new Deployment({ ...mergeWorld(WORLD, {}), instance: 'peer-a' });
  a.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A', expected_version: 0 });
  assert.equal(a.events[0].stamp, '1@peer-a:1');
  a.receive({ kind: 'setting', entity: 'fleet/fl-a/alerts.default_level', stamp: '7@peer-b:4', data: { scope: 'fleet', subject_id: 'fl-a', key: 'alerts.default_level', value: 'info', based_on: null } });
  a.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A2', expected_version: 1 });
  assert.equal(a.events[1].stamp, '8@peer-a:2', 'one clock: a put after a received one is stamped after it, and the sequence counts its own events');
});

test('a received put: once, from another peer only, any scope, a secret as its state; the later stamp decides; a conflict names ids and stamps, never a value', () => {
  const mk = (n) => new Deployment({ ...mergeWorld(WORLD, {}), instance: n });
  const [a, b] = [mk('peer-a'), mk('peer-b')];
  a.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A', expected_version: 0 });
  assert.deepEqual(a.receive(a.events[0]), { received: false }, 'its own put is not received');
  assert.equal(b.revOf('fleet', 'fl-a'), 0);
  assert.deepEqual(b.receive(a.events[0]), { received: true, conflict: false, applied: true });
  assert.deepEqual(b.receive(a.events[0]), { received: false });
  assert.equal(b.revOf('fleet', 'fl-a'), 1);
  assert.equal(b.stored('fleet', 'fl-a', 'fleet.name').version, 1);
  assert.equal(b.lamport, 1);
  b.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'B', expected_version: 1 });
  assert.equal(b.events[0].stamp, '2@peer-b:1', 'a receiver stamps after what it has seen');
  assert.equal(b.events[0].data.based_on, '1@peer-a:1');
  // an older put arrives late: it loses, and it is a conflict
  const old = { kind: 'setting', entity: 'fleet/fl-a/fleet.name', stamp: '1@peer-c:1', data: { scope: 'fleet', subject_id: 'fl-a', key: 'fleet.name', value: 'C', based_on: null } };
  assert.deepEqual(b.receive(old), { received: true, conflict: true, applied: false });
  assert.equal(b.effective(keyOf('fleet', 'fleet.name'), 'fl-a'), 'B');
  const entry = b.audit.at(-1);
  assert.deepEqual([entry.action, entry.actor_id, entry.stamp, entry.applied_stamp, entry.keys], ['setting_conflict', 'peer-c', '1@peer-c:1', '2@peer-b:1', ['fleet.name']]);
  assert.equal(JSON.stringify(entry).includes('"C"'), false);
  // a put based on exactly what is held is not a conflict, and wins
  const next = { ...old, stamp: '5@peer-c:2', data: { ...old.data, value: 'D', based_on: '2@peer-b:1' } };
  assert.deepEqual(b.receive(next), { received: true, conflict: false, applied: true });
  assert.equal(b.effective(keyOf('fleet', 'fleet.name'), 'fl-a'), 'D');
  // a secret arrives as its state only
  a.provisionSecret('u-owner-a', 'fleet', 'fl-a', 'defaults.wifi.psk', { action: 'set', value: 'abcdefgh' });
  b.receive(a.events.at(-1));
  assert.deepEqual(b.readSecretStatus('u-owner-a', 'fleet', 'fl-a', 'defaults.wifi.psk').body, { key: 'defaults.wifi.psk', state: 'set', set_at: 1000000 });
  assert.equal(JSON.stringify(b).includes('abcdefgh'), false);
  a.provisionSecret('u-owner-a', 'fleet', 'fl-a', 'defaults.wifi.psk', { action: 'clear' });
  b.receive(a.events.at(-1));
  assert.equal(b.readSecretStatus('u-owner-a', 'fleet', 'fl-a', 'defaults.wifi.psk').body.state, 'unset');
});

test('a job is delivered by its owner only, once, and only with the connection', () => {
  const a = new Deployment({ ...mergeWorld(WORLD, {}), instance: 'peer-a' });
  const b = new Deployment({ ...mergeWorld(WORLD, {}), instance: 'peer-b' });
  const p = a.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'sound.enabled', value: false }] });
  const r = a.applyChanges('u-owner-a', p.body.preview_id, { idempotency_key: 'k' });
  assert.equal(r.body.results[0].peer_id, 'peer-a');
  for (const e of a.events) b.receive(e);
  assert.equal(b.jobs.length, 0);
  assert.deepEqual(b.deliver('job-1'), { delivered: false, reason: 'not_owner' });
  b.jobs.push({ ...a.jobs[0] });
  b.devices['dev-1'].connection_peer = 'peer-b';
  assert.deepEqual(b.deliver('job-1'), { delivered: false, reason: 'not_owner' }, 'a copy of the job is not its owner\'s');
  assert.equal(b.jobs[0].state, 'queued');
  assert.deepEqual(a.deliver('job-9'), { delivered: false, reason: 'not_owner' });
  a.devices['dev-1'].connection_peer = 'peer-b';
  assert.deepEqual(a.deliver('job-1'), { delivered: false, reason: 'no_connection' });
  a.devices['dev-1'].connection_peer = 'peer-a';
  assert.deepEqual(a.deliver('job-1'), { delivered: true });
  assert.equal(a.jobs[0].state, 'sent');
  assert.deepEqual(a.deliver('job-1'), { delivered: false, reason: 'already_sent' });
  const s = a.provisionSecret('u-owner-a', 'device', 'dev-1', 'wifi.psk', { action: 'set', value: 'abcdefgh' });
  assert.equal(s.body.peer_id, 'peer-a');
  assert.equal(a.jobs[1].peer_id, 'peer-a');
});

test('an owned job that stayed queued for the job lifetime expires when it is swept or when delivery is asked, is audited once, and is never delivered', () => {
  const a = new Deployment({ ...mergeWorld(WORLD, {}), instance: 'peer-a' });
  const p = a.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'sound.enabled', value: false }] });
  a.applyChanges('u-owner-a', p.body.preview_id, { idempotency_key: 'k' });
  a.now += JOB_TTL_S - 1;
  assert.deepEqual(a.sweepJobs(), { expired: 0 });
  a.now += 1;
  assert.deepEqual(a.deliver('job-1'), { delivered: false, reason: 'expired' });
  assert.deepEqual(a.sweepJobs(), { expired: 0 });
  assert.equal(a.audit.filter((e) => e.action === 'job_expired').length, 1);
  const e = a.audit.at(-1);
  assert.deepEqual([e.actor_id, e.scope, e.subject_id, e.keys, e.target_id, e.fleet_id], ['peer-a', 'device', 'dev-1', ['sound.enabled'], 'job-1', 'fl-a']);
  const q = a.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'sound.enabled', value: false }] });
  assert.equal(q.body.changes[0].effect, 'set', 'the value was never delivered, so it is a change again');
  const r = a.applyChanges('u-owner-a', q.body.preview_id, { idempotency_key: 'k2' });
  assert.deepEqual(a.deliver(r.body.results[0].job_id), { delivered: true });
  const sent = a.previewChanges('u-owner-a', 'device', 'dev-1', { changes: [{ key: 'sound.enabled', value: false }] });
  assert.equal(sent.body.changes[0].effect, 'unchanged');
  a.now += 10 * JOB_TTL_S;
  assert.deepEqual(a.sweepJobs(), { expired: 0 }, 'a job that was sent does not expire');
});

test('the invitation limits are per owner, count people with no account only, and give Retry-After from the oldest invitation of the day', () => {
  assert.deepEqual([INVITE_PENDING_MAX, INVITE_DAILY_MAX, INVITE_WINDOW_S], [20, 50, 86400]);
  const w = world();
  const mk = (n, who = 'u-owner-a', fleet = 'fl-a') => w.createInvitation(who, { kind: 'fleet_membership', subject_id: fleet, invitee: `p${n}@example.org`, role: 'device_user' });
  for (let i = 0; i < 20; i++) assert.equal(mk(i).status, 201);
  assert.equal(mk(20).error.code, 'invitation_limit');
  assert.equal(mk(20).retry_after_s, undefined, 'the pending cap has no Retry-After');
  assert.equal(mk(0, 'u-owner-b', 'fl-b').status, 201);
  assert.equal(w.invitations.size, 21);
  w.now += 100;
  w.invitations.get('inv-3').state = 'revoked';
  assert.equal(mk(20).status, 201);
  // the rolling day: 30 more, each pair revoked at once, so only the day's count is full
  for (const i of w.invitations.values()) if (i.created_by === 'u-owner-a') i.state = 'revoked';
  for (let i = 100; i < 129; i++) { assert.equal(mk(i).status, 201, String(i)); w.invitations.get(`inv-${w.counters.inv}`).state = 'revoked'; }
  assert.equal(mk(130).error.code, 'invitation_limit');
  assert.equal(mk(130).retry_after_s, 86400 - 100);
  assert.equal(mk(130).error.retryable, true);
  assert.equal(w.createInvitation('u-owner-a', { kind: 'fleet_membership', subject_id: 'fl-a', invitee: 'u-outsider', role: 'device_user' }).status, 201, 'an existing account is not counted');
});

test('the codes are the statuses the document declares', () => {
  assert.deepEqual(Object.values(ERRORS).filter((s) => s < 400 || s > 599), []);
  assert.equal(Object.keys(ERRORS).length, 28);
  assert.equal(MAX_SECRET_LENGTH, 256);
  assert.equal(PREVIEW_TTL_S, 300);
  assert.equal(INVITATION_TTL_S, 604800);
  assert.equal(JOB_TTL_S, 604800);
  assert.equal(PRINCIPALS.length, 5);
  const w = world();
  assert.equal(w.fail('unavailable').error.retryable, true);
  assert.equal(w.fail('forbidden').error.retryable, false);
  assert.notEqual(w.fail('forbidden').error.request_id, w.fail('forbidden').error.request_id);
});

// ---- the validator
test('the validator refuses a case that proves nothing, a rule nobody exercises and a citation of a rule that does not exist', () => {
  refuses((r, w) => { const f = r('cases/access.json'); delete findCase(f, 'acc-01').steps[0].expect; w('cases/access.json', f); }, /no expectation/, 'a request with no expectation');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-02').steps.push({ do: 'tick', seconds: 1 }); w('cases/access.json', f); }, /does not end on an assertion/, 'a case that ends on an action');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-01').rules = ['ss-nope']; w('cases/access.json', f); }, /rule that does not exist/, 'a rule that does not exist');
  refuses((r, w) => { const f = r('cases/audit.json'); findCase(f, 'aud-04').rules = ['ss-audit-read']; w('cases/audit.json', f); }, /no case exercises the rule ss-audit-refused/, 'a rule cited by one case only');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-01').steps[0].expect.status = 200; w('cases/access.json', f); }, /status 401, expected 200/, 'a wrong status');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-01').steps[0].expect.code = 'forbidden'; w('cases/access.json', f); }, /error unauthenticated, expected forbidden/, 'a wrong code');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-02').steps[0].expect.keys.pop(); w('cases/access.json', f); }, /keys/, 'a wrong key set');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-02').steps[0].expect.views['profile.display_name'].value = 'x'; w('cases/access.json', f); }, /view of profile.display_name/, 'a wrong view');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-01').id = 'acc-02'; w('cases/access.json', f); }, /id repeats/, 'an id used twice');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-01').steps.push({ do: 'frob', expect: { status: 200 } }); w('cases/access.json', f); }, /must be equal to one of the allowed values/, 'a step the schema does not know');
  refuses((r, w) => { const f = r('cases/device.json'); findCase(f, 'dv-05').steps.find((s) => s.schema_invalid).schema_invalid = undefined; w('cases/device.json', f); }, /request body does not match PreviewRequest/, 'a request the schema refuses, not marked');
  refuses((r, w) => { const f = r('cases/device.json'); findCase(f, 'dv-01').steps[0].schema_invalid = true; w('cases/device.json', f); }, /marked schema_invalid, and the schema accepts it/, 'schema_invalid on a valid request');
  refuses((r, w) => { const f = r('cases/device.json'); findCase(f, 'dv-01').steps[0].expect.body.changes[0].after = 'preset-a'; w('cases/device.json', f); }, /expected/, 'a wrong body');
  refuses((r, w) => { const f = r('cases/device.json'); findCase(f, 'dv-01').steps.find((s) => s.do === 'peek').expect.count = 5; w('cases/device.json', f); }, /audit, expected 5|events, expected 5|jobs, expected 5/, 'a wrong peek count');
  refuses((r, w) => { const f = r('cases/device.json'); findCase(f, 'dv-01').steps.find((s) => s.do === 'peek').expect.items = [{ id: 'aud-9' }]; w('cases/device.json', f); }, /expected/, 'a wrong peek item');
});

test('the validator refuses a document, a profile or a fixture that disagrees with the reference', () => {
  refuses((r, w) => { const p = r('profile.json'); p.catalogue.pop(); w('profile.json', p); }, /another number of keys/, 'a catalogue with a key fewer');
  refuses((r, w) => { const p = r('profile.json'); p.catalogue.find((c) => c.key === 'fleet.name').write = ['instance_admin']; w('profile.json', p); }, /differs from the reference/, 'a widened permission in the profile');
  refuses((r, w) => { const p = r('profile.json'); p.errors.forbidden = 401; w('profile.json', p); }, /errors differ/, 'a changed error status');
  refuses((r, w) => { const p = r('profile.json'); p.parameters.preview_ttl_s = 600; w('profile.json', p); }, /parameters differ/, 'a changed parameter');
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].rules = ['ss-nope']; w('profile.json', p); }, /decision dc-placement cites a rule that does not exist/, 'a decision citing nothing');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push(p.rules[0]); w('profile.json', p); }, /rule id repeats/, 'a rule id twice');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ id: 'ss-extra', text: 'A rule that no case exercises.' }); w('profile.json', p); }, /no case exercises the rule ss-extra|README.md does not state the rule ss-extra/, 'a rule nobody exercises');
  refuses((r, w) => { const p = r('profile.json'); p.builds_on.x = 'nowhere/v1'; w('profile.json', p); }, /not a contract directory/, 'builds_on a directory that is not there');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.audit_with_a_value = e.audit_entry; w('fixtures/examples.json', e); }, /must refuse audit_with_a_value/, 'an invalid example the schema accepts');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.setting_secret_as_a_field = e.setting_entity; w('fixtures/examples.json', e); }, /must refuse setting_secret_as_a_field/, 'an invalid setting the schema accepts');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.setting_entity.data.psk = 'x'; w('fixtures/examples.json', e); }, /setting_entity does not match/, 'a golden setting with a secret field');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.audit_entry.value = 'x'; w('fixtures/examples.json', e); }, /golden audit entry/, 'a golden audit entry with a value');
  refuses((r, w) => { const e = r('fixtures/preview.json'); e.changes[0].after = 'preset-a'; w('fixtures/preview.json', e); }, /is not the body the case produces/, 'a fixture that is not what the case produces');
  refuses((r, w) => { const e = r('fixtures/preview.json'); delete e.expires_at; w('fixtures/preview.json', e); }, /does not match the schema of the answer/, 'a fixture the schema refuses');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'fixtures/stray.json'), '{}\n'); }, /fixture not referenced by any operation: stray.json/, 'a fixture nobody references');
  refuses((r, w, dir) => { rmSync(join(dir, 'fixtures/preview.json')); }, /fixtures\/preview.json, which does not exist|does not reference fixtures/, 'a fixture that is gone');
  refuses((r, w) => { const x = r('cases/world.json'); x.contract = 'mecon-settings-scopes/9.9.9'; w('cases/world.json', x); }, /cases\/world.json names/, 'a world of another contract');
});

test('the validator refuses a private name, an issue number, a host name and a literal token anywhere it reads', () => {
  const mark = (text) => (dir) => { const p = join(dir, 'README.md'); writeFileSync(p, `${readFileSync(p, 'utf8')}\n${text}\n`); };
  for (const [text, re] of [[['dei', 'mos'].join(''), /private name/], [['issue ', '#', '123'].join(''), /issue-style number/], ['https://' + ['mecon', 'cloud'].join('.'), /private name|host name/], ['https://api.sample.com/x', /host name that is not reserved/], ['Bearer abcdefghijklmnop', /literal token/], [['/Us', 'ers/x'].join(''), /private name/], [['v3', 'test'].join(''), /private name/], [['F', '2'].join(''), /private name/]]) {
    const r = withCopy((_r, _w, dir) => mark(text)(dir));
    assert.ok(r.failures > 0 && re.test(r.messages), `${text}: ${r.messages.slice(0, 300)}`);
  }
  const ok = withCopy((_r, _w, dir) => mark('https://api.example.org/x and version 1.0.0 and file.json')(dir));
  assert.equal(ok.failures, 0, ok.messages);
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replace('## Open choices for the owner', '## Open')); }, /no "Open choices for the owner" section/, 'a README with no open choices');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replaceAll('`ss-hide`', 'ss-hide')); }, /does not state the rule ss-hide/, 'a README that omits a rule');
  // a throwaway open choice, so that the checks on open choices stay exercised while the contract has none
  const choice = { id: 'oc-throwaway', question: 'Is this a throwaway question?', options: ['Yes', 'No'], recommendation: 'Yes' };
  refuses((r, w) => { const p = r('profile.json'); p.open_choices = [choice]; w('profile.json', p); }, /does not state the open choice oc-throwaway/, 'a README that omits an open choice');
  const stated = withCopy((r, w, dir) => { const p = r('profile.json'); p.open_choices = [choice]; w('profile.json', p); const m = join(dir, 'README.md'); writeFileSync(m, readFileSync(m, 'utf8').replace('## Open choices for the owner\n\nNone.', `## Open choices for the owner\n\nOne question.\n\n| Question | Options | Recommendation |\n| --- | --- | --- |\n| ${choice.question} | 1. Yes<br>2. No | Yes |`)); });
  assert.equal(stated.failures, 0, stated.messages);
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replaceAll('`dc-hide`', 'dc-hide')); }, /does not state the decision dc-hide/, 'a README that omits a decision');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replaceAll('`cases/people.json`', 'people')); }, /does not reference cases\/people.json/, 'a README that omits a file');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); const pr = JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8')); writeFileSync(p, readFileSync(p, 'utf8').replaceAll(pr.decided[0].question, 'omitted')); }, /does not state the decision dd-admin-fleet-oversight with its answer/, 'a README that omits a decided question');
  refuses((r, w, dir) => { const p = join(dir, 'README.md'); writeFileSync(p, readFileSync(p, 'utf8').replace('"Name, owners, sharing only"', '"Name only"')); }, /does not state the decision dd-admin-fleet-oversight with its answer/, 'a README that changes the owner\'s answer');
});

test('the validator refuses an OpenAPI document that drifts from the reference or declares what no case produces', () => {
  const edit = (from, to) => (r, w, dir) => { const p = join(dir, 'openapi.yaml'); const t = readFileSync(p, 'utf8'); assert.ok(t.includes(from), from); writeFileSync(p, t.replace(from, to)); };
  refuses(edit('enum: [user, application, device, fleet, deployment, infrastructure]\n    SubjectId', 'enum: [user, application, device, fleet, deployment]\n    SubjectId'), /Scope differs/, 'a scope fewer');
  refuses(edit('self_grant, not_found', 'not_found'), /Error codes differ/, 'an error code fewer');
  refuses(edit("        '501': { $ref: '#/components/responses/NotImplemented' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /scopes/{scope}/{subject_id}/changes", "        '501': { $ref: '#/components/responses/NotImplemented' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n        '418': { $ref: '#/components/responses/Unavailable' }\n\n  /scopes/{scope}/{subject_id}/changes"), /declares 418 and no case produces it/, 'a status nobody produces');
  refuses(edit("version: 1.0.0-draft.1\n  summary", "version: 1.0.1\n  summary"), /openapi.yaml version/, 'a version that is not the reference\'s');
  refuses(edit('invitation_revoked, owner_removed', 'owner_removed'), /audit actions differ/, 'an audit action fewer');
  refuses(edit('[deployment_account, fleet_membership, co_owner] }\n        subject_id', '[fleet_membership, co_owner] }\n        subject_id'), /invitation kinds differ/, 'an invitation kind fewer');
  refuses(edit('name: { type: string, enum: [co_owners,', 'name: { type: string, enum: [co_owner,'), /features differ/, 'a feature renamed');
});

test('the validator refuses an answer, an event or an audit entry that does not match the schema the document or the standalone file gives it', () => {
  const text = (file, from, to) => (r, w, dir) => { const p = join(dir, file); const t = readFileSync(p, 'utf8'); assert.ok(t.includes(from), from); writeFileSync(p, t.replace(from, to)); };
  const each = (fn) => (r, w) => { for (const f of ['access', 'write', 'device', 'confirm', 'secrets', 'people', 'audit', 'discovery', 'peers']) { const d = r(`cases/${f}.json`); fn(d); w(`cases/${f}.json`, d); } };
  refuses(text('openapi.yaml', "        '403': { $ref: '#/components/responses/Forbidden' }\n        '404': { $ref: '#/components/responses/NotFound' }\n\n  /scopes/{scope}/{subject_id}/settings/{key}:", "        '404': { $ref: '#/components/responses/NotFound' }\n\n  /scopes/{scope}/{subject_id}/settings/{key}:"), /status 403 is not declared for readSettings/, 'a status the document does not declare');
  refuses(text('openapi.yaml', 'required: [key, scope, subject_id, version, value, source, audit_id, subject_rev]', 'required: [key, scope, subject_id, version, value, source, audit_id, subject_rev, zzz]'), /answer does not match WriteResult/, 'a schema the answer does not match');
  refuses(text('openapi.yaml', 'required: [code, message, request_id, retryable]', 'required: [code, message, request_id, retryable, zzz]'), /error body/, 'an error body that does not match');
  refuses(text('openapi.yaml', 'required: [id, at, actor_id, action, scope, subject_id, keys, request_id]', 'required: [id, at, actor_id, action, scope, subject_id, keys, request_id, zzz]'), /audit entry does not match AuditEntry/, 'an audit entry the document refuses');
  refuses(text('schemas/audit-entry.schema.json', '"required": ["id", "at",', '"required": ["zzz", "id", "at",'), /audit entry does not match schemas\/audit-entry.schema.json/, 'an audit entry the standalone schema refuses');
  refuses(text('schemas/setting-entity.schema.json', '"entity": {"type": "string", "pattern": "^(user|', '"entity": {"type": "string", "pattern": "^zzz(user|'), /a federated event does not match schemas\/setting-entity.schema.json/, 'an event the schema refuses');
  refuses(text('openapi.yaml', "type: object\n      required: [id, at, actor_id, action, scope, subject_id, keys, request_id]\n      additionalProperties: false", "type: object\n      required: [id, at, actor_id, action, scope, subject_id, keys, request_id]\n      additionalProperties: true"), /document's AuditEntry must refuse/, 'an invalid audit entry the document accepts');
  refuses(text('openapi.yaml', '\ncomponents:\n  securitySchemes:', "  /zzz:\n    get:\n      operationId: frob\n      responses:\n        '401': { $ref: '#/components/responses/Unauthenticated' }\n\ncomponents:\n  securitySchemes:"), /no case calls frob/, 'an operation nobody calls');
  refuses((r, w, dir) => { text('openapi.yaml', 'deviceUser: { externalValue: fixtures/capabilities.json }', 'deviceUser: { externalValue: fixtures/capabilities.json }\n                other: { externalValue: fixtures/zzz.json }')(r, w, dir); writeFileSync(join(dir, 'fixtures/zzz.json'), '{}\n'); }, /no case produces the fixture zzz/, 'a fixture no case produces');
  refuses(text('openapi.yaml', '              examples:\n                deviceUser: { externalValue: fixtures/capabilities.json }\n', ''), /a case produces the fixture capabilities, which the document does not reference/, 'a fixture the document does not reference');
  refuses((r, w) => { const p = r('profile.json'); p.version = '9.9.9'; w('profile.json', p); }, /profile.json version 9.9.9/, 'a profile of another version');
  refuses((r, w) => { const p = r('profile.json'); p.catalogue.find((c) => c.key === 'alerts.default_level').read = ['fleet_owner', 'instance_admin']; w('profile.json', p); }, /catalogue: profile.json: .*reads exactly the name, the owners and the sharing state/, 'a profile that widens a permission');
  refuses((r, w) => { const f = r('cases/access.json'); f.contract = 'mecon-settings-scopes/9.9.9'; w('cases/access.json', f); }, /cases\/access.json names mecon-settings-scopes\/9.9.9/, 'a case file of another contract');
  refuses((r, w) => { const f = r('cases/people.json'); findCase(f, 'ppl-10').steps.shift(); w('cases/people.json', f); }, /no case asserts the error code self_grant/, 'an error code nobody asserts');
  refuses(each((d) => { for (const c of d.cases) c.steps = c.steps.map((s) => JSON.parse(JSON.stringify(s).replaceAll('ota.night_window_tz', 'ota.night_window_tzz'))); }), /no case names the key ota.night_window_tz/, 'a key nobody names');
  refuses(each((d) => { for (const c of d.cases) c.steps = c.steps.filter((s) => s.do !== 'capabilities'); d.cases = d.cases.filter((c) => c.steps.length); }), /no case shows a feature as/, 'a feature state nobody shows');
  refuses(each((d) => { for (const c of d.cases) c.steps = c.steps.filter((s) => !(s.do === 'peek' && s.what === 'jobs')); }), /no case reads the jobs/, 'a peek nobody makes');
  refuses((r, w) => { const f = r('cases/access.json'); f.cases = f.cases.filter((c) => c.id !== 'acc-10'); w('cases/access.json', f); }, /no case shows an unsupported key in a read/, 'an unsupported read nobody shows');
  refuses(each((d) => { for (const c of d.cases) for (const s of c.steps) if (s.body?.value === 'Hunter-two-synthetic-2') s.body.value = 'Hunter-two-synthetic-1'; }), /fewer than three different secret literals/, 'one secret literal only');
  refuses(each((d) => { for (const c of d.cases) c.steps = c.steps.filter((s) => !(s.do === 'deliver' && s.expect.reason === 'not_owner')); }), /no case asserts the delivery refusal not_owner/, 'a refusal nobody asserts');
  refuses(each((d) => { for (const c of d.cases) c.steps = JSON.parse(JSON.stringify(c.steps).replaceAll('setting_conflict', 'setting_changed')); }), /no case asserts a setting_conflict/, 'a conflict nobody asserts');
  refuses((r, w) => { const f = r('cases/peers.json'); findCase(f, 'peer-05').steps.find((s) => s.do === 'deliver').expect = { delivered: true }; w('cases/peers.json', f); }, /expected \{"delivered":true\}/, 'a wrong delivery');
  refuses((r, w) => { const f = r('cases/peers.json'); findCase(f, 'peer-01').steps.find((s) => s.do === 'sync').expect = { delivered: 5 }; w('cases/peers.json', f); }, /expected \{"delivered":5\}/, 'a wrong sync');
  refuses((r, w) => { const f = r('cases/device.json'); findCase(f, 'dv-20').steps.find((s) => s.do === 'sweep' && s.expect.expired === 1).expect = { expired: 3 }; w('cases/device.json', f); }, /expected \{"expired":3\}/, 'a wrong sweep');
  refuses((r, w) => { const f = r('cases/people.json'); findCase(f, 'ppl-17').steps.find((s) => s.expect?.retry_after_s === 79200).expect.retry_after_s = 5; w('cases/people.json', f); }, /retry_after_s 79200, expected 5/, 'a wrong Retry-After');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-02').steps[0].schema_invalid = true; w('cases/access.json', f); }, /schema_invalid on a step with no request body/, 'schema_invalid on a read');
  refuses((r, w) => { const f = r('cases/discovery.json'); findCase(f, 'cap-04').steps[1].expect.subject_keys['device.name'].write = true; w('cases/discovery.json', f); }, /subject key device.name/, 'a wrong subject key');
  refuses((r, w) => { const f = r('cases/audit.json'); findCase(f, 'aud-03').steps.find((x) => x.expect?.retryable === true).expect.retryable = false; w('cases/audit.json', f); }, /retryable true/, 'a wrong retryable');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-02').steps[0].expect.code = 'forbidden'; w('cases/access.json', f); }, /expected error forbidden, got 200/, 'an error expected and not made');
  refuses((r, w) => { const f = r('cases/write.json'); findCase(f, 'wr-01').steps[0].body.value = 'Hunter-two-synthetic-1'; w('cases/write.json', f); }, /secret literal is in the answer/, 'a secret literal in an answer');
  refuses((r, w) => { const f = r('cases/access.json'); findCase(f, 'acc-01').setup = { fleets: { 'fl-x': { owners: [], members: [] } } }; w('cases/access.json', f); }, /fleet fl-x has no owner/, 'a world whose invariant is broken');
});

test('the generator writes the same files twice and refuses nothing when nothing changed', () => {
  const a = spawnSync('node', ['archive/scripts/gen-settings-scopes.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(a.status, 0);
  assert.match(a.stdout, /what the generators produce/);
});

test('every event the reference makes fits the federation contract\'s own schema of a setting, which refuses a scope it does not know', () => {
  const ctx = buildContext();
  assert.ok(ctx.check.FederationSetting, 'the federation contract is beside this one');
  assert.equal(ctx.check.FederationSetting({ scope: 'fleet', subject_id: 'fl-a', key: 'fleet.name', value: 'Home' }), true);
  assert.equal(ctx.check.FederationSetting({ scope: 'fleet', subject_id: 'fl-a', key: 'fleet.name', value: 'x', removed: true }), true);
  assert.equal(ctx.check.FederationSetting({ scope: 'planet', key: 'k', value: 1 }), false);
  assert.equal(ctx.check.FederationSetting({ scope: 'fleet', key: '', value: 1 }), false);
  const w = world();
  w.writeSetting('u-owner-a', 'fleet', 'fl-a', 'fleet.name', { value: 'A', expected_version: 0 });
  w.provisionSecret('u-owner-a', 'fleet', 'fl-a', 'defaults.wifi.psk', { action: 'set', value: 'abcdefgh' });
  assert.equal(w.events.length, 2);
  for (const ev of w.events) assert.equal(ctx.check.FederationSetting(ev.data), true, JSON.stringify(ev));
});

test('every case file replays on a fresh context, and the shared context compiles every schema of the document', () => {
  const ctx = buildContext();
  assert.ok(Object.keys(ctx.check).length >= 30);
  let n = 0;
  for (const f of Object.values(ctx.files)) for (const c of f.cases) { assert.deepEqual(replayCase(c, buildContext()), [], c.id); n++; }
  assert.equal(n, 88);
  const c = clone(ctx.files['access.json'].cases[0]);
  c.steps[0].expect.status = 200;
  assert.ok(replayCase(c, buildContext()).length > 0);
  const odd = { id: 'x-01', title: 't', rules: ['ss-hide'], steps: [{ do: 'frob', expect: { status: 200 } }] };
  assert.match(replayCase(odd, buildContext()).join(), /unknown step/);
  assert.match(replayCase({ ...odd, steps: [{ do: 'world', op: 'frob' }, { do: 'peek', what: 'frob', expect: { count: 0 } }, { do: 'peek', what: 'audit' }, { do: 'read', actor: 'u-user-1', scope: 'user', subject: 'u-user-1', expect: { status: 200 } }] }, buildContext()).join(), /unknown world action[^]*unknown peek[^]*asserts nothing/);
});
