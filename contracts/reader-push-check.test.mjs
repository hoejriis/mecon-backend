// Tests of the Reader API Web Push checks (draft 14): that the shipped cases pass against the reference, that the
// reference's rules hold when asked directly (the endpoint allowlist, the cut text, the opaque Topic, a subscription bound
// to its session, one owner per endpoint, the preferences and their revision), that the extension is compatible (an
// older client against this Backend, this client against an older Backend), that the replayer and the static validator
// handle the `observe` step, and that the validators refuse what they must (a case that is not met, a missing refusal, a
// push that leaks a key or an id, a subscription that outlives its session). The mutation script
// (scripts/mutation-reader-push.mjs) breaks the reference, the validators and the published files one rule at a time and
// requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { PushBackend, allowedEndpoint, isP256Point, fitText, CONTRACT_VERSION, PAYLOAD_MAX, MUTE_MAX, TOPIC_LENGTH, PUSH_OPERATIONS, PUSH_FIELDS } from './reader-push-reference.mjs';
import { validateReaderPush, MIN_CASES } from './validate-reader-push.mjs';
import { replayCase } from './validate-reader-chat-send.mjs';
import { validateReaderCases } from './validate-reader-cases.mjs';

const DIR = 'reader-api/v1';
const doc = parse(readFileSync(`${DIR}/openapi.yaml`, 'utf8'));
const worlds = JSON.parse(readFileSync(`${DIR}/cases/worlds.json`, 'utf8'));
const WORLD = worlds.worlds['web-push'];
const HOSTS = WORLD.push_hosts;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'openapi', components: doc.components });
const schemaValidator = (name) => ajv.compile({ $ref: `openapi#/components/schemas/${name}` });
const valid = (name, body) => { const v = schemaValidator(name); return v(body) || v.errors; };
const EP = 'https://push.example.test/send/a';
const EP2 = 'https://updates.example.test/send/b';
// Real P-256 points, public and test-only, the keys of cases/push.json: each private scalar is SHA-256 of the label
// "mecon-backend public test key: push subscription a" (and "... b") mod n. Anyone can derive them; they guard nothing.
const KEYS = { p256dh: 'BHNjNJgPWxZTziLOOZ0f2tinUnw0cYcR7mIY5-LAAhHwzu08Pd8tdalBcTFF7-YJvL2UprYsK_ALGrYbwOrW0Gk', auth: 'S'.repeat(22) };
const KEYS2 = { p256dh: 'BKB6tuTh-DtgJq9ILu_ildvHJvNIobYU25IltCsKAKQm34LdxKKcHHK4CRA34RYVG6-xxYU57411Gm8hdbHXjqI', auth: 'T'.repeat(22) };

/** A backend with alice (twice) and dora signed in, and the calls a test needs. */
const world = (opts) => {
  const b = new PushBackend(WORLD, opts);
  b.action('sign-in', { client: 'a', user: 'alice' });
  b.action('sign-in', { client: 'a2', user: 'alice' });
  b.action('sign-in', { client: 'd', user: 'dora' });
  const call = (operation, rest = {}, client = 'a') => b.handle(client, { operation, ...rest });
  const subscribe = (endpoint = EP, keys = KEYS, client = 'a', extra = {}) => call('createPushSubscription', { body: { endpoint, keys, ...extra } }, client);
  const list = (client = 'a') => call('listPushSubscriptions', {}, client).body.items;
  const prefs = (body, client = 'a') => call('updatePushPreferences', { body }, client);
  const direct = (text = 'hi (synthetic)', peer = 'bob') => b.action('receive-direct', { identity: 'alice_id', peer, text });
  const channel = (text = 'ops (synthetic)') => b.action('receive-channel', { identity: 'alice_id', channel: 'north_ops', sender_label: 'Bob (synthetic)', text });
  const conv = (peer = 'bob') => [...b.conversations.values()].find((c) => c.user === 'alice' && c.kind === 'contact' && c.targetName === peer && c.identity === 'alice_id')?.id;
  return { b, call, subscribe, list, prefs, direct, channel, conv };
};

