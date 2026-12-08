// Tests of the fleet receivers contract checks: the shipped cases pass against the reference core, and the validator
// refuses a core that breaks a rule and a case set that leaves a required behaviour uncovered. The mutation script
// (scripts/mutation-fleet-receivers.mjs) breaks the reference and the checks one rule at a time and requires a test
// here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore, MAX_BYTES, MAX_KEYS, TOKENS } from './fleet-receivers-reference.mjs';
import { validateFleetReceivers, replayCase } from './validate-fleet-receivers.mjs';

const quiet = (fn) => {
  const l = console.log;
  const e = console.error;
  const messages = [];
  console.log = () => {};
  console.error = (...a) => messages.push(a.join(' '));
  try { return { ...fn(), messages }; } finally { console.log = l; console.error = e; }
};

const { world } = JSON.parse(readFileSync('fleet-receivers/v1/cases/cases.json', 'utf8'));
const OK = `Bearer ${TOKENS.valid}`;

/** The validator run against a core that `wrap` changes. */
const against = (wrap) => quiet(() => validateFleetReceivers({ makeCore: (w) => wrap(createCore(w), w) }));

/** The validator run on a copy of the contract whose cases `edit` changes. */
const withCases = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-'));
  try {
    cpSync('fleet-receivers/v1', dir, { recursive: true });
    const p = join(dir, 'cases', 'cases.json');
    const d = JSON.parse(readFileSync(p, 'utf8'));
    edit(d);
    writeFileSync(p, `${JSON.stringify(d)}\n`);
    return quiet(() => validateFleetReceivers({ dir }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('the shipped cases pass against the reference core', () => {
  const r = quiet(() => validateFleetReceivers());
  assert.equal(r.failures, 0, r.messages.join('\n'));
  assert.ok(r.checked >= 14);
});

test('the reference answers 401 without the token, with a wrong one and with another operation\'s', () => {
  const core = createCore(world);
  for (const authorization of [undefined, 'Bearer ', `Bearer ${TOKENS.wrong}`, `Bearer ${TOKENS.other_operation}`, TOKENS.valid, `bearer ${TOKENS.valid}x`]) {
    const r = core.handle({ authorization });
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'service_unauthorized' });
  }
  assert.equal(core.handle({ authorization: OK }).status, 200);
});

test('the token is checked before the core says it is unavailable', () => {
  const core = createCore(world);
  core.act({ unavailable: true });
  assert.equal(core.handle({}).status, 401);
  assert.equal(core.handle({ authorization: OK }).status, 503);
});

test('the version changes with either set and not otherwise', () => {
  const core = createCore(world);
  const v0 = core.handle({ authorization: OK }).body.version;
  assert.equal(core.handle({ authorization: OK }).body.version, v0);
  core.act({ move: 'free_rx', to: 'other' });
  const v1 = core.handle({ authorization: OK }).body.version;
  assert.notEqual(v1, v0);
  core.act({ transfer: 'other', to: world.owner });
  const v2 = core.handle({ authorization: OK }).body.version;
  assert.notEqual(v2, v1); // fleeted is the same; own grew
  core.act({ move: 'free_rx', to: null });
  core.act({ transfer: 'other', to: 'another-user' });
  assert.equal(core.handle({ authorization: OK }).body.version, v0);
});

test('a 304 only for the current version, with no body', () => {
  const core = createCore(world);
  const { version } = core.handle({ authorization: OK }).body;
  const r = core.handle({ authorization: OK, ifNoneMatch: `"${version}"` });
  assert.equal(r.status, 304);
  assert.equal(r.body, null);
  assert.equal(core.handle({ authorization: OK, ifNoneMatch: version }).status, 200); // unquoted is not a match
  assert.equal(core.handle({ authorization: OK, ifNoneMatch: '"other"' }).status, 200);
});

test('the key bound: 10,000 in a set is whole, 10,001 is too_many', () => {
  const core = createCore(world);
  core.act({ generate: MAX_KEYS - 3, to: 'other' });
  assert.equal(core.handle({ authorization: OK }).body.fleeted.length, MAX_KEYS);
  core.act({ generate: 1, to: 'other' });
  assert.deepEqual(core.handle({ authorization: OK }).body, { error: 'too_many' });
});

test('two full sets fit the byte bound', () => {
  const core = createCore(world);
  core.act({ transfer: 'other', to: world.owner });
  core.act({ generate: MAX_KEYS - 3, to: 'owned' });
  const r = core.handle({ authorization: OK });
  assert.equal(r.status, 200);
  const bytes = Buffer.byteLength(JSON.stringify(r.body));
  assert.ok(bytes > 1 << 20 && bytes <= MAX_BYTES, String(bytes));
});

// ---- the validator refuses a core that breaks a rule ----

const breaks = [
  ['a core that accepts any token', (c) => ({ ...c, handle: (q) => c.handle({ ...q, authorization: OK }) })],
  ['a core that lists unfleeted receivers as fleeted', (c, w) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 200) r.body.fleeted = [...r.body.fleeted, w.receivers.free_rx.key];
    return r;
  } })],
  ['a core that leaves the owner\'s receivers out of fleeted', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 200) r.body.fleeted = r.body.fleeted.filter((k) => !r.body.own.includes(k));
    return r;
  } })],
  ['a core that puts another owner\'s receivers in own', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 200) r.body.own = [...r.body.fleeted];
    return r;
  } })],
  ['a core that truncates instead of refusing', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 503 && r.body.error === 'too_many') return { status: 200, headers: { 'cache-control': 'no-store', etag: '"t"' }, body: { version: 't', own: [], fleeted: [] } };
    return r;
  } })],
  ['a core that never answers 304', (c) => ({ ...c, handle: (q) => c.handle({ ...q, ifNoneMatch: undefined }) })],
  ['a core that never changes its version', (c) => ({ ...c, handle: (q) => {
    const r = c.handle({ ...q, ifNoneMatch: undefined });
    if (r.status === 200) { r.body.version = 'fixed'; r.headers.etag = '"fixed"'; }
    if (r.status === 200 && q.ifNoneMatch === '"fixed"') return { status: 304, headers: r.headers, body: null };
    return r;
  } })],
  ['a core whose ETag is not the version', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 200) r.headers = { ...r.headers, etag: '"x"' };
    return r;
  } })],
  ['a core that lets the answer be cached', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 200) r.headers = { ...r.headers, 'cache-control': 'max-age=60' };
    return r;
  } })],
  ['a core that answers with an extra field', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 200) r.body.owner = 'instance-owner';
    return r;
  } })],
  ['a core that ignores being unavailable', (c) => ({ ...c, act: (a) => ('unavailable' in a ? undefined : c.act(a)) })],
  ['a core that answers 304 with a body', (c) => ({ ...c, handle: (q) => {
    const r = c.handle(q);
    if (r.status === 304) r.body = { version: 'x', own: [], fleeted: [] };
    return r;
  } })],
];
for (const [name, wrap] of breaks) {
  test(`the validator refuses ${name}`, () => {
    assert.ok(against(wrap).failures > 0);
  });
}

