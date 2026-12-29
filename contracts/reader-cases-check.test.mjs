// Tests of the static case validator (validate-reader-cases.mjs), which checks the conformance cases of the Reader API,
// observations, session lookup, reader-core and the public map against their OpenAPI documents. Each test copies one
// contract directory, breaks one thing in it (a case, a world or the document), and requires the validator to report
// that specific failure. Where a rule has an exception (an `invalid` request, an `absent` header, a positive match
// beside a `count: 0`), a test also shows that the exception passes. The shipped cases must pass unchanged. The mutation
// script (scripts/mutation-reader-cases.mjs) breaks the validator one rule at a time and requires a test here to fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { validateReaderCases } from './validate-reader-cases.mjs';

const RA = ['reader-api/v1', 'mecon-reader-api'];
const OBS = ['observations/v1', 'mecon-observations'];
const MAP = ['public-map/v1', 'mecon-public-map'];
const ALL = [RA, OBS, ['session-lookup/v1', 'mecon-session-lookup'], ['reader-core/v1', 'mecon-reader-core'], MAP];

const caseFiles = (dir) => readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'worlds.json' && f !== 'cases.schema.json');
const caseCount = (dir) => caseFiles(dir).reduce((n, f) => n + JSON.parse(readFileSync(join(dir, 'cases', f), 'utf8')).cases.length, 0);

/** Runs the validator on a directory with its output captured; returns { checked, failures, errors }. */
const run = (dir, name) => {
  const errors = [];
  const { log, error } = console;
  console.log = () => {};
  console.error = (...a) => errors.push(a.join(' '));
  try {
    return { ...validateReaderCases(dir, name), errors };
  } finally {
    console.log = log;
    console.error = error;
  }
};