test('the shipped push cases pass against the reference and name the document version', () => {
  assert.equal(`mecon-reader-api/${String(doc.info.version).split('.')[0]}`, CONTRACT_VERSION);
  const cases = JSON.parse(readFileSync(`${DIR}/cases/push.json`, 'utf8'));
  assert.equal(cases.contract, CONTRACT_VERSION);
  assert.ok(cases.cases.length >= MIN_CASES);
  const e = console.error; const l = console.log; const out = [];
  console.error = (...a) => out.push(a.join(' ')); console.log = () => {};
  try { assert.equal(validateReaderPush().failures, 0, out.join('\n')); } finally { console.error = e; console.log = l; }
});

test('the endpoint allowlist: https on an allowed host and port 443 only, no user information, no fragment, at most 2048 characters', () => {
  assert.equal(allowedEndpoint('https://push.example.test/send/x', HOSTS), 'https://push.example.test');
  assert.equal(allowedEndpoint('https://push.example.test:443/send/x', HOSTS), 'https://push.example.test');
  for (const bad of ['http://push.example.test/send/x', 'https://push.example.invalid/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.0.0.1/x',
    'https://u@push.example.test/x', 'https://u:p@push.example.test/x', 'https://push.example.test:8443/x', 'https://push.example.test/x#f', 'https://push.example.test.evil.test/x',
    'https://evil.test/?push.example.test', 'https://evilpush.example.test/x', 'https://xupdates.example.test/x', `https://push.example.test/${'a'.repeat(2048)}`, 'not a url', 42]) {
    assert.equal(allowedEndpoint(bad, HOSTS), null, String(bad));
  }
  assert.equal(allowedEndpoint(`https://push.example.test/${'a'.repeat(2048 - 'https://push.example.test/'.length)}`, HOSTS), 'https://push.example.test');
});

test('a text is cut at a character boundary to fit 3000 bytes and marked; a text that fits is whole', () => {
  const base = { v: 1, kind: 'message', conversation_id: 'cnv_x', conversation_kind: 'contact', sender_label: 'Bob', sent_at: '2030-01-01T00:00:00Z' };
  assert.deepEqual(fitText(base, 'short'), { text: 'short', truncated: false });
  for (const long of ['é'.repeat(3000), '😀'.repeat(1500), 'a😀'.repeat(1000), 'ab😀'.repeat(900), `x${'😀'.repeat(1500)}`, 'x'.repeat(5000), `a${'\u0000'.repeat(1200)}`]) {
    const f = fitText(base, long);
    assert.equal(f.truncated, true);
    assert.ok(long.startsWith(f.text));
    assert.ok(!/[\uD800-\uDBFF]$/.test(f.text), 'never half a surrogate pair');
    const size = new TextEncoder().encode(JSON.stringify({ ...base, text: f.text, truncated: true })).length;
    assert.ok(size <= PAYLOAD_MAX, `${size}`);
    // one more character would not fit
    const next = [...long].slice(0, [...f.text].length + 1).join('');
    assert.ok(new TextEncoder().encode(JSON.stringify({ ...base, text: next, truncated: true })).length > PAYLOAD_MAX);
  }
});

test('the limits are the published ones: 3000 bytes of payload, a 32-character Topic, a TTL of at most a day', () => {
  assert.equal(PAYLOAD_MAX, 3000);
  assert.equal(TOPIC_LENGTH, 32);
  const text = doc.components.schemas.PushPayload.description.replace(/\s+/g, ' ');
  assert.ok(text.includes(`at most ${PAYLOAD_MAX} UTF-8 bytes`));
  assert.ok(text.includes(`cut to ${TOPIC_LENGTH} base64url characters`));
  assert.ok(text.includes('A `TTL` of at most 86400 seconds'));
});

