// Tests of the broker and Proxy contract checks: that the shipped contracts pass, that the helpers behave, and
// that the checks refuse what they must (vacuous cases, an allowlist that differs from its OpenAPI documents, an
// unexercised rule or refusal). The mutation script (scripts/mutation-broker-proxy.mjs) breaks the fakes and the
// checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateBroker, subset, replayCase as replayBrokerCase } from './validate-broker.mjs';
import { validateProxy, replayCase as replayProxyCase } from './validate-proxy.mjs';
import { aclCovers, topicMatches, expandAcl } from './broker-reference.mjs';
import { FakeProxy, targetProblem, matchTemplate, reconnectDelay, jittered } from './proxy-reference.mjs';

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

test('the Proxy contract validates, with 41 cases', () => {
  const r = quiet(() => validateProxy());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 41);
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

test('the request target rules refuse what could be read two ways', () => {
  for (const t of ['/a/../b', '/a/./b', '/a//b', '/a%2fb', '/a%2Fb', '/a%5cb', '/a%2e%2e/b', '/a%2E', '/a%00', '/a\\b', '/a#f', '/a\u0001']) assert.equal(targetProblem(t), 'bad_path', t);
  for (const t of ['http://x/a', 'HTTPS://x/a']) assert.equal(targetProblem(t), 'bad_request', t);
  for (const t of ['/a/b', '/a/b/', '/a?x=%2f', '/a?x=a%2e%2e']) assert.equal(targetProblem(t), null, t);
  assert.equal(matchTemplate('/a/{id}/b', '/a/x1/b', '^[A-Za-z0-9_.:~-]{1,256}$'), true);
  assert.equal(matchTemplate('/a/{id}/b', '/a/x1/y/b', '^[A-Za-z0-9_.:~-]{1,256}$'), false);
  assert.equal(matchTemplate('/a/{id}/b', '/a/x 1/b', '^[A-Za-z0-9_.:~-]{1,256}$'), false);
});

test('the reconnect delay doubles to a cap and jitters between half and all of it', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((n) => reconnectDelay(n, 1, 30)), [1, 2, 4, 8, 16, 30]);
  assert.equal(jittered(10, 0), 5);
  assert.equal(jittered(10, 1), 10);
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

test('the Proxy check refuses an allowlist that differs from its OpenAPI documents, an internal route in it, and unexercised rules, refusals and routes', () => {
  const cut = (edit) => withCopy('proxy/v1', edit, validateProxy);
  const refuses = (edit, re, why) => { const r = cut(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
  assert.equal(cut(() => {}).failures, 0, 'an untouched copy passes');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist.push({ id: 'reader-api.extra', contract: 'reader-api/v1', method: 'GET', path_template: '/api/reader/v1/extra', kind: 'rest', body: 'none' }); wr('routes.json', r); }, /allowlist for reader-api differs from its OpenAPI/, 'an operation the document does not publish');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist = r.allowlist.filter((a) => a.id !== 'public-map.getPublicNodes'); wr('routes.json', r); }, /allowlist for public-map differs/, 'an operation the document publishes is missing');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist.find((a) => a.id === 'reader-api.streamEvents').kind = 'rest'; wr('routes.json', r); }, /allowlist for reader-api differs/, 'a stream marked as plain REST');
  refuses((rd, wr) => { const r = rd('routes.json'); r.never_forwarded = r.never_forwarded.slice(1); wr('routes.json', r); }, /never_forwarded for session-lookup differs/, 'an internal route dropped from the list');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist.push({ id: 'reader-core.sneak', contract: 'reader-core/v1', method: 'GET', path_template: '/api/reader/v1/health', kind: 'rest', body: 'none' }); wr('routes.json', r); }, /sneak|differs/, 'an operation of an internal contract on the allowlist');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist.find((a) => a.id === 'coverage-ingestion.uploadObservations').provisional = true; wr('routes.json', r); }, /a route is provisional, but every route now comes from a published contract/, 'a provisional route');
  refuses((rd, wr) => { const c = rd('contract.json'); c.forwarding.passed_unchanged = c.forwarding.passed_unchanged.filter((h) => h !== 'x-api-key'); wr('contract.json', c); }, /x-api-key pass-through must both be in the contract/, 'the compatibility route without the x-api-key pass-through');
  refuses((rd, wr) => { const r = rd('routes.json'); r.never_forwarded = r.never_forwarded.filter((n) => n.id !== 'coverage-ingestion.catchUpCoverageEvents'); wr('routes.json', r); }, /never_forwarded for coverage-ingestion differs/, 'the federation route dropped from the never-forwarded list');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist = r.allowlist.filter((a) => a.id !== 'coverage-ingestion.forwardMeshMapperBatch'); wr('routes.json', r); }, /allowlist for coverage-ingestion differs/, 'the compatibility route missing from the allowlist');
  refuses((rd, wr) => { const c = rd('contract.json'); c.rules = c.rules.filter((x) => x.id !== 'forward-api-key'); wr('contract.json', c); }, /forward-api-key|cites a rule/, 'a case citing the api-key rule when it does not exist');
  refuses((rd, wr) => { const c = rd('contract.json'); c.refusals.teapot = { status: 418, when: 'x' }; wr('contract.json', c); }, /no case expects the refusal teapot/, 'a refusal no case expects');
  refuses((rd, wr) => { const c = rd('contract.json'); c.rules.push({ id: 'unused-rule', text: 'x' }); wr('contract.json', c); }, /no case exercises the rule unused-rule/, 'a rule no case cites');
  refuses((rd, wr) => { const r = rd('routes.json'); r.allowlist.push({ id: 'reader-api.unshown', contract: 'reader-api/v1', method: 'GET', path_template: '/api/reader/v1/unshown', kind: 'rest', body: 'none' }); wr('routes.json', r); }, /no case shows reader-api.unshown forwarded/, 'an allowlisted route no case forwards');
  refuses((rd, wr) => { const f = rd('cases/forwarding.json'); const c = f.cases.find((x) => x.id === 'persist-01'); c.steps = c.steps.filter((s) => s.do !== 'check'); wr('cases/forwarding.json', f); }, /needs a check of a non-empty log/, 'a log case with no log check');
  refuses((rd, wr) => { const w = rd('fixtures/world.json'); w.markers = ['marker-not-sent-1']; wr('fixtures/world.json', w); }, /sends no marker/, 'a log case that sends no marker');
  refuses((rd, wr) => { const f = rd('cases/forwarding.json'); const c = f.cases.find((x) => x.id === 'limit-01'); for (const st of c.steps) if (st.body_bytes === 16384) { st.body_bytes = 100; delete st.content_length; } wr('cases/forwarding.json', f); }, /exactly at the bound 16384/, 'a body-limit case with no body at the bound');
  refuses((rd, wr) => { const f = rd('cases/forwarding.json'); const c = f.cases.find((x) => x.id === 'limit-01'); for (const st of c.steps) if (st.body_bytes === 262145) { st.body_bytes = 300000; st.content_length = 300000; } wr('cases/forwarding.json', f); }, /one byte over the bound 262144/, 'a body-limit case with no body one byte over');
  refuses((rd, wr) => { const f = rd('cases/routing.json'); const c = f.cases.find((x) => x.id === 'route-06'); c.steps = c.steps.filter((s) => s.do !== 'check'); wr('cases/routing.json', f); }, /never checks|needs a check that nothing reached/, 'an internal-route case that never checks the Backend saw nothing');
  refuses((rd, wr) => { const f = rd('cases/routing.json'); const c = f.cases.find((x) => x.id === 'route-06'); c.steps = c.steps.filter((s) => !(s.do === 'request' && s.target === '/lookup')); wr('cases/routing.json', f); }, /no case refuses the internal route session-lookup/, 'an internal route no case refuses');
  refuses((rd, wr) => {
    for (const [f, k] of [['contract.json', 'version'], ['routes.json', 'version']]) { const o = rd(f); o[k] = '1.0.0'; wr(f, o); }
    const r = rd('routes.json'); r.allowlist.find((a) => a.id === 'coverage-ingestion.uploadObservations').provisional = true; wr('routes.json', r);
  }, /provisional, so the contract and routes versions must be drafts/, 'a provisional route in a contract that is not a draft');
  refuses((rd, wr) => { const c = rd('contract.json'); delete c.transport_refusals.tls_required; c.refusals.tls_required = { status: 403, when: 'x' }; wr('contract.json', c); }, /invariant: code tls_required with status null|tls_required/, 'a transport refusal given an HTTP status');
  refuses((rd, wr) => { const w = rd('fixtures/world.json'); delete w.config.max_streams; wr('fixtures/world.json', w); }, /lacks the required limit max_streams/, 'a required limit missing');
});