/** Copies a contract directory, applies `edit` to the copy, and runs the validator on it. */
const check = (edit, [src, name] = RA) => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-cases-'));
  try {
    cpSync(src, dir, { recursive: true });
    edit(dir);
    return run(dir, name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const readJson = (dir, f) => JSON.parse(readFileSync(join(dir, 'cases', f), 'utf8'));
const writeJson = (dir, f, v) => writeFileSync(join(dir, 'cases', f), JSON.stringify(v, null, 2));
const editJson = (f, fn) => (dir) => { const v = readJson(dir, f); fn(v); writeJson(dir, f, v); };
const editDoc = (fn) => (dir) => {
  const p = join(dir, 'openapi.yaml');
  const doc = parse(readFileSync(p, 'utf8'));
  fn(doc);
  writeFileSync(p, stringify(doc));
};
/** Adds one case to a case file; the id starts with the file's group unless given. */
const addCase = (steps, { world = 'two-fleets', file = 'session.json', id } = {}) => editJson(file, (data) => {
  data.cases.push({ id: id ?? `${data.group}-99`, title: 'Synthetic case under test', world, steps });
});
const both = (...edits) => (dir) => { for (const e of edits) e(dir); };

const fails = (r, re) => {
  assert.ok(r.failures >= 1, `expected a failure matching ${re}, got none`);
  assert.ok(r.errors.some((e) => re.test(e)), `no failure matches ${re}:\n${r.errors.join('\n')}`);
};
const failsOnly = (r, re) => {
  fails(r, re);
  assert.equal(r.failures, 1, `expected exactly one failure, got:\n${r.errors.join('\n')}`);
};
const passes = (r) => assert.equal(r.failures, 0, `expected no failure, got:\n${r.errors.join('\n')}`);
const hasNo = (r, re) => assert.ok(!r.errors.some((e) => re.test(e)), `unexpected failure matching ${re}:\n${r.errors.join('\n')}`);

// Steps that pass on their own, to build cases from.
const HEALTH = { request: { operation: 'getHealth' }, expect: { status: 200, schema: 'Health' } };
const SIGN_IN = { action: 'sign-in', args: { client: 'alice', user: 'alice' } };
const step = (operation, expect, request = {}) => ({ as: 'alice', request: { operation, ...request }, expect });
const LEASE = { token: '${tok}', keys: '/keys', max_lifetime_s: 604800 };

// ---------------------------------------------------------------------------------------------------------------
// The shipped cases

for (const [dir, name] of ALL) {
  test(`the shipped ${name} cases pass, and every case and the coverage line count`, () => {
    const r = run(dir, name);
    passes(r);
    assert.equal(r.checked, caseCount(dir) + 1);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Files

test('worlds.json must name the document version', () => {
  failsOnly(check(editJson('worlds.json', (w) => { w.contract = 'mecon-reader-api/0.0.1'; })), /cases\/worlds\.json names mecon-reader-api\/0\.0\.1, the document is mecon-reader-api\//);
});

test('a directory with no case files fails', () => {
  fails(check((dir) => { for (const f of caseFiles(dir)) rmSync(join(dir, 'cases', f)); }), /no case files in cases\//);
});

test('a case file must match cases.schema.json, and is then skipped', () => {
  const r = check(editJson('session.json', (d) => { d.synthetic = false; }));
  fails(r, /^FAIL cases\/session\.json: /);
  hasNo(r, /cases\/session\.json session-/);
  // An id that breaks the file's pattern would also fail the group check, were the file checked further.
  const bad = check(editJson('session.json', (d) => { d.cases[0].id = 'Other-1'; }));
  fails(bad, /^FAIL cases\/session\.json: /);
  hasNo(bad, /does not start with its group/);
});

test('a case file must name the document version', () => {
  failsOnly(check(editJson('session.json', (d) => { d.contract = 'mecon-reader-api/0.0.1'; })), /cases\/session\.json names mecon-reader-api\/0\.0\.1, the document is/);
});

test("a case file's group must be its file name", () => {
  fails(check(editJson('session.json', (d) => { d.group = 'other'; })), /cases\/session\.json has group other/);
});

// ---------------------------------------------------------------------------------------------------------------
// Cases

test('case ids are unique', () => {
  failsOnly(check(editJson('session.json', (d) => { d.cases.push({ ...d.cases[0] }); })), /session-01: duplicate case id/);
});

test("a case id starts with its group", () => {
  failsOnly(check(addCase([HEALTH], { id: 'other-99' })), /other-99: id does not start with its group/);
});

test('a case names a world that exists, and a failing case is not counted as checked', () => {
  const base = run(...RA);
  const r = check(addCase([HEALTH], { world: 'nowhere' }));
  failsOnly(r, /session-99: unknown world nowhere/);
  assert.equal(r.checked, base.checked, 'the broken case counted as checked');
});

// ---------------------------------------------------------------------------------------------------------------
// Observe steps

const observe = (expect, world = 'web-push') => addCase([{ observe: 'pushes', expect }], { world, file: 'push.json' });

test('an observe step names an observable the world declares', () => {
  failsOnly(check(addCase([{ observe: 'nothing', expect: { count: 1 } }], { world: 'web-push', file: 'push.json' })), /step 1: unknown observable nothing/);
});

test('an observe step reads an observable its world offers', () => {
  failsOnly(check(observe({ count: 1 }, 'two-fleets')), /step 1: world two-fleets does not offer the observable pushes/);
  passes(check(observe({ count: 1 })));
});

test('an observe match is on the list itself', () => {
  failsOnly(check(observe({ match: [{ at: '/items', where: { '/kind': 'message' }, at_least: 1 }] })), /an observe match is on the list itself/);
});

test("an observe match uses only the observable's fields", () => {
  failsOnly(check(observe({ match: [{ at: '', where: { '/colour': 'red' }, at_least: 1 }] })), /\/colour is not a field of the observable pushes/);
  passes(check(observe({ match: [{ at: '', where: { '/kind': 'message' }, at_least: 1 }] })));
});

test('an observe count 0 needs a positive count or match beside it', () => {
  const zero = { at: '', where: { '/kind': 'message' }, count: 0 };
  failsOnly(check(observe({ match: [zero] })), /an observe match count 0 has no positive count or match beside it/);
  failsOnly(check(observe({ count: 0, match: [zero] })), /observe match count 0/);
  passes(check(observe({ count: 1, match: [zero] })));
  passes(check(observe({ match: [zero, { at: '', where: { '/kind': 'test' }, at_least: 1 }] })));
  passes(check(observe({ match: [zero, { at: '', where: { '/kind': 'test' }, count: 1 }] })));
  passes(check(observe({ count: 0 })));
});

test('an observe step uses only captured values', () => {
  failsOnly(check(observe({ match: [{ at: '', where: { '/text': '${never}' }, at_least: 1 }] })), /expect uses \$\{never\} before it is captured/);
});

// ---------------------------------------------------------------------------------------------------------------
// Action steps

test('an action step names an action the world declares', () => {
  failsOnly(check(addCase([{ action: 'teleport' }])), /step 1: unknown action teleport/);
});

test('an action step gives exactly its arguments', () => {
  failsOnly(check(addCase([{ action: 'sign-in', args: { client: 'alice' } }])), /sign-in takes \[client,user\], got \[client\]/);
  failsOnly(check(addCase([{ action: 'sign-in', args: { user: 'alice', client: 'alice', extra: 'x' } }])), /sign-in takes \[client,user\], got \[client,extra,user\]/);
  passes(check(addCase([{ action: 'sign-in', args: { user: 'alice', client: 'alice' } }])));
  passes(check(addCase([{ action: 'events-checkpoint' }])));
});

test('an action uses only captured values, and its capture can be used after it', () => {
  failsOnly(check(addCase([{ action: 'sign-in', args: { client: '${who}', user: 'alice' } }])), /sign-in uses \$\{who\} before it is captured/);
  const later = step('streamEvents', { status: 200, schema: 'EventEnvelope', stream: {} }, { query: { cursor: '${cp}' } });
  passes(check(addCase([SIGN_IN, { action: 'events-checkpoint', capture: 'cp' }, later])));
  failsOnly(check(addCase([SIGN_IN, later, { action: 'events-checkpoint', capture: 'cp' }])), /request uses \$\{cp\} before it is captured/);
});

test('a capture name may hold digits and underscores, as the case schema allows', () => {
  const later = step('streamEvents', { status: 200, schema: 'EventEnvelope', stream: {} }, { query: { cursor: '${cp_2}' } });
  passes(check(addCase([SIGN_IN, { action: 'events-checkpoint', capture: 'cp_2' }, later])));
  failsOnly(check(addCase([SIGN_IN, later, { action: 'events-checkpoint', capture: 'cp_2' }])), /request uses \$\{cp_2\} before it is captured/);
});

test('a capture of one case is not visible in the next', () => {
  const later = step('streamEvents', { status: 200, schema: 'EventEnvelope', stream: {} }, { query: { cursor: '${cp}' } });
  const r = check(both(addCase([{ action: 'events-checkpoint', capture: 'cp' }], { id: 'session-98' }), addCase([later])));
  failsOnly(r, /session-99: request uses \$\{cp\} before it is captured/);
});

// ---------------------------------------------------------------------------------------------------------------
// Request steps: the operation and its parameters

test('a request names an operation of the document', () => {
  failsOnly(check(addCase([step('teleport', { status: 200, schema: null })])), /step 1: unknown operation teleport/);
});

test('a request and its expectation use only captured values', () => {
  fails(check(addCase([step('getConversation', { status: 200, schema: 'Conversation' }, { path: { conversation_id: '${c}' } })])), /request uses \$\{c\} before it is captured/);
  failsOnly(check(addCase([{ ...HEALTH, expect: { ...HEALTH.expect, body: { '/commit': '${c}' } } }])), /expect uses \$\{c\} before it is captured/);
});

test("a response's capture can be used by a later step, not an earlier one", () => {
  const capture = { ...step('getSession', { status: 200, schema: 'Session' }), capture: { cid: '/user/id' } };
  const use = step('getConversation', { status: 404, schema: 'Error' }, { path: { conversation_id: '${cid}' } });
  passes(check(addCase([SIGN_IN, capture, use])));
  failsOnly(check(addCase([SIGN_IN, use, capture])), /session-99: request uses \$\{cid\} before it is captured/);
});

test('a request gives exactly the path parameters of its template', () => {
  failsOnly(check(addCase([step('getConversation', { status: 404, schema: 'Error' })])), /\/conversations\/\{conversation_id\} needs path \[conversation_id\], got \[\]/);
  failsOnly(check(addCase([{ request: { operation: 'getHealth', path: { id: 'x' } }, expect: HEALTH.expect }])), /\/health needs path \[\], got \[id\]/);
  failsOnly(check(addCase([step('getConversation', { status: 404, schema: 'Error' }, { path: { conversation_id: 'conv_x', extra: 'x' } })])), /needs path \[conversation_id\], got \[conversation_id,extra\]/);
});

test('a request gives only declared query parameters', () => {
  failsOnly(check(addCase([{ request: { operation: 'getHealth', query: { verbose: 1 } }, expect: HEALTH.expect }])), /query verbose is not a parameter of getHealth/);
  passes(check(addCase([step('listDevices', { status: 200, schema: 'DeviceList' }, { query: { limit: 10 } })])));
});

test('a header parameter is not a query parameter', () => {
  const asQuery = step('streamEvents', { status: 200, schema: 'EventEnvelope', stream: {} }, { query: { 'Last-Event-ID': 'e1' } });
  failsOnly(check(addCase([SIGN_IN, asQuery])), /query Last-Event-ID is not a parameter of streamEvents/);
});

test('a request gives its required query parameters, unless it is marked invalid', () => {
  const q = { identity_id: 'ident_x', target_kind: 'contact' };
  failsOnly(check(addCase([step('getSendOptions', { status: 200, schema: 'SendOptions' }, { query: q })])), /required query target_id missing/);
  passes(check(addCase([step('getSendOptions', { status: 422, schema: 'Error' }, { query: q, invalid: true })])));
});

test('a request gives its required headers', () => {
  const body = { identity_id: 'ident_x', public_key: 'a'.repeat(64), display_name: 'Synthetic' };
  fails(check(addCase([step('addContact', { status: 201, schema: 'ContactWrite' }, { body })])), /step 1: required header Idempotency-Key missing/);
});

test('a request gives no undeclared header, and the CSRF token is never given as a header', () => {
  failsOnly(check(addCase([{ request: { operation: 'getHealth', headers: { 'X-Trace': '1' } }, expect: HEALTH.expect }])), /header X-Trace is not a parameter of getHealth/);
  failsOnly(check(addCase([step('logout', { status: 204, schema: null }, { headers: { 'X-CSRF-Token': 'x' } })])), /header X-CSRF-Token is not a parameter of logout/);
  passes(check(addCase([step('logout', { status: 204, schema: null })])));
  passes(check(addCase([step('streamEvents', { status: 200, schema: 'EventEnvelope', stream: {} }, { headers: { 'Last-Event-ID': 'e1' } })])));
});

test('csrf is given only to an operation that takes a CSRF token', () => {
  failsOnly(check(addCase([{ request: { operation: 'getHealth', csrf: 'wrong' }, expect: HEALTH.expect }])), /csrf given but getHealth takes no CSRF token/);
  passes(check(addCase([step('logout', { status: 403, schema: 'Error' }, { csrf: 'wrong' })])));
});

// ---------------------------------------------------------------------------------------------------------------
// Request steps: the body

const LOGIN = (body, expect = { status: 202, schema: 'LoginStarted' }, more = {}) => ({ request: { operation: 'startLogin', body, ...more }, expect });

test('a body is sent to an operation without one only when the case marks it invalid', () => {
  failsOnly(check(addCase([{ request: { operation: 'getHealth', body: {} }, expect: HEALTH.expect }])), /getHealth takes no body; a case sending one marks it invalid/);
  hasNo(check(addCase([{ request: { operation: 'getHealth', body: {}, invalid: true }, expect: HEALTH.expect }])), /takes no body/);
});

test('a required body is given', () => {
  failsOnly(check(addCase([{ request: { operation: 'startLogin' }, expect: { status: 202, schema: 'LoginStarted' } }])), /startLogin needs a body/);
  passes(check(addCase([step('createChannelInvite', { status: 404, schema: 'Error' }, { path: { channel_id: 'chan_x' } })])));
});

test('a body fits the request schema, with captures substituted', () => {
  failsOnly(check(addCase([LOGIN({ mail: 'x' })])), /body fails the request schema/);
  passes(check(addCase([LOGIN({ email: 'alice@example.test' })])));
  // A capture stands for a value of the right shape: `${cp}` itself would not fit an opaque id.
  const read = step('markConversationRead', { status: 404, schema: 'Error' }, { path: { conversation_id: 'conv_x' }, body: { up_to: '${cp}' } });
  passes(check(addCase([SIGN_IN, { action: 'events-checkpoint', capture: 'cp' }, read])));
});

test('every capture in a body is substituted before the schema check, not only the first', () => {
  // ReadRequest made to take a second value, both of a shape that a literal `${name}` does not have (no `$`).
  const word = { type: 'string', pattern: '^[^$]+$' };
  const two = editDoc((doc) => {
    doc.components.schemas.ReadRequest = { type: 'object', required: ['up_to'], additionalProperties: false, properties: { up_to: word, also: word } };
  });
  const captures = [{ action: 'events-checkpoint', capture: 'a' }, { action: 'events-checkpoint', capture: 'b' }];
  const read = (body) => step('markConversationRead', { status: 404, schema: 'Error' }, { path: { conversation_id: 'conv_x' }, body });
  passes(check(both(two, addCase([SIGN_IN, ...captures, read({ up_to: '${a}', also: '${b}' })]))));
  // The schema is strict enough to tell: a literal `$` in the second value fails it.
  failsOnly(check(both(two, addCase([SIGN_IN, ...captures, read({ up_to: '${a}', also: 'cost$' })]))), /session-99 step 4: body fails the request schema/);
});

test('a member that is exactly a capture stands for a whole captured value; nothing else is excused', () => {
  // ReadRequest made to take an object (a captured grant, say) and a string.
  const obj = editDoc((doc) => {
    doc.components.schemas.ReadRequest = { type: 'object', required: ['up_to'], additionalProperties: false, properties: { up_to: { type: 'object' }, also: { type: 'string' } } };
  });
  const cap = [SIGN_IN, { action: 'events-checkpoint', capture: 'cp' }];
  const read = (body, expect = { status: 404, schema: 'Error' }, more = {}) => step('markConversationRead', expect, { path: { conversation_id: 'conv_x' }, body, ...more });
  // The only error is at the member that is the capture: excused.
  passes(check(both(obj, addCase([...cap, read({ up_to: '${cp}' })]))));
  // Every error must be at such a member: one elsewhere still fails the body.
  failsOnly(check(both(obj, addCase([...cap, read({ up_to: '${cp}', also: 5 })]))), /session-99 step 3: body fails the request schema/);
  // The whole body being a capture is not excused.
  failsOnly(check(both(obj, addCase([...cap, read('${cp}')]))), /session-99 step 3: body fails the request schema/);
  // A body marked invalid gets no excuse, so it does not count as matching the schema.
  passes(check(both(obj, addCase([...cap, read({ up_to: '${cp}' }, { status: 422, schema: 'Error' }, { invalid: true })]))));
});

test('a body is checked only against JSON request content; any other is a body the case may not send', () => {
  const plain = editDoc((doc) => {
    const rb = doc.paths['/login'].post.requestBody;
    rb.content = { 'text/plain': rb.content['application/json'] };
  });
  // `fails`, not `failsOnly`: the shipped session cases also send startLogin a body, and fail the same way.
  fails(check(both(plain, addCase([LOGIN({ email: 'alice@example.test' })]))), /session-99 step 1: startLogin takes no body; a case sending one marks it invalid/);
});

test('a body marked invalid must fail the request schema and expect 422', () => {
  failsOnly(check(addCase([LOGIN({ email: 'alice@example.test' }, { status: 422, schema: 'Error' }, { invalid: true })])), /body is marked invalid but matches the request schema/);
  failsOnly(check(addCase([LOGIN({ mail: 'x' }, { status: 202, schema: 'LoginStarted' }, { invalid: true })])), /an invalid body must expect 422/);
  // an operation that declares 400 refuses an invalid body with it (the diagnostics upload, draft 29)
  fails(check(editJson('diagnostics.json', (d) => { d.cases[1].steps[1].expect.status = 422; })), /diagnostics-02 step 2: an invalid body must expect 400/);
  passes(check(addCase([LOGIN({ mail: 'x' }, { status: 422, schema: 'Error' }, { invalid: true })])));
});

// ---------------------------------------------------------------------------------------------------------------
// Request steps: the expectation

test('the expected status is declared for the operation', () => {
  failsOnly(check(addCase([{ ...HEALTH, expect: { status: 404, schema: 'Error' } }])), /step 1: 404 is not declared for getHealth/);
});

test('the expected schema is the one the status declares', () => {
  failsOnly(check(addCase([{ ...HEALTH, expect: { status: 200, schema: 'Session' } }])), /200 declares schema Health, case expects Session/);
  failsOnly(check(addCase([step('logout', { status: 204, schema: 'Error' })])), /204 declares schema null, case expects Error/);
});

test('the expected schema is a component of the document', () => {
  const inline = editDoc((doc) => { doc.paths['/health'].get.responses['200'].content['application/json'].schema = { type: 'object' }; });
  const r = check(both(inline, editJson('session.json', (d) => {
    for (const c of d.cases) for (const s of c.steps) if (s.request?.operation === 'getHealth') s.expect.schema = '(inline)';
  })));
  failsOnly(r, /no component schema \(inline\)/);
});

test('an expected header is declared for the status, unless it is expected absent; names are case-insensitive', () => {
  failsOnly(check(addCase([{ ...HEALTH, expect: { ...HEALTH.expect, headers: { 'X-Trace': 'present' } } }])), /header X-Trace is not declared for 200/);
  passes(check(addCase([{ ...HEALTH, expect: { ...HEALTH.expect, headers: { 'X-Trace': 'absent' } } }])));
  passes(check(addCase([{ ...HEALTH, expect: { ...HEALTH.expect, headers: { 'cache-control': 'no-store' } } }])));
});

test('a stream expectation is given exactly where the response is an event stream', () => {
  failsOnly(check(addCase([{ ...HEALTH, expect: { ...HEALTH.expect, stream: {} } }])), /stream expected but 200 is not an event stream/);
  failsOnly(check(addCase([step('streamEvents', { status: 200, schema: 'EventEnvelope' })])), /200 is an event stream; give a bounded stream expectation/);
});

test('a lease check runs against a LeaseKeyList', () => {
  const tok = { action: 'events-checkpoint', capture: 'tok' };
  failsOnly(check(addCase([tok, { ...HEALTH, expect: { ...HEALTH.expect, lease: LEASE } }])), /a lease check runs against a LeaseKeyList response/);
  passes(check(addCase([tok, step('listLeaseKeys', { status: 200, schema: 'LeaseKeyList', lease: LEASE })])));
});

/** The public map's events as an event stream, to reach the checks that only a stream answer triggers. */
const mapStream = editDoc((doc) => {
  const r = doc.paths['/events'].get.responses['200'];
  r.content = { 'text/event-stream': Object.values(r.content)[0] };
});
const EVENTS = (expect) => ({ request: { operation: 'getPublicEvents' }, expect: { status: 200, schema: 'PublicEventList', ...expect } });
const mapCase = (steps) => addCase(steps, { world: readJson(MAP[0], 'events.json').cases[0].world, file: 'events.json' });

test('an ids check reads a JSON body, not an event stream', () => {
  const ids = [{ at: '/events', field: '/public_node_id', unsequenced: true }];
  fails(check(both(mapStream, mapCase([EVENTS({ stream: {}, ids })])), MAP), /events-99 step 1: an ids check reads a JSON body, not an event stream/);
  hasNo(check(mapCase([EVENTS({ ids })]), MAP), /an ids check/);
});

test('absent and spans read a JSON body with a response schema', () => {
  const absent = { keys: ['secret'] };
  fails(check(both(mapStream, mapCase([EVENTS({ stream: {}, absent })])), MAP), /events-99 step 1: absent and spans read a JSON body, not an event stream/);
  const noSchema = editDoc((doc) => { delete doc.components.schemas.PublicEventList; });
  fails(check(both(noSchema, mapCase([EVENTS({ match: [{ at: '/events', where: {}, at_least: 1 }], absent })])), MAP), /absent and spans need a response schema/);
});

test("the absence and span checks' own failures are reported", () => {
  // access-01 step 3 checks an absence beside a body check; without the body the absence proves nothing.
  fails(check(editJson('access.json', (d) => { delete d.cases[0].steps[2].expect.body; }), MAP), /access-01 step 3: absent needs a positive match or body check beside it/);
  // A positive match beside it counts as well as a body check.
  passes(check(editJson('access.json', (d) => {
    const e = d.cases[0].steps[2].expect;
    delete e.body;
    e.match = [{ at: '', where: { '/code': 'not_found' }, count: 1 }];
  }), MAP));
  fails(check(editJson('events.json', (d) => { d.cases[1].steps[1].expect.spans[0].at = '/nothing'; }), MAP), /events-02 step 2: spans: \/nothing is not an array of the response/);
});

test('a body match count 0 needs a positive match at the same place', () => {
  const zero = { at: '/items', where: { '/label': 'Nobody' }, count: 0 };
  const devices = (match) => addCase([SIGN_IN, step('listDevices', { status: 200, schema: 'DeviceList', match })]);
  failsOnly(check(devices([zero])), /body match count 0 at "\/items" has no positive match beside it/);
  failsOnly(check(devices([zero, { at: '/other', where: { '/label': 'x' }, at_least: 1 }])), /body match count 0 at "\/items"/);
  passes(check(devices([zero, { at: '/items', where: { '/label': 'x' }, at_least: 1 }])));
  passes(check(devices([zero, { at: '/items', where: { '/label': 'x' }, count: 1 }])));
});

test('a stream match count 0 needs a positive match at the same place', () => {
  const zero = { at: '', where: { '/kind': 'message' }, count: 0 };
  const stream = (match) => addCase([SIGN_IN, step('streamEvents', { status: 200, schema: 'EventEnvelope', stream: { match } })]);
  failsOnly(check(stream([zero])), /stream match count 0 at "" has no positive match beside it/);
  passes(check(stream([zero, { at: '', where: { '/kind': 'attempt_status' }, at_least: 1 }])));
});

// ---------------------------------------------------------------------------------------------------------------
// Coverage

test('every operation has a case', () => {
  const base = run(...RA);
  const r = check(editDoc((doc) => {
    doc.paths['/synthetic'] = { get: { operationId: 'getSynthetic', responses: { 200: { description: 'ok' } } } };
  }));
  failsOnly(r, /operation getSynthetic has no conformance case/);
  assert.equal(r.checked, base.checked - 1, 'the coverage line was counted although an operation has no case');
});