test('a direct message is pushed as a PushPayload with the sender label, the text, high urgency and an opaque Topic', () => {
  const w = world();
  assert.equal(w.subscribe().status, 201);
  w.direct('hello (synthetic)');
  const [p] = w.b.observe('pushes');
  const { endpoint, topic, urgency, ttl, bytes, ...payload } = p;
  assert.equal(valid('PushPayload', payload), true);
  assert.deepEqual({ endpoint, kind: p.kind, conversation_id: p.conversation_id, sender_label: p.sender_label, text: p.text, truncated: p.truncated, urgency, ttl },
    { endpoint: EP, kind: 'message', conversation_id: w.conv(), sender_label: 'Bob (synthetic)', text: 'hello (synthetic)', truncated: false, urgency: 'high', ttl: 86400 });
  assert.equal(topic.length, TOPIC_LENGTH);
  assert.ok(!topic.includes(w.conv()));
  assert.ok(bytes <= PAYLOAD_MAX);
  assert.deepEqual(Object.keys(p).sort(), [...PUSH_FIELDS.map((f) => f.slice(1)), 'v', 'sent_at'].sort());
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('the Topic is the same for one user and conversation, different for another conversation and for another user', () => {
  const w = world();
  w.subscribe();
  w.direct('one'); w.direct('two'); w.direct('three', 'cara');
  const [a, b2, c] = w.b.observe('pushes').map((p) => p.topic);
  assert.equal(a, b2);
  assert.notEqual(a, c);
  const conv = [...w.b.conversations.values()].find((x) => x.id === w.conv());
  assert.notEqual(w.b.topic('alice', conv), w.b.topic('dora', conv));
});

test('only the user\'s own live subscriptions are pushed, and never for the user\'s own message', () => {
  const w = world();
  w.subscribe(EP, KEYS, 'a');
  w.subscribe(EP2, KEYS2, 'a2');
  w.subscribe('https://push.example.test/send/dora', KEYS, 'd');
  w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'mine (synthetic)', packet_hash: 'A1B2C3D4E5F60718' });
  assert.equal(w.b.observe('pushes').length, 0);
  w.direct();
  assert.deepEqual(w.b.observe('pushes').map((p) => p.endpoint).sort(), [EP, EP2].sort());
});

test('the preferences: direct on and channels off by default, a mute wins, and the revision moves only on a change', () => {
  const w = world();
  w.subscribe();
  assert.deepEqual(w.call('getPushPreferences').body, { direct: true, channels: false, muted_conversation_ids: [], revision: 0 });
  w.channel();
  assert.equal(w.b.observe('pushes').length, 0);
  assert.equal(w.prefs({ channels: true }).body.revision, 1);
  assert.equal(w.prefs({ channels: true }).body.revision, 1, 'no change, no new revision');
  w.channel();
  assert.equal(w.b.observe('pushes').length, 1);
  w.direct('before');
  assert.equal(w.prefs({ muted_conversation_ids: [w.conv()] }).body.revision, 2);
  w.direct('muted');
  assert.equal(w.b.observe('pushes').filter((p) => p.text === 'muted').length, 0);
  assert.equal(w.prefs({ direct: false, expected_revision: 1 }).body.code, 'revision_conflict');
  assert.equal(w.call('getPushPreferences').body.direct, true);
  assert.equal(w.prefs({ direct: false, expected_revision: 2 }).body.direct, false);
  w.direct('off', 'cara');
  assert.equal(w.b.observe('pushes').filter((p) => p.text === 'off').length, 0);
});

test('a mute list must name the caller\'s own conversations, without repeats, at most 500', () => {
  const w = world();
  w.direct();
  const mine = w.conv();
  w.b.action('sign-in', { client: 'c', user: 'carol' });
  const theirs = w.call('listConversations', {}, 'c').body.items[0].id;
  assert.equal(w.prefs({ muted_conversation_ids: [theirs] }).body.code, 'invalid');
  assert.equal(w.prefs({ muted_conversation_ids: [mine, mine] }).body.code, 'invalid');
  assert.equal(w.prefs({ muted_conversation_ids: Array.from({ length: MUTE_MAX + 1 }, (_, i) => `cnv_${i}`) }).body.code, 'invalid');
  assert.equal(w.prefs({}).body.code, 'invalid');
  assert.equal(w.prefs({ muted_conversation_ids: [mine] }).status, 200);
  assert.equal(w.call('getPushPreferences').body.revision, 1);
});

