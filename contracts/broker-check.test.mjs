// Tests of the broker contract checks: that the shipped contract passes, that the helpers behave, and that the checks
// refuse what they must (vacuous cases, an unexercised rule, an unshown ACL entry). The mutation script
// (scripts/mutation-broker.mjs) breaks the fakes and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateBroker, subset, replayCase as replayBrokerCase } from './validate-broker.mjs';
import { aclCovers, topicMatches, expandAcl } from './broker-reference.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs a validator on an edited copy of a contract directory; returns its failure count and its messages. */
const withCopy = (src, edit, run) => {
  const dir = mkdtempSync(join(tmpdir(), 'bp-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync(src, dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`));
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = run(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};

test('the broker contract validates, with 38 cases', () => {
  const r = quiet(() => validateBroker());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 38);
});

test('topic matching and ACL coverage follow MQTT', () => {
  assert.equal(topicMatches('a/+/c', 'a/b/c'), true);
  assert.equal(topicMatches('a/+/c', 'a/b/d'), false);
  assert.equal(topicMatches('a/#', 'a/b/c'), true);
  assert.equal(topicMatches('#', '$SYS/x'), false);
  assert.equal(aclCovers('a/b/ev/+', 'a/b/ev/health'), true);
  assert.equal(aclCovers('a/b/ev/+', 'a/b/ev/+'), true);
  assert.equal(aclCovers('a/b/ev/+', 'a/b/ev/#'), false);
  assert.equal(aclCovers('a/b/req', 'a/+/req'), false);
  assert.equal(aclCovers('a/b/req', 'a/#'), false);
  assert.equal(aclCovers('a/b/req', 'a/b/req/x'), false);
  assert.deepEqual(expandAcl('device', { device_id: 'x' }).subscribe, ['mecon/x/req', 'mecon/x/probe']);
  assert.equal(expandAcl('backend', { device_ids: [] }).publish.length, 0);
});

test('an expectation is a subset, arrays and scalars exact, an empty object means empty', () => {
  assert.equal(subset({ a: 1 }, { a: 1, b: 2 }), true);
  assert.equal(subset({ a: 2 }, { a: 1 }), false);
  assert.equal(subset({ a: [1] }, { a: [1, 2] }), false);
  assert.equal(subset({}, { a: 1 }), false);
  assert.equal(subset({}, {}), true);
  assert.equal(subset({ a: { b: 1 } }, { a: { b: 1, c: 2 } }), true);
  assert.equal(subset({ a: 1 }, { b: 1 }), false);
});

test('a broker case that asserts nothing, or denies with no witness, is refused', () => {
  const world = JSON.parse(readFileSync('broker/v1/fixtures/world.json', 'utf8'));
  const profiles = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles;
  const D1 = '00112233445566778899aabbccddeeff';
  const conn = (u, cr) => ({ do: 'connect', client: u, username: u, credential: cr, transport: 'tls', tls_version: '1.3', expect: { accepted: true } });
  const noExpect = { id: 'x-01', title: 't', rules: ['acl-device-publish'], profile: 'private', steps: [conn('dev-gwa-g1', 'handle-dev1'), { do: 'subscribe', client: 'dev-gwa-g1', filter: `mecon/${D1}/req` }] };
  assert.ok(replayBrokerCase(noExpect, world, profiles).some((e) => /asserts nothing/.test(e)));
  const emptyExpect = { ...noExpect, steps: [conn('dev-gwa-g1', 'handle-dev1'), { do: 'subscribe', client: 'dev-gwa-g1', filter: `mecon/${D1}/req`, expect: {} }] };
  assert.ok(replayBrokerCase(emptyExpect, world, profiles).some((e) => /empty expectation/.test(e)));
  const deny = (steps) => ({ id: 'x-02', title: 't', rules: ['acl-device-publish'], profile: 'private', steps });
  const denied = { do: 'publish', client: 'dev-gwa-g1', topic: `mecon/${D1}/req`, payload: '{}', expect: { acknowledged: true, delivered_to: [], reason: 'not_authorized', inbox: { tap: [] } } };
  assert.ok(replayBrokerCase(deny([conn('dev-gwa-g1', 'handle-dev1'), denied]), world, profiles).some((e) => /witness|needs a connected client/.test(e)), 'no tap at all');
  const tap = [conn('tap', 'handle-tap'), { do: 'subscribe', client: 'tap', filter: 'mecon/#', expect: { granted: true } }];
  assert.deepEqual(replayBrokerCase(deny([...tap, conn('dev-gwa-g1', 'handle-dev1'), denied]), world, profiles), []);
  const elsewhere = { ...denied, topic: `mecon/${D1}/other` };
  assert.deepEqual(replayBrokerCase(deny([...tap, conn('dev-gwa-g1', 'handle-dev1'), elsewhere]), world, profiles), []);
  assert.ok(replayBrokerCase(deny([conn('tap', 'handle-tap'), conn('dev-gwa-g1', 'handle-dev1'), denied]), world, profiles).length > 0, 'tap connected but not subscribed');
});

test('a broker case that expects the wrong thing fails the replay', () => {
  const world = JSON.parse(readFileSync('broker/v1/fixtures/world.json', 'utf8'));
  const profiles = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles;
  const c = { id: 'x-03', title: 't', rules: ['tls-minimum'], profile: 'private', steps: [{ do: 'connect', client: 'dev-gwa-g1', username: 'dev-gwa-g1', credential: 'handle-dev1', transport: 'tls', tls_version: '1.1', expect: { accepted: true } }] };
  assert.ok(replayBrokerCase(c, world, profiles).length > 0);
});

test('the broker check refuses an unexercised rule, an unshown ACL entry, and a case with no rule', () => {
  const cut = (edit) => withCopy('broker/v1', edit, validateBroker);
  const refuses = (edit, re, why) => { const r = cut(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
  assert.equal(cut(() => {}).failures, 0, 'an untouched copy passes');
  refuses((rd, wr) => { const f = rd('cases/connection.json'); f.cases = f.cases.filter((c) => c.id !== 'conn-10'); wr('cases/connection.json', f); }, /no case exercises the rule will-own-status/, 'a rule no case cites');
  refuses((rd, wr) => { const p = rd('profile.json'); p.roles.device.publish.push('mecon/<device_id>/extra'); wr('profile.json', p); }, /no case shows the device publish entry/, 'an ACL entry no case shows allowed');
  refuses((rd, wr) => { const f = rd('cases/acl.json'); f.cases[0].rules = ['no-such-rule']; wr('cases/acl.json', f); }, /cites a rule that does not exist/, 'a rule that does not exist');
  refuses((rd, wr) => { const f = rd('cases/acl.json'); f.cases[1].steps = f.cases[1].steps.map(({ expect, ...st }) => st); wr('cases/acl.json', f); }, /asserts nothing/, 'steps with no expectation');
  refuses((rd, wr) => { const f = rd('cases/acl.json'); f.cases[0].rules.push('will-acl'); wr('cases/acl.json', f); }, /marked to verify against a running broker and must have no case/, 'a case citing a rule marked to verify')
  refuses((rd, wr) => { const p = rd('profile.json'); p.rules.find((r) => r.id === 'acl-device-publish').unverified = true; wr('profile.json', p); }, /must have no case/, 'a verified rule marked to verify while cases cite it')
  refuses((rd, wr) => { const f = rd('cases/acl.json'); f.cases[0].steps[10].expect.inbox['backend-a'] = []; wr('cases/acl.json', f); }, /inbox of backend-a expected/, 'a wrong inbox');
});

test('an inbox that does not match is a mismatch', () => {
  const world = JSON.parse(readFileSync('broker/v1/fixtures/world.json', 'utf8'));
  const profiles = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles;
  const c = { id: 'x-04', title: 't', rules: ['acl-device-publish'], profile: 'private', steps: [
    { do: 'connect', client: 'dev-gwa-g1', username: 'dev-gwa-g1', credential: 'handle-dev1', transport: 'tls', tls_version: '1.3', expect: { accepted: true, inbox: { 'dev-gwa-g1': ['mecon/none/req'] } } },
  ] };
  assert.ok(replayBrokerCase(c, world, profiles).some((e) => /inbox of dev-gwa-g1 expected/.test(e)));
});