test('the validator refuses a step whose status differs and names it', () => {
  const c = { name: 'x', steps: [{ request: {}, expect: { status: 401 } }] };
  assert.deepEqual(replayCase(c, world), ['x step 0: status 200, expected 401']);
});

// ---- the validator refuses a case set that leaves a behaviour uncovered ----

const coverage = [
  ['the absent token', (s) => s.request?.service_token === 'absent'],
  ['the wrong token', (s) => s.request?.service_token === 'wrong'],
  ['another operation\'s token', (s) => s.request?.service_token === 'other_operation'],
  ['the 304', (s) => s.expect?.status === 304],
  ['the stale version', (s) => s.expect?.version_differs_from && s.request?.if_none_match],
  ['too_many', (s) => s.expect?.error === 'too_many'],
  ['the bound', (s) => s.expect?.fleeted_count === 10000],
  ['core_unavailable', (s) => s.expect?.error === 'core_unavailable'],
  ['the unfleeted receiver', (s) => s.expect?.not_in],
];
for (const [name, match] of coverage) {
  test(`the validator refuses a case set without ${name}`, () => {
    const r = withCases((d) => { d.cases = d.cases.filter((c) => !c.steps.some(match)); });
    assert.ok(r.messages.some((m) => m.includes('no case covers')), r.messages.join('\n'));
  });
}

