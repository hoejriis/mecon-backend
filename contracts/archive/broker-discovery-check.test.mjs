// Tests of the broker discovery and failover contract checks: that the shipped contract passes, that the helpers
// behave, and that the validator refuses what it must (vacuous cases, an unexercised rule or reason, a refusal with
// no control, a leaked credential left unasserted). The mutation script (scripts/mutation-broker-discovery.mjs)
// breaks the fake selector and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateBrokerDiscovery, replayCase } from './validate-broker-discovery.mjs';
import { isLocalAddress, verifyCert, evaluateAdvert, FakeSelector, PARAMS, SERVICE } from './broker-discovery-reference.mjs';
import { FakeBroker } from '../broker-reference.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'bd-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('archive/broker-discovery/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateBrokerDiscovery(dir, 'broker/v1'); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
const findCase = (f, id) => f.cases.find((c) => c.id === id);

test('the discovery contract validates, with 43 cases', () => {
  const r = quiet(() => validateBrokerDiscovery());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 43);
});

test('only link-local and private addresses are local', () => {
  for (const a of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', 'fe80::1', 'febf::1', 'fd00::1', 'fc00::2']) assert.equal(isLocalAddress(a), true, a);
  for (const a of ['172.15.0.1', '172.32.0.1', '11.0.0.1', '8.8.8.8', '203.0.113.9', '127.0.0.1', '192.169.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '256.1.1.1', '::1', '::', 'ff02::1', '2001:db8::1', 'fec0::1', 'abc', '']) assert.equal(isLocalAddress(a), false, a);
});

test('the certificate check refuses each failure with its own reason and accepts a right certificate', () => {
  const ok = { issuer: 'ca-a', names: ['b.example'], not_before: 10, not_after: 20 };
  assert.deepEqual(verifyCert(ok, 'b.example', ['ca-a'], 15), { ok: true });
  assert.deepEqual(verifyCert(ok, 'b.example', ['ca-b', 'ca-a'], 15), { ok: true });
  assert.equal(verifyCert(null, 'b.example', ['ca-a'], 15).reason, 'no_certificate');
  assert.equal(verifyCert({ ...ok, issuer: 'self' }, 'b.example', ['ca-a'], 15).reason, 'untrusted_issuer');
  assert.equal(verifyCert(ok, 'b.example', ['ca-b'], 15).reason, 'untrusted_issuer');
  assert.equal(verifyCert(ok, 'c.example', ['ca-a'], 15).reason, 'name_mismatch');
  assert.equal(verifyCert({ ...ok, names: ['c.example', 'b.example'] }, 'b.example', ['ca-a'], 15).ok, true);
  assert.equal(verifyCert(ok, 'b.example', ['ca-a'], 9).reason, 'expired');
  assert.equal(verifyCert(ok, 'b.example', ['ca-a'], 21).reason, 'expired');
  assert.equal(verifyCert(ok, 'b.example', ['ca-a'], 10).ok, true);
  assert.equal(verifyCert(ok, 'b.example', ['ca-a'], 20).ok, true);
  assert.equal(verifyCert(ok, 'b.example', ['ca-a'], 99, false).ok, true, 'validity is checked only with trusted time');
});

test('the advertisement filter names each reason', () => {
  const lan = { name: 'b.example', site: 'd', anchors: ['a'] };
  const good = { service: SERVICE, v: '1', site: 'd', port: 8883, addr: '10.0.0.5', ttl: 60 };
  assert.deepEqual(evaluateAdvert(good, lan), { accepted: true });
  assert.equal(SERVICE, '_secure-mqtt._tcp');
  assert.equal(evaluateAdvert({ ...good, v: undefined }, lan).accepted, true, 'v is optional');
  assert.equal(evaluateAdvert({ ...good, service: '_mqtt._tcp' }, lan).reason, 'wrong_service');
  assert.equal(evaluateAdvert(good, null).reason, 'no_lan_profile');
  assert.equal(evaluateAdvert({ ...good, service: '_x._tcp' }, lan).reason, 'wrong_service');
  assert.equal(evaluateAdvert({ ...good, v: '2' }, lan).reason, 'unsupported_version');
  assert.equal(evaluateAdvert({ ...good, site: 'e' }, lan).reason, 'deployment_mismatch');
  assert.equal(evaluateAdvert({ ...good, port: 0 }, lan).reason, 'bad_port');
  assert.equal(evaluateAdvert({ ...good, port: 65536 }, lan).reason, 'bad_port');
  assert.equal(evaluateAdvert({ ...good, port: 65535 }, lan).accepted, true);
  assert.equal(evaluateAdvert({ ...good, addr: '1.1.1.1' }, lan).reason, 'address_not_local');
  assert.equal(evaluateAdvert({ ...good, ttl: 0 }, lan).goodbye, true);
});

test('delays double to their caps and the failback hold-down doubles per unstable connection to its cap', () => {
  const world = JSON.parse(readFileSync('archive/broker-discovery/v1/fixtures/world.json', 'utf8'));
  const config = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles.private;
  const brokers = Object.fromEntries(world.brokers.map((n) => [n, new FakeBroker(n, world, config)]));
  const sel = new FakeSelector({ device: 'dev1', lan: null, brokers: ['cloud', 'proxy'] }, world, brokers);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => sel.delay('network', n)), [1, 2, 4, 8, 16, 32, 60, 60]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => sel.delay('tls', n)), [60, 120, 240, 480, 960, 1920, 3600, 3600]);
  assert.equal(sel.delay('tls', 0), 60);
  const t = { key: 'cloud' };
  assert.deepEqual([0, 1, 2, 3].map((n) => { sel.unstable.cloud = n; return sel.holdFor(t); }), [60, 120, 240, 480]);
  sel.unstable.cloud = 10;
  assert.equal(sel.holdFor(t), PARAMS.failback_max_s);
});

