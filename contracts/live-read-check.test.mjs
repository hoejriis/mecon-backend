// Tests of live-read-check.mjs against a made-up Backend (a stand-in for `fetch`): it only reads, it reports an answer that
// breaks the contract, and it never prints a value of one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { check, safeBase } from './live-read-check.mjs';

const fixture = (f) => JSON.parse(readFileSync(`reader-api/v1/fixtures/${f}.json`, 'utf8'));
const SECRET = 'a-value-that-must-not-be-shown';
const API = '/api/reader/v1';
const good = () => ({
  [`${API}/health`]: [200, fixture('health')],
  [`${API}/session`]: [200, fixture('session-device-user')],
  [`${API}/devices`]: [200, fixture('devices-one')],
  [`${API}/conversations`]: [200, fixture('conversations-merged-pair')],
  [`${API}/conversations/conv_demo_0001`]: [200, fixture('conversation-one')],
  [`${API}/channels`]: [200, fixture('channels-list')],
  [`${API}/leases/keys`]: [200, fixture('lease-keys')],
});

/** Runs the check; a path the Backend does not list answers 404, and a request without the cookie 401 on /session. */
const run = async (answers) => {
  const requests = [];
  const rows = await check({
    base: 'https://reader.example.test', cookie: `session=${SECRET}`,
    fetch: async (url, init) => {
      requests.push([url.pathname, init, url.searchParams]);
      const unsigned = url.pathname === `${API}/session` && !init.headers.Cookie;
      const [status, body] = unsigned ? [401, fixture('error-401')] : answers[url.pathname] ?? [404, fixture('error-404-conversation')];
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  });
  return { rows, requests, of: (op, note = '') => rows.find((r) => r.operation === op && r.note === note)?.faults };
};

test('answers that fit the contract are reported without a fault', async () => {
  const { of } = await run(good());
  for (const op of ['getHealth', 'getSession', 'listDevices', 'listConversations', 'getConversation', 'listChannels', 'listLeaseKeys']) {
    assert.deepEqual(of(op), [], op);
  }
  assert.deepEqual(of('getSession', 'without a session'), []);
  assert.deepEqual(of('getConversation', 'an unknown id'), []);
});

test('every request is a GET without a body', async () => {
  const { requests } = await run(good());
  assert.ok(requests.length > 10);
  for (const [path, init] of requests) assert.ok((init.method ?? 'GET') === 'GET' && init.body === undefined, path);
});

test('the observation reads name their scope, and are left out when the session does not report the area', async () => {
  const OBS = '/api/observations/v1/authorized';
  const session = fixture('session-device-user');
  const observations = (f) => JSON.parse(readFileSync(`observations/v1/fixtures/${f}.json`, 'utf8'));
  const { of, requests } = await run({
    ...good(), [`${API}/session`]: [200, { ...session, capabilities: { ...session.capabilities, observations: 'available' } }],
    [`${OBS}/observers`]: [200, observations('observers-multi')], [`${OBS}/snapshot`]: [200, observations('snapshot-single')],
  });
  assert.deepEqual([of('listObservers'), of('getObservationSnapshot')], [[], []]);
  assert.deepEqual(requests.filter(([path]) => path.startsWith(OBS)).map(([, , q]) => q.get('scope')), ['self', 'self']);
  assert.equal((await run(good())).of('listObservers'), undefined);
});

test('a missing member and a wrong type are named by place and rule, never by value', async () => {
  const answers = good();
  const list = fixture('conversations-merged-pair');
  const { title, ...rest } = list.items[0];
  list.items = [{ ...rest, title, unread_count: SECRET }, { ...rest, title, unread_count: SECRET }, rest, { ...rest, title, surprise: SECRET }];
  answers[`${API}/conversations`] = [200, list];
  const { rows, of } = await run(answers);
  const found = of('listConversations');
  assert.equal(found.filter((f) => f === '/items/*/unread_count type').length, 1, String(found));
  assert.ok(found.includes('/items/* required title'), String(found));
  assert.ok(!JSON.stringify(rows).includes(SECRET));
});

test('a status the contract does not declare, a wrong status and a body that is not JSON are faults', async () => {
  const { of } = await run({ ...good(), [`${API}/devices`]: [500, {}], [`${API}/channels`]: [200, '<html>'], [`${API}/push/key`]: [200, fixture('push-key')] });
  assert.deepEqual(of('listDevices'), ['the contract does not declare this status']);
  assert.deepEqual(of('listChannels'), ['the body is not JSON']);
  assert.ok(of('getPushKey', 'web_push: not reported').includes('the contract answers 404 here'));
});

test('without a session it stops after the session read', async () => {
  const { rows } = await run({ ...good(), [`${API}/session`]: [401, fixture('error-401')] });
  assert.equal(rows.at(-1).operation, 'getSession');
  assert.equal(rows.length, 3);
});

test('the cookie goes only over https or to this machine', async () => {
  for (const base of ['https://reader.example.test', 'http://127.0.0.1:8787', 'http://localhost:8787']) assert.ok(safeBase(base), base);
  for (const base of ['http://reader.example.test', 'http://localhost.example.test', 'ftp://localhost', 'reader.example.test', '']) assert.ok(!safeBase(base), base);
  await assert.rejects(check({ base: 'http://reader.example.test', cookie: SECRET, fetch: () => assert.fail('a request was sent') }), /not https/);
});

test('a key that is data is printed as *', async () => {
  const session = fixture('session-device-user');
  const { rows, of } = await run({ ...good(), [`${API}/session`]: [200, { ...session, capabilities: { ...session.capabilities, [SECRET]: 7 } }] });
  assert.ok(!JSON.stringify(rows).includes(SECRET), String(of('getSession')));
});