test('the validator refuses a case set without a receiver joining another owner\'s fleet', () => {
  const r = withCases((d) => { d.cases = d.cases.filter((c) => !c.steps.some((s) => s.act?.move && s.act?.to === 'other')); });
  assert.ok(r.messages.some((m) => m.includes('no case covers join_other_fleet')), r.messages.join('\n'));
});

// ---- each check on its own: a scripted core answers exactly what a step needs ----

const KEY = (n) => world.receivers[n].key.toUpperCase();
const scripted = (...answers) => () => ({ act() {}, handle: () => answers.shift() });
const ok200 = (body) => ({ status: 200, headers: { 'cache-control': 'no-store', etag: `"${body.version}"` }, body });
const one = (expect, ...answers) => replayCase({ name: 'c', steps: [{ request: {}, expect }] }, world, scripted(...answers));

test('check: fleeted is compared as a whole set', () => {
  const body = { version: 'v', own: [], fleeted: [KEY('own_rx'), KEY('other_rx'), KEY('free_rx')] };
  assert.deepEqual(one({ status: 200, fleeted: ['own_rx', 'other_rx'] }, ok200(body)), ['c step 0: fleeted differs']);
});

test('check: own is compared as a whole set, a missing key included', () => {
  const body = { version: 'v', own: [KEY('own_rx')], fleeted: [KEY('own_rx'), KEY('own_rx2')] };
  assert.deepEqual(one({ status: 200, own: ['own_rx', 'own_rx2'] }, ok200(body)), ['c step 0: own differs']);
});

test('check: an own key missing from fleeted is refused', () => {
  const body = { version: 'v', own: [KEY('own_rx')], fleeted: [] };
  assert.deepEqual(one({ status: 200 }, ok200(body)), ['c step 0: own is not a subset of fleeted']);
});

test('check: the error code is compared', () => {
  const r = { status: 503, headers: {}, body: { error: 'core_unavailable' } };
  assert.deepEqual(one({ status: 503, error: 'too_many' }, r), ['c step 0: error core_unavailable, expected too_many']);
});

test('check: an unchanged version is refused where a change is expected', () => {
  const body = { version: 'v', own: [], fleeted: [] };
  const c = { name: 'c', steps: [{ request: {}, expect: { status: 200, capture_version: 'a' } },
    { request: {}, expect: { status: 200, version_differs_from: 'a' } }] };
  assert.deepEqual(replayCase(c, world, scripted(ok200({ ...body }), ok200({ ...body }))), ['c step 1: the version did not change']);
});

test('check: a receiver expected in neither set is refused when listed', () => {
  const body = { version: 'v', own: [], fleeted: [KEY('free_rx')] };
  assert.deepEqual(one({ status: 200, not_in: ['free_rx'] }, ok200(body)), ['c step 0: free_rx is listed']);
});

test('check: the key counts are compared', () => {
  const body = { version: 'v', own: [], fleeted: [KEY('own_rx')] };
  assert.deepEqual(one({ status: 200, fleeted_count: 2 }, ok200(body)), ['c step 0: fleeted has 1 keys']);
  assert.deepEqual(one({ status: 200, own_count: 1 }, ok200(body)), ['c step 0: own has 0 keys']);
});