test('an anchor change follows the management rules', () => {
  const world = JSON.parse(readFileSync('archive/broker-discovery/v1/fixtures/world.json', 'utf8'));
  const config = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles.private;
  const brokers = Object.fromEntries(world.brokers.map((n) => [n, new FakeBroker(n, world, config)]));
  const lan = { name: world.lan_name, site: world.site, anchors: ['ca-home'] };
  const sel = new FakeSelector({ device: 'dev1', lan, brokers: ['cloud', 'proxy'] }, world, brokers);
  assert.equal(sel.provisionTrust({ add: ['ca-home-2'] }).reason, 'no_management_path');
  sel.tick();
  assert.equal(sel.active?.key, 'cloud');
  assert.equal(sel.provisionTrust({ add: ['ca-home-2'], signature: 'invalid' }).reason, 'bad_signature');
  assert.deepEqual(sel.provisionTrust({ add: ['ca-home-2'], counter: 5 }), { accepted: true });
  assert.equal(sel.provisionTrust({ add: ['ca-spare'], counter: 5 }).reason, 'replayed_update');
  assert.equal(sel.provisionTrust({ add: ['ca-spare'], counter: 4 }).reason, 'replayed_update');
  assert.deepEqual(sel.provisionTrust({ add: ['ca-home-2'] }), { accepted: true }, 'adding a held anchor again changes nothing');
  assert.deepEqual(sel.lan.anchors, ['ca-home', 'ca-home-2']);
  assert.equal(sel.provisionTrust({ remove: ['ca-home', 'ca-home-2'] }).reason, 'last_anchor');
  assert.equal(sel.provisionTrust({ replace: { old: 'ca-rogue', new: 'ca-spare' } }).reason, 'unknown_anchor');
  assert.deepEqual(sel.provisionTrust({ replace: { old: 'ca-home', new: 'ca-spare' } }), { accepted: true });
  assert.deepEqual(sel.lan.anchors, ['ca-spare', 'ca-home-2']);
  sel.lan.anchors = ['ca-home', 'ca-home-2', 'ca-old-1', 'ca-old-2', 'ca-old-3', 'ca-old-4'];
  assert.equal(sel.provisionTrust({ add: ['ca-spare'] }).reason, 'trust_set_full');
  assert.deepEqual(sel.provisionTrust({ replace: { old: 'ca-old-1', new: 'ca-spare' } }), { accepted: true });
  assert.equal(sel.lan.anchors.length, 6);
  assert.deepEqual(sel.provisionTrust({ remove: ['ca-old-2'] }), { accepted: true });
  assert.equal(sel.lan.anchors.length, 5);
});