test('a subscription follows a renewed session and goes with a session that ends, by logout or otherwise', () => {
  const w = world();
  const id = w.subscribe().body.id;
  w.b.action('renew-session', { client: 'a' });
  assert.deepEqual(w.list().map((s) => [s.id, s.current]), [[id, true]]);
  w.b.action('end-session', { client: 'a' });
  assert.equal(w.b.subs.size, 0);
  w.b.action('sign-in', { client: 'a', user: 'alice' });
  w.subscribe();
  assert.equal(w.call('logout').status, 204);
  assert.equal(w.b.subs.size, 0);
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('one endpoint has one owner: the same user replaces the keys, another user takes it over', () => {
  const w = world();
  const first = w.subscribe();
  const again = w.subscribe(EP, KEYS2, 'a2');
  assert.equal(again.status, 200);
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.body.current, true, 'now bound to the asking session');
  w.direct('with the new keys');
  assert.equal(w.b.pushes.at(-1)._keys.auth, KEYS2.auth, 'the push is encrypted for the keys registered last');
  assert.equal(w.list('a').find((s) => s.id === first.body.id).current, false);
  const taken = w.subscribe(EP, KEYS, 'd');
  assert.equal(taken.status, 201);
  assert.notEqual(taken.body.id, first.body.id);
  assert.deepEqual(w.list('a'), []);
  const before = w.b.observe('pushes').length;
  w.direct();
  assert.equal(w.b.observe('pushes').length, before, "dora's browser is not pushed alice's message");
});

test('a refused registration records nothing, and a key that is not current is refused', () => {
  const w = world();
  for (const ep of ['http://push.example.test/x', 'https://evil.test/x', 'https://push.example.test:8443/x']) assert.equal(w.subscribe(ep).body.code, 'push_endpoint_rejected');
  assert.equal(w.subscribe(EP, { p256dh: KEYS.p256dh, auth: 'x' }).body.code, 'invalid');
  assert.equal(w.subscribe(EP, { ...KEYS, extra: 1 }).body.code, 'invalid');
  const kid = w.call('getPushKey').body.key_id;
  w.b.action('rotate-push-key', {});
  assert.notEqual(w.call('getPushKey').body.key_id, kid);
  assert.equal(w.subscribe(EP, KEYS, 'a', { key_id: kid }).body.code, 'invalid');
  assert.equal(w.b.subs.size, 0);
  assert.equal(w.subscribe(EP, KEYS, 'a', { key_id: w.call('getPushKey').body.key_id }).status, 201);
});

test('a p256dh must be an uncompressed P-256 point: the prefix 0x04, coordinates below the prime, on the curve', () => {
  const raw = Buffer.from(KEYS.p256dh, 'base64url');
  const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
  const hex32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
  // (0, y0) is on the curve: y0 is the square root of b (P is 3 mod 4). Written with x = 0 + P it is not canonical.
  const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
  const pow = (b, e, m) => { let r = 1n; b %= m; for (; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m; return r; };
  const y0 = pow(B, (P + 1n) / 4n, P);
  const enc = (...parts) => Buffer.concat(parts).toString('base64url');
  assert.ok(isP256Point(KEYS.p256dh) && isP256Point(KEYS2.p256dh) && isP256Point(enc(Buffer.from([4]), hex32(0n), hex32(y0))));
  const refused = {
    'the prefix 0x05': enc(Buffer.from([5]), raw.subarray(1)),
    'the compressed prefix 0x02 on 65 bytes': enc(Buffer.from([2]), raw.subarray(1)),
    'a point off the curve': enc(raw.subarray(0, 64), Buffer.from([raw[64] ^ 1])),
    'an x coordinate not below the prime': enc(Buffer.from([4]), hex32(P), hex32(y0)),
  };
  for (const [why, p256dh] of Object.entries(refused)) {
    assert.equal(p256dh.length, 87, why);
    assert.equal(valid('PushSubscriptionCreate', { endpoint: EP, keys: { p256dh, auth: KEYS.auth } }), true, `${why}: the pattern lets it through`);
    assert.equal(isP256Point(p256dh), false, why);
    const w = world();
    assert.equal(w.subscribe(EP, { p256dh, auth: KEYS.auth }).body.code, 'invalid', why);
    assert.equal(w.b.subs.size, 0, why);
  }
});

test('answers carry no subscription key; another user\'s subscription is 404; the push service\'s 410 deletes it', () => {
  const w = world();
  const s = w.subscribe().body;
  assert.equal(valid('PushSubscription', s), true);
  assert.ok(!JSON.stringify(w.b.sent).includes(KEYS.auth));
  assert.equal(w.call('deletePushSubscription', { path: { subscription_id: s.id } }, 'd').status, 404);
  assert.equal(w.call('testPushSubscription', { path: { subscription_id: s.id } }, 'd').status, 404);
  w.b.action('push-service-gone', { endpoint: EP });
  w.direct();
  assert.equal(w.b.observe('pushes').length, 0);
  assert.equal(w.b.subs.size, 0);
});

test('a test push goes to one subscription whatever the preferences, and a throttle sends nothing', () => {
  const w = world();
  const s = w.subscribe().body;
  w.prefs({ direct: false, channels: false });
  const r = w.call('testPushSubscription', { path: { subscription_id: s.id } });
  assert.equal(r.status, 202);
  assert.equal(valid('PushTestResult', r.body), true);
  const [p] = w.b.observe('pushes');
  assert.deepEqual([p.kind, p.urgency, p.topic], ['test', 'normal', null]);
  w.b.action('set-switch', { switch: 'push_throttle', value: 'on' });
  const t = w.call('testPushSubscription', { path: { subscription_id: s.id } });
  assert.equal(t.status, 429);
  assert.ok(t.headers['retry-after']);
  assert.equal(w.b.observe('pushes').length, 1);
});

test('compatibility: a draft 13 Backend serves none of it and an older client never sees it', () => {
  const old = world({ push: false });
  assert.equal(old.call('getSession').body.capabilities.web_push, undefined);
  const off = world();
  off.b.action('set-switch', { switch: 'web_push', value: 'off' });
  assert.equal(off.call('getSession').body.capabilities.web_push, 'unavailable');
  for (const op of PUSH_OPERATIONS) assert.equal(off.call(op, { path: { subscription_id: 'x' }, body: { direct: true } }).status, 404, op);
  const s = doc.components.schemas;
  assert.ok(s.Session.properties.capabilities.properties.web_push);
  assert.ok(!(s.Session.properties.capabilities.required ?? []).includes('web_push'));
  const byOp = {};
  for (const item of Object.values(doc.paths)) for (const op of Object.values(item)) byOp[op.operationId] = op;
  for (const op of PUSH_OPERATIONS) assert.ok(byOp[op], op);
  for (const op of ['createPushSubscription', 'deletePushSubscription', 'testPushSubscription', 'updatePushPreferences']) assert.ok(byOp[op].parameters.some((p) => p.$ref?.endsWith('/Csrf')), op);
});

test('the published schemas: a payload is message or test, the auth secret is write-only, the endpoint is bounded', () => {
  const s = doc.components.schemas;
  assert.notEqual(valid('PushPayload', { v: 1, kind: 'message', sent_at: '2030-01-01T00:00:00Z' }), true, 'a message names its conversation and text');
  assert.equal(valid('PushPayload', { v: 1, kind: 'test', sent_at: '2030-01-01T00:00:00Z' }), true);
  const message = { v: 1, kind: 'message', conversation_id: 'cnv_x', conversation_kind: 'contact', sender_label: 'Bob', text: 'hi', truncated: false, sent_at: '2030-01-01T00:00:00Z' };
  assert.equal(valid('PushPayload', message), true);
  for (const k of ['conversation_id', 'conversation_kind', 'sender_label', 'text', 'truncated']) { const { [k]: _, ...rest } = message; assert.notEqual(valid('PushPayload', rest), true, k); }
  assert.notEqual(valid('PushPayload', { ...message, identity_id: 'idn_x' }), true, 'nothing beyond the listed members');
  assert.notEqual(valid('PushPayload', { v: 1, kind: 'test', sent_at: '2030-01-01T00:00:00Z', text: 'x' }), true);
  assert.equal(s.PushSubscriptionCreate.properties.keys.properties.auth.writeOnly, true);
  assert.equal(s.PushSubscriptionCreate.properties.endpoint.maxLength, 2048);
  assert.ok(!('keys' in s.PushSubscription.properties) && !('endpoint' in s.PushSubscription.properties));
  assert.equal(s.PushPreferences.properties.muted_conversation_ids.maxItems, MUTE_MAX);
});

test('the invariants catch a push that leaks a key, a Topic that is an id, an oversize push, a subscription that outlives its session or is off the allowlist', () => {
  const leak = world(); leak.subscribe(); leak.direct();
  leak.b.pushes[0].text = KEYS.auth;
  assert.ok(leak.b.invariantErrors().includes('a push carries a subscription key'));
  const topic = world(); topic.subscribe(); topic.direct();
  topic.b.pushes[0].topic = topic.conv();
  assert.ok(topic.b.invariantErrors().includes('a Topic that is not opaque'));
  const big = world(); big.subscribe(); big.direct();
  big.b.pushes[0].bytes = PAYLOAD_MAX + 1;
  assert.ok(big.b.invariantErrors().some((m) => m.startsWith('a push of')));
  const stray = world(); stray.subscribe(); stray.direct();
  stray.b.pushes[0].conversation_id = 'cnv_other';
  assert.ok(stray.b.invariantErrors().includes('a push for a conversation its user cannot read'));
  const orphan = world(); orphan.subscribe();
  orphan.b.sid.delete('a');
  assert.ok(orphan.b.invariantErrors().some((m) => m.startsWith('a subscription outlives its session')));
  const off = world(); off.subscribe();
  [...off.b.subs.values()][0].endpoint = 'https://evil.test/x';
  assert.ok(off.b.invariantErrors().some((m) => m.startsWith('a subscription to an endpoint')));
  const answer = world(); answer.subscribe();
  answer.b.sent.push(JSON.stringify({ oops: KEYS.auth }));
  assert.ok(answer.b.invariantErrors().includes('a subscription auth secret appears in an answer'));
});

test('the direct message case pins what a push carries', () => {
  const c = JSON.parse(readFileSync(`${DIR}/cases/push.json`, 'utf8')).cases.find((x) => x.title === 'A new direct message is pushed with its sender label and text');
  const where = c.steps.at(-1).expect.match[0].where;
  for (const k of ['/conversation_id', '/sender_label', '/text', '/truncated', '/urgency', '/ttl']) assert.ok(k in where, k);
});

test('the replayer checks an observe step: count and match', () => {
  const c = { id: 'x-01', title: 't', world: 'web-push', steps: [
    { action: 'sign-in', args: { client: 'a', user: 'alice' } },
    { as: 'a', request: { operation: 'createPushSubscription', body: { endpoint: EP, keys: KEYS } }, expect: { status: 201, schema: 'PushSubscription' } },
    { action: 'receive-direct', args: { identity: 'alice_id', peer: 'bob', text: 'x' } },
    { observe: 'pushes', expect: { count: 1, match: [{ at: '', where: { '/text': 'x' }, count: 1 }] } }] };
  const run = (cc) => replayCase(cc, WORLD, schemaValidator, (w) => new PushBackend(w), 'inv').errors;
  assert.deepEqual(run(c), []);
  const wrongCount = structuredClone(c); wrongCount.steps[3].expect.count = 2;
  assert.ok(run(wrongCount).some((m) => m.includes('observed, expected 2')));
  const wrongMatch = structuredClone(c); wrongMatch.steps[3].expect.match[0].where['/text'] = 'y';
  assert.ok(run(wrongMatch).some((m) => m.includes('match')));
  const atLeast = structuredClone(c); atLeast.steps[3].expect = { match: [{ at: '', where: { '/kind': 'message' }, at_least: 2 }] };
  assert.ok(run(atLeast).some((m) => m.includes('at least 2')));
});

// ---- the validators refuse what they must, on a copy of the published files
const withCopy = (edit, which = 'push') => {
  const dir = mkdtempSync(join(tmpdir(), 'rp-'));
  const messages = [];
  const e = console.error;
  const l = console.log;
  try {
    cpSync(DIR, dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    console.log = () => {};
    return { ...(which === 'push' ? validateReaderPush(dir) : validateReaderCases(dir)), messages };
  } finally { console.error = e; console.log = l; rmSync(dir, { recursive: true, force: true }); }
};
const editCase = (title, fn) => (rd, wr) => { const f = rd('cases/push.json'); fn(f.cases.find((c) => c.title === title)); wr('cases/push.json', f); };
const dropCases = (pred) => (rd, wr) => { const f = rd('cases/push.json'); f.cases = f.cases.filter((c) => !pred(JSON.stringify(c))); wr('cases/push.json', f); };

test('both validators pass the untouched copy', () => {
  const p = withCopy(() => {});
  assert.equal(p.failures, 0, p.messages.join('\n'));
  const s = withCopy(() => {}, 'static');
  assert.equal(s.failures, 0, s.messages.join('\n'));
});

test('the push validator fails a case whose observation is not met', () => {
  const r = withCopy(editCase('A new direct message is pushed with its sender label and text', (c) => { c.steps.at(-1).expect.count = 2; }));
  assert.ok(r.messages.some((m) => m.includes('observed, expected 2')), r.messages.slice(0, 3).join('|'));
});

test('the push validator fails when a refusal, an action, a switch or an observed field goes untested', () => {
  assert.ok(withCopy(dropCases((s) => s.includes('push_endpoint_rejected'))).messages.some((m) => m.includes('refusal push_endpoint_rejected')));
  assert.ok(withCopy(dropCases((s) => s.includes('renew-session'))).messages.some((m) => m.includes('action renew-session')));
  assert.ok(withCopy(dropCases((s) => s.includes('push_throttle'))).messages.some((m) => m.includes('switch push_throttle')));
  assert.ok(withCopy(dropCases((s) => s.includes('"/topic"'))).messages.some((m) => m.includes('push field /topic')));
  assert.ok(withCopy(dropCases((s) => s.includes('"logout"'))).messages.some((m) => m.includes('exercises logout')));
  assert.ok(withCopy(dropCases((s) => s.includes('"origin":"foreign"'))).messages.some((m) => m.includes('origin:foreign')));
});

test('the push validator fails when the declared push fields and the reference disagree', () => {
  const r = withCopy((rd, wr) => { const w = rd('cases/worlds.json'); w.observables.pushes.fields.pop(); wr('cases/worlds.json', w); });
  assert.ok(r.messages.some((m) => m.includes('declares the push fields')));
});

test('the static validator checks an observe step: a known observable, offered by the world, matched on declared fields', () => {
  const unknown = withCopy(editCase('A new direct message is pushed with its sender label and text', (c) => { c.steps.at(-1).observe = 'telegrams'; }), 'static');
  assert.ok(unknown.messages.some((m) => m.includes('unknown observable telegrams')), unknown.messages.slice(0, 3).join('|'));
  const notOffered = withCopy(editCase('A new direct message is pushed with its sender label and text', (c) => { c.world = 'chat-send'; }), 'static');
  assert.ok(notOffered.messages.some((m) => m.includes('does not offer the observable pushes')));
  const field = withCopy(editCase('A new direct message is pushed with its sender label and text', (c) => { c.steps.at(-1).expect.match[0].where['/endpoint_keys'] = 'x'; }), 'static');
  assert.ok(field.messages.some((m) => m.includes('/endpoint_keys is not a field')));
  const where = withCopy(editCase('A new direct message is pushed with its sender label and text', (c) => { c.steps.at(-1).expect.match[0].at = '/items'; }), 'static');
  assert.ok(where.messages.some((m) => m.includes('on the list itself')));
  const zero = withCopy(editCase('The Topic reveals no conversation id', (c) => { const s = c.steps.at(-1); s.expect = { match: [s.expect.match[0]] }; }), 'static');
  assert.ok(zero.messages.some((m) => m.includes('no positive count or match')));
  const before = withCopy(editCase('The Topic reveals no conversation id', (c) => { const i = c.steps.findIndex((s) => s.capture?.cv); c.steps.splice(i, 1); }), 'static');
  assert.ok(before.messages.some((m) => m.includes('before it is captured')));
});