// A Proxy that breaks one invariant; replayCase must report it.
const world = JSON.parse(readFileSync('proxy/v1/fixtures/world.json', 'utf8'));
const contract = JSON.parse(readFileSync('proxy/v1/contract.json', 'utf8'));
const routes = JSON.parse(readFileSync('proxy/v1/routes.json', 'utf8'));
const get = { do: 'request', public_name: 'site-a', method: 'GET', target: '/api/reader/v1/conversations' };
const reg = { do: 'register', credential: 'pair-a-1', deployment_id: 'A', instance_id: 'a-one', names: ['site-a'], expect: { accepted: true } };
const probe = (steps) => ({ id: 'x-05', title: 't', rules: ['route-allowlist'], steps });
const broken = (patch) => class extends FakeProxy { request(a) { return patch(super.request(a), this, a); } };
const errorsOf = (Cls, steps) => replayProxyCase(probe(steps), world, contract, routes, Cls);

test('the Proxy replay checks its invariants after every step', () => {
  const ok = [reg, { ...get, expect: { status: 200 } }];
  assert.deepEqual(errorsOf(FakeProxy, ok), []);
  assert.ok(errorsOf(broken((r) => ({ ...r, status: 200, code: null, answered_by: 'proxy', forwarded_to: null })), [get, { ...get, expect: { status: 200 } }]).some((e) => /a 2xx answer that is not the Backend/.test(e)), 'invented success');
  assert.ok(errorsOf(broken((r) => ({ ...r, status: 404, code: 'not_found', answered_by: 'proxy', forwarded_to: 'A/a-one' })), [reg, { ...get, expect: { status: 404 } }]).some((e) => /a refused request was forwarded/.test(e)), 'forwarded refusal');
  assert.ok(errorsOf(broken((r) => ({ ...r, forwarded_to: 'B/b-one' })), [reg, { ...get, expect: { status: 200 } }]).some((e) => /another Deployment/.test(e)), 'cross-tenant');
  assert.ok(errorsOf(broken((r) => ({ ...r, status: 418, code: 'not_found', answered_by: 'proxy', forwarded_to: null })), [get, { ...get, expect: { status: 418 } }]).some((e) => /code not_found with status 418/.test(e)), 'code and status');
  assert.ok(errorsOf(broken((r, p) => { p.storageWrites++; return r; }), [reg, { ...get, expect: { status: 200 } }]).some((e) => /wrote durable data/.test(e)), 'storage');
  assert.ok(errorsOf(broken((r, p, a) => { p.log.push({ event: 'x', reason: a.target }); return r; }), [reg, { ...get, target: '/api/reader/v1/conversations?t=marker-query-7f3', expect: { status: 200 } }]).some((e) => /a marker reached the log/.test(e)), 'marker in log');
  assert.ok(errorsOf(broken((r, p, a) => { p.log.push({ event: 'x', path: 'p' }); return r; }), [reg, { ...get, expect: { status: 200 } }]).some((e) => /a field outside the contract/.test(e)), 'log field');
  assert.ok(errorsOf(broken((r) => { if (r.upstream_saw) r.upstream_saw.headers['x-mecon-instance'] = 'b'; return r; }), [reg, { ...get, expect: { status: 200 } }]).some((e) => /routing headers reached the Backend/.test(e)), 'routing header');
});

test('upstream_saw expectations check headers present and headers absent', () => {
  const leak = broken((r) => { if (r.upstream_saw) r.upstream_saw.headers.connection = 'keep-alive'; return r; });
  const steps = [reg, { ...get, headers: { connection: 'close' }, expect: { status: 200, upstream_saw: { headers_absent: ['connection'] } } }];
  assert.deepEqual(errorsOf(FakeProxy, steps), []);
  assert.ok(errorsOf(leak, steps).some((e) => /saw the header connection/.test(e)));
  const want = [reg, { ...get, expect: { status: 200, upstream_saw: { headers: { 'x-forwarded-proto': 'http' } } } }];
  assert.ok(errorsOf(FakeProxy, want).some((e) => /the Backend saw/.test(e)));
});