test('delays never shrink while failures continue, stay between their base and cap, and the hold-down is bounded', () => {
  const world = JSON.parse(readFileSync('archive/broker-discovery/v1/fixtures/world.json', 'utf8'));
  const config = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles.private;
  const brokers = Object.fromEntries(world.brokers.map((n) => [n, new FakeBroker(n, world, config)]));
  const sel = new FakeSelector({ device: 'dev1', lan: null, brokers: ['cloud', 'proxy'] }, world, brokers);
  for (const [kind, lo, hi] of [['network', PARAMS.backoff_base_s, PARAMS.backoff_max_s], ['tls', PARAMS.cooldown_base_s, PARAMS.cooldown_max_s]]) {
    let prev = 0;
    for (let n = 1; n <= 20; n++) { const d = sel.delay(kind, n); assert.ok(d >= prev && d >= lo && d <= hi, `${kind} ${n}`); prev = d; }
  }
  let prev = 0;
  for (let n = 0; n < 20; n++) { sel.unstable.cloud = n; const h = sel.holdFor({ key: 'cloud' }); assert.ok(h >= prev && h >= PARAMS.hold_down_s && h <= PARAMS.failback_max_s); prev = h; }
});

test('a case that expects the wrong thing, or asserts nothing, fails the replay', () => {
  const world = JSON.parse(readFileSync('archive/broker-discovery/v1/fixtures/world.json', 'utf8'));
  const config = JSON.parse(readFileSync('broker/v1/profile.json', 'utf8')).profiles.private;
  const base = { id: 'x-01', title: 't', rules: ['choice-order'], setup: { device: 'dev1', lan: null, brokers: ['cloud', 'proxy'] } };
  assert.deepEqual(replayCase({ ...base, steps: [{ do: 'advance', s: 1, expect: { active: 'cloud' } }, { do: 'check', expect: { active: 'cloud' } }] }, world, config), []);
  assert.ok(replayCase({ ...base, steps: [{ do: 'advance', s: 1, expect: { active: 'proxy' } }, { do: 'check', expect: { active: 'cloud' } }] }, world, config).some((e) => /expected/.test(e)));
  assert.ok(replayCase({ ...base, steps: [{ do: 'advance', s: 1, expect: { active: 'cloud' } }, { do: 'check' }] }, world, config).some((e) => /asserts nothing/.test(e)));
  assert.ok(replayCase({ ...base, steps: [{ do: 'advance', s: 1, expect: { active: 'cloud' } }, { do: 'withdraw', key: 'x' }] }, world, config).some((e) => /last step asserts nothing/.test(e)));
  assert.ok(replayCase({ ...base, steps: [{ do: 'advance', s: 1, expect: { active: 'cloud' } }, { do: 'nonsense' }] }, world, config).some((e) => /unknown step/.test(e)));
});

test('the discovery check refuses what could pass without proving anything', () => {
  assert.equal(withCopy(() => {}).failures, 0, 'an untouched copy passes');
  refuses((rd, wr) => { const f = rd('cases/discovery.json'); f.cases[0].steps[1] = { do: 'check' }; wr('cases/discovery.json', f); }, /a step that asserts nothing/, 'a step with no expectation');
  refuses((rd, wr) => { const f = rd('cases/selection.json'); const c = findCase(f, 'sel-01'); delete c.steps[c.steps.length - 1].expect; wr('cases/selection.json', f); }, /the last step asserts nothing/, 'a case that ends on no assertion');
  refuses((rd, wr) => { const p = rd('profile.json'); p.rules.push({ id: 'extra-rule', text: 'x' }); wr('profile.json', p); }, /no case exercises the rule extra-rule/, 'a rule no case cites');
  refuses((rd, wr) => { const f = rd('cases/discovery.json'); f.cases[0].rules.push('no-such-rule'); wr('cases/discovery.json', f); }, /cites a rule that does not exist/, 'a rule that does not exist');
  refuses((rd, wr) => { const f = rd('cases/discovery.json'); f.cases[0].rules.push('switch-jitter'); wr('cases/discovery.json', f); }, /marked to verify and must have no case/, 'a case citing a rule marked to verify');
  refuses((rd, wr) => { const p = rd('profile.json'); p.discovery.ignore_reasons.push('made_up'); wr('profile.json', p); }, /no case asserts the ignore reason made_up/, 'an ignore reason no case asserts');
  refuses((rd, wr) => { const p = rd('profile.json'); p.trust.tls_reasons.push('made_up'); wr('profile.json', p); }, /no case asserts the certificate refusal made_up/, 'a certificate refusal no case asserts');
  refuses((rd, wr) => { const p = rd('profile.json'); p.trust.management_refusals.push('made_up'); wr('profile.json', p); }, /no case asserts the management refusal made_up/, 'a management refusal no case asserts');
  refuses((rd, wr) => { const f = rd('cases/switching.json'); f.cases = f.cases.filter((c) => !['sw-08', 'sw-09', 'sw-10'].includes(c.id)); wr('cases/switching.json', f); }, /no case asserts a switch of kind reconnect/, 'a switch kind no case asserts');
  refuses((rd, wr) => { const f = rd('cases/trust.json'); const c = findCase(f, 'trust-01'); c.steps = c.steps.slice(0, 3); wr('cases/trust.json', f); }, /refused with no later step that shows it active/, 'a refusal with no control');
  refuses((rd, wr) => { const f = rd('cases/trust.json'); const c = findCase(f, 'trust-10'); c.steps = c.steps.slice(0, 2); wr('cases/trust.json', f); }, /refused with no later step that shows it active/, 'a refusal of an Internet broker with no control');
  refuses((rd, wr) => { const f = rd('cases/trust.json'); const c = findCase(f, 'trust-01'); delete c.steps[2].expect.credentials_leaked; wr('cases/trust.json', f); }, /must also assert credentials_leaked/, 'a refusal that does not assert no credential was sent');
  refuses((rd, wr) => { const p = rd('profile.json'); p.switching.parameters.hold_down_s = 59; wr('profile.json', p); }, /differ from the reference parameters/, 'parameters that differ from the reference');
  refuses((rd, wr) => { const f = rd('cases/discovery.json'); f.cases[0].steps[0].advert.addr = '192.168.1.99'; wr('cases/discovery.json', f); }, /has no endpoint in the world/, 'an accepted candidate with no endpoint');
  refuses((rd, wr) => { const w = rd('fixtures/world.json'); w.note += ' see example.com'; wr('fixtures/world.json', w); }, /contains a host name/, 'a host name');
  refuses((rd, wr) => { const w = rd('fixtures/world.json'); w.note += ` see ${'#'}12`; wr('fixtures/world.json', w); }, /issue-style number/, 'an issue number');
  refuses((rd, wr) => { const w = rd('fixtures/world.json'); w.certs['cert-home'].issuer = 'ca-unknown'; wr('fixtures/world.json', w); }, /unknown issuer/, 'a certificate with an unknown issuer');
  refuses((rd, wr, dir) => { const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replaceAll('fw-probe', 'fw-pr0be')); }, /does not list the firmware dependency fw-probe/, 'a firmware dependency the README does not list');
  refuses((rd, wr) => { const p = rd('profile.json'); p.builds_on.broker = 'mecon-broker/0.0.0'; wr('profile.json', p); }, /does not name broker\/v1 version/, 'a broker version the contract does not build on');
});
