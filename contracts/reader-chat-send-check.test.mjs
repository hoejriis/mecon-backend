// Tests of the Reader API chat send extension checks (draft 12): that the shipped cases pass against the reference, that
// the reference's rules hold when asked directly (byte counting, the budget arithmetic, the scope order, each refusal,
// the key shared by a send and a local report), that the extension is compatible (an older client against this Backend,
// this client against an older Backend, the existing schemas unchanged but for optional members), and that the validator
// refuses what it must (an expectation that is not met, a duplicate transmission, a duplicate message). The mutation
// script (scripts/mutation-reader-chat-send.mjs) breaks the reference, the validator and the published files one rule at
// a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createHash } from 'node:crypto';
import { ChatBackend, packetHash, PAYLOAD_TYPE_TRACE, textBytes, budgetFor, scopesFor, REFUSALS, SEND_AUTHORIZATIONS, CONTRACT_VERSION } from './reader-chat-send-reference.mjs';
import { validateReaderChatSend, replayCase, GROUPS, MIN_CASES } from './validate-reader-chat-send.mjs';
import { validateReaderCases } from './validate-reader-cases.mjs';
import { validateReaderCore, SHARED } from './validate-reader-core.mjs';

const DIR = 'reader-api/v1';
const doc = parse(readFileSync(`${DIR}/openapi.yaml`, 'utf8'));
const worlds = JSON.parse(readFileSync(`${DIR}/cases/worlds.json`, 'utf8'));
const WORLD = worlds.worlds['chat-send'];
const caseFile = (g) => JSON.parse(readFileSync(`${DIR}/cases/${g}.json`, 'utf8'));
const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'openapi', components: doc.components });
const schemaValidator = (name) => ajv.compile({ $ref: `openapi#/components/schemas/${name}` });

/** A backend with alice signed in, and the ids a request needs. */
const world = (opts) => {
  const b = new ChatBackend(WORLD, opts);
  b.action('sign-in', { client: 'a', user: 'alice' });
  const call = (operation, rest = {}) => b.handle('a', { operation, ...rest });
  const idn = (n) => call('listIdentities').body.items.find((i) => i.display_name === WORLD.identities[n].display_name)?.id;
  const bob = call('listContacts').body.items.find((c) => c.display_name === 'Bob (synthetic)').id;
  const ops = call('listChannels').body.items.find((c) => c.name === 'Ops (synthetic)').id;
  const send = (att, text, o = {}) => call('createSendAttempt', {
    headers: { 'Idempotency-Key': att },
    body: { client_draft_id: `drf_${att}`, client_attempt_id: att, identity_id: o.identity ?? idn('alice_id'), target: o.channel ? { kind: 'channel', id: ops } : { kind: 'contact', id: bob }, content: { kind: 'text', text }, ...(o.scope ? { scope_id: o.scope } : {}) },
  });
  const report = (att, text, o = {}) => call('reportLocalSend', {
    headers: { 'Idempotency-Key': att },
    body: { client_draft_id: `drf_${att}`, client_attempt_id: att, identity_id: o.identity ?? idn('alice_id'), target: { kind: 'contact', id: bob }, content: { kind: 'text', text }, local_path: o.path ?? 'ble', status: o.status ?? 'transmitted', sent_at: o.sentAt ?? '2030-01-01T00:00:00Z', ...(o.phash ? { packet_hash: o.phash } : {}) },
  });
  const options = (o = {}) => call('getSendOptions', { query: { identity_id: o.identity ?? idn('alice_id'), target_kind: o.channel ? 'channel' : 'contact', target_id: o.channel ? ops : bob, ...(o.scope ? { scope_id: o.scope } : {}) } });
  const history = (kind = 'contact') => {
    const c = call('listConversations').body.items.find((x) => x.target.kind === kind && x.identity_id === idn('alice_id'));
    return c ? call('listMessages', { path: { conversation_id: c.id } }).body.items : [];
  };
  return { b, call, idn, bob, ops, send, report, options, history };
};

test('the shipped chat send cases all pass against the reference, and there are enough of them', () => {
  const r = quiet(() => validateReaderChatSend());
  assert.equal(r.failures, 0);
  assert.ok(r.checked >= MIN_CASES);
  const n = GROUPS.reduce((k, g) => k + caseFile(g).cases.length, 0);
  assert.ok(n >= MIN_CASES, `${n} cases`);
});

test('the Reader API cases and the shared schemas of reader-core validate statically', () => {
  assert.equal(quiet(() => validateReaderCases()).failures, 0);
  assert.equal(quiet(() => validateReaderCore()).failures, 0);
});

test('the report schemas of draft 27 are shared with reader-core, and its copies equal the Reader API\'s', () => {
  const core = parse(readFileSync('reader-core/v1/openapi.yaml', 'utf8'));
  for (const n of ['ReportReason', 'ReportRequest', 'Report']) {
    assert.ok(SHARED.includes(n), `${n} is shared`);
    assert.deepEqual(core.components.schemas[n], doc.components.schemas[n], n);
  }
  assert.ok(core.paths['/reader/reports/create'].post.operationId === 'createReport');
  assert.ok(doc.paths['/reports'].post.operationId === 'createReport');
});

test('every case file names the document version, ids are unique and carry their group', () => {
  assert.equal(`mecon-reader-api/${String(doc.info.version).split('.')[0]}`, CONTRACT_VERSION);
  const ids = new Set();
  for (const g of GROUPS) {
    const f = caseFile(g);
    assert.equal(f.contract, CONTRACT_VERSION);
    assert.equal(f.group, g);
    for (const c of f.cases) { assert.ok(c.id.startsWith(`${g}-`)); assert.ok(!ids.has(c.id)); ids.add(c.id); assert.ok(worlds.worlds[c.world]); }
  }
  assert.deepEqual(readdirSync(`${DIR}/cases`).filter((f) => !['worlds.json', 'cases.schema.json', 'README.md'].includes(f)).map((f) => f.replace('.json', '')).sort(), ['compat', 'devices', 'events', 'history', 'identities', 'budget', 'leases', 'messaging', 'paths', 'relay', 'scope', 'send', 'session', 'contacts', 'channels', 'push', 'offers', 'native', 'unread', 'packethash', 'reports', 'nativepush', 'diagnostics'].sort());
});

// ---- bytes, budget, scopes
test('text is counted in UTF-8 bytes', () => {
  assert.equal(textBytes('a'), 1);
  assert.equal(textBytes('é'), 2);
  assert.equal(textBytes('€'), 3);
  assert.equal(textBytes('😀'), 4);
  assert.equal(textBytes('é'.repeat(47)), 94);
});

test('a held attempt is answered before anything that changed since: sending off, the identity or the target gone', () => {
  const w = world();
  const sent = w.send('att_1', 'x');
  assert.equal(sent.status, 201);
  const ident = w.idn('alice_id');
  const again = () => w.send('att_1', 'x', { identity: ident });
  const same = (r) => assert.deepEqual([r.status, r.body.id], [200, sent.body.id]);
  w.b.action('set-switch', { switch: 'sending', value: 'off' });
  same(again());
  assert.equal(w.send('att_1', 'changed', { identity: ident }).body.code, 'conflict');
  assert.equal(w.send('att_2', 'x', { identity: ident }).body.code, 'sending_disabled');
  w.b.action('set-switch', { switch: 'sending', value: 'on' });
  const alice = w.b.user('alice');
  const before = alice.identities;
  alice.identities = before.filter((n) => n !== 'alice_id');
  try {
    same(again());
    assert.equal(w.send('att_2', 'x', { identity: ident }).status, 404);
  } finally { alice.identities = before; }
  assert.equal(w.b.radio.length, 1); // nothing was transmitted again
});

test('a budget is the native payload less its three overheads, for every identity, kind and scope of the world', () => {
  let n = 0;
  for (const ident of Object.values(WORLD.identities)) {
    for (const kind of ['contact', 'channel']) {
      for (const sc of scopesFor(WORLD, kind, 'north')) {
        const b = budgetFor(WORLD, ident, kind, sc);
        assert.equal(b.max_bytes, b.native_payload_bytes - b.overhead.sender_label_bytes - b.overhead.scope_bytes - b.overhead.framing_bytes);
        assert.equal(b.overhead.sender_label_bytes, kind === 'channel' ? textBytes(ident.sender_label) + WORLD.radio.label_separator_bytes : 0);
        assert.equal(b.overhead.scope_bytes, sc.scope_bytes);
        assert.equal(b.overhead.framing_bytes, WORLD.radio.framing_bytes);
        assert.equal(b.unit, 'bytes');
        assert.equal(b.encoding, 'utf-8');
        n++;
      }
    }
  }
  assert.equal(n, Object.keys(WORLD.identities).length * 2 * 2);
  const a = WORLD.identities.alice_id;
  const by = (kind, name) => budgetFor(WORLD, a, kind, scopesFor(WORLD, kind, 'north').find((s) => s.name === name)).max_bytes;
  assert.deepEqual([by('contact', 'local'), by('contact', 'regional'), by('channel', 'regional'), by('channel', 'wide')], [94, 92, 85, 89]);
});

test('scopes are offered narrowest first, exactly one is the default and it is the fleet configured one or the narrowest', () => {
  for (const kind of ['contact', 'channel']) {
    const s = scopesFor(WORLD, kind, 'north');
    assert.ok(s.length >= 2);
    assert.equal(s.filter((x) => x.default).length, 1);
    assert.equal(s.findIndex((x) => x.default), kind === 'channel' ? 1 : 0); // the north fleet configures the wide scope for channels
    assert.equal(scopesFor(WORLD, kind, 'south').findIndex((x) => x.default), 0); // a fleet with none: the narrowest
    assert.deepEqual(s.map((x) => x.breadth), [...s.map((x) => x.breadth)].sort((x, y) => x - y));
  }
  assert.deepEqual(scopesFor(WORLD, 'contact').map((x) => x.name), ['local', 'regional']);
  assert.deepEqual(scopesFor(WORLD, 'channel', 'north').map((x) => x.name), ['regional', 'wide']);
});

test('the options answer states the budget the send is held to, for the default and for a named scope', () => {
  const w = world();
  const o = w.options();
  assert.equal(o.status, 200);
  assert.ok(schemaValidator('SendOptions')(o.body));
  assert.equal(o.body.budget.max_bytes, 94);
  assert.equal(o.body.scopes.length, 2);
  const regional = o.body.scopes.find((s) => s.label === 'Regional (synthetic)');
  const r = w.options({ scope: regional.id });
  assert.equal(r.body.budget.max_bytes, 92);
  assert.equal(r.body.scope_id, regional.id);
  assert.equal(w.options({ channel: true }).body.budget.max_bytes, 89);
  assert.equal(w.options({ channel: true, identity: w.idn('alice_alt') }).body.budget.max_bytes, 85);
  assert.equal(w.options({ scope: 'scp_unknown_synthetic' }).status, 422);
  assert.equal(w.options({ scope: 'scp_unknown_synthetic' }).body.code, 'scope_not_available');
  assert.equal(w.call('getSendOptions', { query: { identity_id: w.idn('alice_id'), target_kind: 'rooms', target_id: w.bob } }).status, 422);
  assert.equal(w.call('getSendOptions', { query: { identity_id: w.idn('alice_id'), target_kind: 'contact' } }).status, 422);
  assert.equal(w.options({ identity: 'idn_unknown_synthetic' }).status, 404);
  assert.equal(w.options({ identity: 'idn_unknown_synthetic' }).body.code, 'not_found');
});

test('the options for an identity that may not send state why and offer nothing', () => {
  const w = world();
  for (const [name, reason] of [['alice_rx', 'identity_receive_only'], ['alice_nodev', 'identity_device_absent']]) {
    const o = w.options({ identity: w.idn(name) });
    assert.equal(o.status, 200);
    assert.ok(schemaValidator('SendOptions')(o.body));
    assert.equal(o.body.budget, null);
    assert.equal(o.body.scope_id, null);
    assert.deepEqual(o.body.scopes, []);
    assert.deepEqual(o.body.paths.backend, { state: 'unavailable', reason });
    assert.deepEqual(o.body.paths.direct, { state: 'not_permitted', device_id: null, reason });
  }
  const ok = world().options().body.paths;
  assert.equal(ok.backend.state, 'available');
  assert.equal(ok.direct.state, 'permitted');
  assert.ok(ok.direct.device_id);
});

// ---- the packet hash of a received packet (draft 26)
const VECTORS = JSON.parse(readFileSync(`${DIR}/packet-hash-vectors.json`, 'utf8'));
const hexBytes = (h) => Buffer.from(h, 'hex');
/** The computation written out a second way, from one hex string of the hashed bytes. */
const viaHex = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex').slice(0, 16).toUpperCase();

test('every golden vector is reproduced from its bytes, written out independently', () => {
  assert.equal(VECTORS.contract, CONTRACT_VERSION);
  assert.ok(VECTORS.vectors.length >= 3);
  for (const v of VECTORS.vectors) {
    const hashed = v.payload_type.toString(16).padStart(2, '0') + (v.payload_type === 9 ? v.path_len.toString(16).padStart(2, '0') : '') + v.payload_hex;
    assert.equal(packetHash(v.payload_type, hexBytes(v.payload_hex), v.path_len), v.packet_hash, v.id);
    assert.equal(viaHex(hashed), v.packet_hash, v.id);
    assert.match(v.packet_hash, /^[0-9A-F]{16}$/);
  }
  assert.equal(new Set(VECTORS.vectors.map((v) => v.packet_hash)).size, VECTORS.vectors.length);
});

test('the payload type enters the hash and the path length only for a TRACE packet', () => {
  const payload = hexBytes('0102030405060708090a0b0c0d0e0f10');
  assert.notEqual(packetHash(2, payload), packetHash(5, payload));
  assert.equal(packetHash(5, payload), packetHash(5, payload, 7), 'a path length given for a type other than TRACE is ignored');
  assert.equal(PAYLOAD_TYPE_TRACE, 9);
  assert.notEqual(packetHash(9, payload, 3), packetHash(9, payload, 4));
  assert.notEqual(packetHash(9, payload, 3), packetHash(9, hexBytes('0102'), 3));
  assert.throws(() => packetHash(9, payload), RangeError, 'a TRACE packet needs its path length');
  assert.throws(() => packetHash(16, payload), RangeError);
  assert.throws(() => packetHash(5, '0102'), TypeError);
});

// ---- the refusals
test('a text at the budget is accepted and one byte more is refused with the budget, a non-retryable code and nothing recorded', () => {
  const w = world();
  assert.equal(w.send('att_1', 'x'.repeat(94)).status, 201);
  const r = w.send('att_2', 'y'.repeat(95));
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'over_budget');
  assert.equal(r.body.retryable, false);
  assert.equal(r.body.used_bytes, 95);
  assert.equal(r.body.budget.max_bytes, 94);
  assert.ok(schemaValidator('SendRefusal')(r.body));
  assert.equal(w.history().filter((m) => m.content.text.startsWith('y')).length, 0);
  assert.equal(w.b.radio.length, 1);
  // a repeat of the refused request gets the same answer, and records nothing
  assert.deepEqual(w.send('att_2', 'y'.repeat(95)), r);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: 'att_2' } }).status, 404);
});

test('bytes count, not characters: 47 two-byte characters fit, 48 do not, and an emoji is four bytes', () => {
  const w = world();
  assert.equal(w.send('att_1', 'é'.repeat(47)).status, 201);
  const r = w.send('att_2', 'é'.repeat(48));
  assert.equal(r.status, 422);
  assert.equal(r.body.used_bytes, 96);
  assert.equal(w.send('att_3', '😀'.repeat(24)).status, 422);
  assert.equal(w.send('att_4', '😀'.repeat(23)).status, 201);
});

test('the overhead of a channel send is the sender label and its separator, so another identity has another limit', () => {
  const w = world();
  assert.equal(w.send('att_1', 'c'.repeat(89), { channel: true }).status, 201);
  assert.equal(w.send('att_2', 'c'.repeat(90), { channel: true }).status, 422);
  assert.equal(w.send('att_3', 'c'.repeat(85), { channel: true, identity: w.idn('alice_alt') }).status, 201);
  assert.equal(w.send('att_4', 'c'.repeat(86), { channel: true, identity: w.idn('alice_alt') }).status, 422);
});

test('a scope that cannot carry the send is refused, a wider one is used only when named, and the default is echoed', () => {
  const w = world();
  const contact = w.options().body.scopes;
  const chan = w.options({ channel: true }).body.scopes;
  const local = contact.find((s) => s.label === 'Local (synthetic)').id;
  const wide = chan.find((s) => s.label === 'Wide (synthetic)').id;
  const refusedLocal = w.send('att_1', 'n', { channel: true, scope: local });
  assert.equal(refusedLocal.status, 422);
  assert.equal(refusedLocal.body.code, 'scope_not_available');
  assert.equal(w.history('channel').filter((m) => m.content.text === 'n').length, 0);
  assert.equal(w.send('att_2', 'n', { scope: wide }).body.code, 'scope_not_available');
  assert.equal(w.send('att_3', 'n').body.scope_id, contact.find((s) => s.default).id);
  assert.equal(w.send('att_4', 'n', { channel: true, scope: wide }).body.scope_id, wide);
  assert.equal(w.send('att_5', 'n', { channel: true }).body.scope_id, chan.find((s) => s.default).id);
  // 86 bytes fit the fleet's default (wide) scope, and not the narrower regional one when it is named
  const regional = chan.find((s) => s.label === 'Regional (synthetic)').id;
  assert.equal(w.send('att_6', 'z'.repeat(86), { channel: true, scope: regional }).status, 422);
  assert.equal(w.send('att_7', 'z'.repeat(86), { channel: true }).status, 201);
  assert.equal(w.send('att_8', 'z'.repeat(90), { channel: true, scope: wide }).status, 422);
});

test('identities: one is primary, only authorized identities send, and the refusal names why and never substitutes', () => {
  const w = world();
  const items = w.call('listIdentities').body.items;
  assert.equal(items.filter((i) => i.primary).length, 1);
  assert.equal(items.find((i) => i.primary).display_name, 'Alice (synthetic)');
  for (const i of items) assert.equal(i.can_send, i.send_authorization === 'authorized');
  assert.deepEqual([...new Set(items.map((i) => i.send_authorization))].sort(), [...SEND_AUTHORIZATIONS].sort());
  const rx = w.send('att_1', 'rx', { identity: w.idn('alice_rx') });
  assert.deepEqual([rx.status, rx.body.code, rx.body.retryable], [403, 'identity_receive_only', false]);
  const nd = w.send('att_2', 'nd', { identity: w.idn('alice_nodev') });
  assert.deepEqual([nd.status, nd.body.code], [403, 'identity_device_absent']);
  const alt = w.send('att_3', 'alt', { identity: w.idn('alice_alt') });
  assert.equal(alt.status, 201);
  assert.equal(alt.body.identity_id, w.idn('alice_alt'));
  assert.notEqual(alt.body.identity_id, w.idn('alice_id'));
  assert.equal(w.b.radio.length, 1);
  assert.equal(w.history().filter((m) => ['rx', 'nd'].includes(m.content.text)).length, 0);
  // another user's identity is a 404, never a 403 and never a substitute
  w.b.action('sign-in', { client: 'c', user: 'carol' });
  const pub = w.b.handle('c', { operation: 'listChannels' }).body.items.find((c) => c.name === 'Public (synthetic)').id;
  const stolen = w.b.handle('c', { operation: 'createSendAttempt', headers: { 'Idempotency-Key': 'att_9' }, body: { client_draft_id: 'd', client_attempt_id: 'att_9', identity_id: w.idn('alice_id'), target: { kind: 'channel', id: pub }, content: { kind: 'text', text: 'x' } } });
  assert.deepEqual([stolen.status, stolen.body.code], [404, 'not_found']);
  assert.equal(w.b.radio.length, 1);
});

test('refusals of a send are checked in order: validation, key, visibility, sending switch, authorization, scope, budget', () => {
  const w = world();
  assert.equal(w.send('att_1', '').status, 422);
  w.b.action('set-switch', { switch: 'sending', value: 'off' });
  const off = w.send('att_2', 'x', { identity: w.idn('alice_rx') });
  assert.deepEqual([off.status, off.body.code], [403, 'sending_disabled']);
  w.b.action('set-switch', { switch: 'sending', value: 'on' });
  const key = world();
  assert.equal(key.send('att_1', 'one').status, 201);
  const changed = key.send('att_1', 'two');
  assert.deepEqual([changed.status, changed.body.code], [409, 'conflict']);
  assert.equal(key.send('att_1', 'one').status, 200);
  assert.equal(key.b.radio.length, 1);
  const header = key.call('createSendAttempt', { headers: { 'Idempotency-Key': 'other' }, body: { client_draft_id: 'd', client_attempt_id: 'att_5', identity_id: key.idn('alice_id'), target: { kind: 'contact', id: key.bob }, content: { kind: 'text', text: 'x' } } });
  assert.equal(header.status, 422);
});

test('the request body is strict: an unknown member, a missing identity and a non-text content are refused', () => {
  const w = world();
  const base = { client_draft_id: 'd', client_attempt_id: 'att_1', identity_id: w.idn('alice_id'), target: { kind: 'contact', id: w.bob }, content: { kind: 'text', text: 'x' } };
  const post = (body) => w.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_1' }, body });
  assert.equal(post({ ...base, route_hint: 'x' }).status, 422);
  assert.equal(post({ ...base, identity_id: undefined }).status, 422);
  assert.equal(post({ ...base, content: { kind: 'location', text: '1,2' } }).status, 422);
  assert.equal(post({ ...base, content: { kind: 'text', text: 'x', extra: 1 } }).status, 422);
  assert.equal(post({ ...base, scope_id: '' }).status, 422);
  assert.equal(post(base).status, 201);
});

// ---- paths and reconciliation
test('a report is a record: one history message, nothing transmitted, an idempotent repeat and a conflict on a changed body', () => {
  const w = world();
  const r = w.report('att_1', 'local one');
  assert.equal(r.status, 201);
  assert.ok(schemaValidator('LocalSendRecord')(r.body));
  assert.deepEqual([r.body.path, r.body.backend_transmissions, r.body.matched], ['ble', 0, false]);
  assert.equal(w.b.radio.length, 0);
  const msgs = w.history().filter((m) => m.content.text === 'local one');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].attempt_id, r.body.id);
  assert.equal(msgs[0].message_id, r.body.message_id);
  assert.equal(msgs[0].source_path, 'ble');
  const again = w.report('att_1', 'local one');
  assert.deepEqual([again.status, again.body.id], [200, r.body.id]);
  const changed = w.report('att_1', 'local two');
  assert.deepEqual([changed.status, changed.body.code], [409, 'conflict']);
  assert.equal(w.history().filter((m) => m.content.text.startsWith('local')).length, 1);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: r.body.id } }).status, 404);
  assert.equal(w.report('att_2', 'over the air', { path: 'usb' }).body.path, 'usb');
  assert.equal(w.history().find((m) => m.content.text === 'over the air').source_path, 'unknown');
  assert.equal(w.report('att_3', 'maybe', { status: 'unknown' }).body.status, 'unknown');
});

test('a key is one attempt on one path: a send and a report under one key refuse each other, and nothing is transmitted twice', () => {
  const w = world();
  assert.equal(w.send('att_1', 'sent').status, 201);
  const late = w.report('att_1', 'sent');
  assert.deepEqual([late.status, late.body.code], [409, 'path_conflict']);
  assert.equal(w.report('att_2', 'local').status, 201);
  const sent = w.send('att_2', 'local');
  assert.deepEqual([sent.status, sent.body.code], [409, 'path_conflict']);
  const sentChanged = w.send('att_2', 'local changed');
  assert.deepEqual([sentChanged.status, sentChanged.body.code], [409, 'path_conflict']);
  assert.equal(w.b.radio.length, 1);
  assert.equal(w.history().filter((m) => ['sent', 'local'].includes(m.content.text)).length, 2);
  assert.deepEqual(w.b.invariantErrors(), []);
  assert.deepEqual(w.b.duplicateMessages(), []);
});

test('a transmission the Backend already observed is linked only on packet evidence, never by text alone, and oldest first', () => {
  const w = world();
  const seen = (text, hash) => w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text, packet_hash: hash });
  seen('seen first', '0a1b2c3d4e5f6071');
  assert.equal(w.history().filter((m) => m.content.text === 'seen first').length, 1);
  assert.equal(w.history().find((m) => m.content.text === 'seen first').packet_hash, '0A1B2C3D4E5F6071');
  const r = w.report('att_1', 'seen first', { phash: '0a1b2c3d4e5f6071' });
  assert.equal(r.body.matched, true);
  const msgs = w.history().filter((m) => m.content.text === 'seen first');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].attempt_id, r.body.id);
  assert.equal(r.body.message_id, msgs[0].message_id);
  // the same text under another packet hash is another send, and so is the same text with no hash outside the window
  seen('ok', '1111111111111111');
  assert.equal(w.report('att_2', 'ok', { phash: '2222222222222222' }).body.matched, false);
  assert.equal(w.history().filter((m) => m.content.text === 'ok').length, 2);
  seen('window', '3333333333333333');
  assert.equal(w.report('att_3', 'window', { sentAt: '2030-01-01T00:02:00Z' }).body.matched, false);
  assert.equal(w.report('att_4', 'window', { sentAt: '2030-01-01T00:00:59Z' }).body.matched, true);
  assert.equal(w.history().filter((m) => m.content.text === 'window').length, 2);
  // two observed messages with the same text: the oldest unlinked one is linked first
  seen('twin', '4444444444444444');
  seen('twin', '5555555555555555');
  const first = w.report('att_5', 'twin');
  const [newer, older] = w.history().filter((m) => m.content.text === 'twin');
  assert.equal(older.attempt_id, first.body.id);
  assert.equal(newer.attempt_id, null);
  // a different text is never linked to the observation
  assert.equal(w.report('att_6', 'unrelated').body.matched, false);
});

test('only a send that went out is listed: a failed, timed-out or unknown report is recorded and adds no message', () => {
  const w = world();
  for (const s of ['failed', 'timed_out', 'unknown']) {
    const r = w.report(`att_${s}`, `outcome ${s}`, { status: s });
    assert.deepEqual([r.status, r.body.status, r.body.message_id], [201, s, null]);
    assert.equal(w.history().filter((m) => m.content.text === `outcome ${s}`).length, 0);
  }
  for (const s of ['transmitted', 'acked']) {
    const r = w.report(`att_${s}`, `outcome ${s}`, { status: s });
    assert.ok(r.body.message_id);
    assert.equal(w.history().filter((m) => m.content.text === `outcome ${s}`).length, 1);
  }
  assert.equal(w.report('att_h1', 'bad hash', { phash: 'xyz' }).status, 422);
  assert.equal(w.report('att_h2', 'bad hash', { phash: '0123456789ABCDEFG' }).status, 422);
  assert.equal(w.report('att_h3', 'good hash', { phash: '0123456789abcdef' }).status, 201);
  w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'observed only', packet_hash: 'CCCCCCCCCCCCCCCC' });
  const obs = w.history().find((m) => m.content.text === 'observed only');
  assert.equal(obs.packet_hash, 'CCCCCCCCCCCCCCCC');
  assert.equal(obs.heard, undefined);
  w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'seen but failed', packet_hash: 'AAAAAAAAAAAAAAAA' });
  assert.equal(w.report('att_x', 'seen but failed', { status: 'failed', phash: 'AAAAAAAAAAAAAAAA' }).body.matched, false);
  assert.equal(w.history().find((m) => m.content.text === 'seen but failed').attempt_id, null);
});

test('with sending switched off an identity of another user is 404, not 403, and the fleet default scope applies per fleet', () => {
  const w = world();
  w.b.action('set-switch', { switch: 'sending', value: 'off' });
  w.b.action('sign-in', { client: 'c', user: 'carol' });
  const pub = w.b.handle('c', { operation: 'listChannels' }).body.items.find((c) => c.name === 'Public (synthetic)').id;
  const foreign = w.b.handle('c', { operation: 'createSendAttempt', headers: { 'Idempotency-Key': 'att_1' }, body: { client_draft_id: 'd', client_attempt_id: 'att_1', identity_id: w.idn('alice_id'), target: { kind: 'channel', id: pub }, content: { kind: 'text', text: 'x' } } });
  assert.deepEqual([foreign.status, foreign.body.code], [404, 'not_found']);
  assert.equal(w.send('att_2', 'x').body.code, 'sending_disabled');
  const north = scopesFor(WORLD, 'channel', 'north');
  const south = scopesFor(WORLD, 'channel', 'south');
  assert.equal(north.find((s) => s.default).name, 'wide');
  assert.equal(south.find((s) => s.default).name, 'regional');
  assert.deepEqual(north.map((s) => s.wider_than_default), [false, false]);
  assert.deepEqual(south.map((s) => s.wider_than_default), [false, true]);
  assert.deepEqual(scopesFor(WORLD, 'contact', 'north').map((s) => s.wider_than_default), [false, true]);
  assert.equal(scopesFor(WORLD, 'contact', 'north').filter((s) => s.default).length, 1);
});

test('a report as an identity that may not send is refused and records nothing; the switch off does not stop a report of a past send', () => {
  const w = world();
  for (const [n, code] of [['alice_rx', 'identity_receive_only'], ['alice_nodev', 'identity_device_absent']]) {
    const r = w.report(`att_${n}`, 'ghost', { identity: w.idn(n) });
    assert.deepEqual([r.status, r.body.code, r.body.retryable], [403, code, false]);
  }
  assert.equal(w.history().filter((m) => m.content.text === 'ghost').length, 0);
  assert.equal(w.call('reportLocalSend', { headers: { 'Idempotency-Key': 'att_x' }, body: { client_attempt_id: 'att_x' } }).status, 422);
  w.b.action('set-switch', { switch: 'sending', value: 'off' });
  assert.equal(w.report('att_off', 'recorded while off').status, 201);
  assert.deepEqual(w.options().body.paths.backend, { state: 'unavailable', reason: 'sending_disabled' });
  assert.equal(w.options().body.paths.direct.state, 'permitted');
});

test('a report is refused for the Backend as its path, for a status that is not an outcome, and links an observation of its own conversation only', () => {
  const w = world();
  assert.equal(w.report('att_1', 'x', { path: 'backend' }).status, 422);
  assert.equal(w.report('att_2', 'x', { status: 'queued' }).status, 422);
  assert.equal(w.report('att_3', 'x', { status: 'duty_held' }).status, 422);
  for (const s of ['transmitted', 'acked', 'timed_out', 'failed', 'unknown']) assert.equal(w.report(`att_${s}`, `s ${s}`, { status: s }).status, 201);
  w.b.action('observe-outbound', { identity: 'alice_alt', peer: 'bob', text: 'elsewhere', packet_hash: 'BBBBBBBBBBBBBBBB' });
  const r = w.report('att_4', 'elsewhere');
  assert.equal(r.body.matched, false);
  assert.equal(w.history().filter((m) => m.content.text === 'elsewhere').length, 1);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: r.body.id } }).status, 404);
});

const outbound = (w, text, kind = 'contact') => w.history(kind).filter((m) => m.content.text === text);

test('a transmitted send is in the history once, heard or not, with its attempt, packet hash and a heard count of 0', () => {
  const w = world();
  const r = w.send('att_1', 'nobody hears this', { channel: true });
  const [m] = outbound(w, 'nobody hears this', 'channel');
  assert.equal(outbound(w, 'nobody hears this', 'channel').length, 1);
  assert.deepEqual([m.direction, m.source_path, m.attempt_id], ['outbound', 'backend', r.body.id]);
  assert.match(m.packet_hash, /^[0-9A-F]{16}$/);
  assert.deepEqual(m.heard, { count: 0, first_heard_at: null });
  assert.ok(schemaValidator('Message')(m));
  const rep = w.report('att_2', 'local');
  assert.equal(rep.status, 201);
  assert.equal(outbound(w, 'local')[0].heard, undefined);
  assert.equal(w.b.messages.size > 0, true);
});

test('an echo merges by packet hash into the same message, never by text, and never adds a copy', () => {
  const w = world();
  w.send('att_1', 'same words', { channel: true });
  w.send('att_2', 'same words', { channel: true });
  const [a, b] = outbound(w, 'same words', 'channel');
  assert.notEqual(a.packet_hash, b.packet_hash);
  w.b.action('observe-echo', { packet_hash: a.packet_hash });
  w.b.action('observe-echo', { packet_hash: a.packet_hash });
  w.b.action('observe-echo', { packet_hash: 'FFFFFFFFFFFFFFFF' });
  w.b.action('observe-echo', { packet_hash: b.packet_hash });
  const after = outbound(w, 'same words', 'channel');
  assert.equal(after.length, 2);
  const x = after.find((m) => m.message_id === a.message_id);
  const y = after.find((m) => m.message_id === b.message_id);
  assert.equal(x.heard.count, 2);
  assert.ok(x.heard.first_heard_at);
  assert.equal(y.heard.count, 1);
});

test('the packet hash is kept uppercase, and an echo reported in either case merges into the same message', () => {
  const w = world();
  w.send('att_1', 'case test', { channel: true });
  const [m] = outbound(w, 'case test', 'channel');
  assert.match(m.packet_hash, /^[0-9A-F]{16}$/);
  w.b.action('observe-echo-lower', { packet_hash: m.packet_hash });
  w.b.action('observe-echo', { packet_hash: m.packet_hash.toLowerCase() });
  const after = outbound(w, 'case test', 'channel');
  assert.equal(after.length, 1);
  assert.equal(after[0].message_id, m.message_id);
  assert.equal(after[0].heard.count, 2);
  assert.equal(after[0].packet_hash, m.packet_hash);
  assert.ok(schemaValidator('Message')(after[0]));
});

test('an attempt that is held stays an attempt only, a refused one is never listed, and the ack is not an echo', () => {
  const w = world();
  w.b.action('set-switch', { switch: 'transmission', value: 'held' });
  const r = w.send('att_1', 'held text');
  assert.equal(r.body.status, 'queued');
  assert.equal(outbound(w, 'held text').length, 0);
  assert.deepEqual(w.b.invariantErrors(), []);
  w.b.action('transmit-pending', {});
  assert.equal(outbound(w, 'held text').length, 1);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: r.body.id } }).body.status, 'transmitted');
  const ph = outbound(w, 'held text')[0].packet_hash;
  w.b.action('observe-ack', { packet_hash: ph });
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: r.body.id } }).body.status, 'acked');
  assert.equal(outbound(w, 'held text')[0].heard.count, 0);
  w.b.action('observe-echo', { packet_hash: ph });
  assert.equal(outbound(w, 'held text')[0].heard.count, 1);
  w.b.action('set-switch', { switch: 'transmission', value: 'on' });
  const ch = w.send('att_2', 'channel ack', { channel: true });
  w.b.action('observe-ack', { packet_hash: w.history('channel').find((m) => m.content.text === 'channel ack').packet_hash });
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: ch.body.id } }).body.status, 'transmitted');
  assert.equal(w.send('att_3', 'x'.repeat(95)).status, 422);
  assert.equal(w.report('att_4', 'ble text').status, 201);
  assert.equal(w.send('att_4', 'ble text').status, 409);
  assert.equal(outbound(w, 'ble text').length, 1);
  assert.equal(outbound(w, 'x'.repeat(95)).length, 0);
});

test('an older Backend lists no heard member and an older client reads the same message members', () => {
  const old = world({ extensions: false });
  old.send('att_1', 'older', {});
  const [m] = outbound(old, 'older');
  assert.equal(m.heard, undefined);
  assert.equal(m.packet_hash, undefined);
  const nu = world();
  nu.send('att_1', 'older');
  const [n] = outbound(nu, 'older');
  const strip = (o) => Object.keys(o).filter((k) => !['heard', 'packet_hash', 'relay_origin'].includes(k)).sort();
  assert.deepEqual(strip(n), Object.keys(m).sort());
});

test('one sendable identity per Companion, the primary is the lowest-id sendable identity, and the world says so', () => {
  const byDevice = {};
  for (const i of Object.values(WORLD.identities)) if (i.device && i.send_authorization === 'authorized') byDevice[i.device] = (byDevice[i.device] ?? 0) + 1;
  assert.ok(Object.values(byDevice).every((n) => n === 1));
  assert.ok(Object.keys(byDevice).length >= 2);
  const w = world();
  const items = w.call('listIdentities').body.items;
  assert.equal(items.find((i) => i.primary).display_name, 'Alice (synthetic)');
  const bad = withCopy((rd, wr) => { const x = rd('cases/worlds.json'); x.worlds['chat-send'].identities.alice_alt.device = 'alice_companion'; wr('cases/worlds.json', x); });
  assert.ok(bad.messages.some((m) => m.includes('sendable identities on one Companion')), bad.messages.slice(0, 3).join('|'));
});

test('a send lands in exactly one conversation with its identity on the message, whether the Backend folds a contact\'s DMs or keeps one per identity', () => {
  for (const foldDMs of [false, true]) {
    const w = world({ foldDMs });
    const alt = w.idn('alice_alt');
    const r = w.send('att_1', 'alt dm', { identity: alt });
    assert.equal(r.status, 201);
    const convs = w.call('listConversations').body.items.filter((c) => c.target.id === w.bob);
    assert.equal(convs.length, foldDMs ? 1 : 2, `foldDMs ${foldDMs}`);
    const hits = convs.flatMap((c) => w.call('listMessages', { path: { conversation_id: c.id } }).body.items).filter((m) => m.content.text === 'alt dm');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].identity_id, alt);
    assert.equal(w.call('listConversations').body.items[0].id, hits[0].conversation_id);
    const msgs = convs.flatMap((c) => w.call('listMessages', { path: { conversation_id: c.id } }).body.items);
    assert.ok(msgs.some((m) => m.content.text === 'hello alt (synthetic)' && m.identity_id === alt));
    assert.ok(msgs.some((m) => m.content.text === 'hello alice (synthetic)' && m.identity_id === w.idn('alice_id')));
  }
});

test('a message keeps the id it was first listed under when a report and an observation are linked, in either order', () => {
  const w = world();
  const id = (text) => w.history().filter((m) => m.content.text === text).map((m) => m.message_id);
  const r1 = w.report('att_1', 'report then seen', { phash: '0123456789abcdef' });
  const [before] = id('report then seen');
  w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'report then seen', packet_hash: '0123456789ABCDEF' });
  assert.deepEqual(id('report then seen'), [before]);
  assert.equal(r1.body.message_id, before);
  w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'seen then report', packet_hash: 'FEDCBA9876543210' });
  const [seenId] = id('seen then report');
  w.report('att_2', 'seen then report', { phash: 'fedcba9876543210' });
  assert.deepEqual(id('seen then report'), [seenId]);
});

test('observations and reports merge in every order: one message per hash, the first observation is not an echo', () => {
  const orders = [['report', 'observe', 'echo'], ['observe', 'report', 'echo'], ['report', 'echo', 'observe']];
  for (const order of orders) {
    const w = world();
    for (const step of order) {
      if (step === 'report') w.report('att_1', 'merge me', { phash: '1234567890abcdef' });
      if (step === 'observe') w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'merge me', packet_hash: '1234567890ABCDEF' });
      if (step === 'echo') w.b.action('observe-echo', { packet_hash: '1234567890ABCDEF' });
    }
    const hits = w.history().filter((m) => m.content.text === 'merge me');
    assert.equal(hits.length, 1, order.join());
    assert.equal(hits[0].packet_hash, '1234567890ABCDEF');
  }
  const w = world();
  w.report('att_1', 'no hash', { sentAt: '2030-01-01T00:00:10Z' });
  w.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'no hash', packet_hash: '9999999999999999' });
  assert.equal(w.history().filter((m) => m.content.text === 'no hash').length, 1);
  const far = world();
  far.report('att_1', 'no hash', { sentAt: '2030-01-01T02:00:00Z' });
  far.b.action('observe-outbound', { identity: 'alice_id', peer: 'bob', text: 'no hash', packet_hash: '9999999999999999' });
  assert.equal(far.history().filter((m) => m.content.text === 'no hash').length, 2);
});

test('a direct message goes only through a Companion that holds the contact: accepted, then failed, never listed', () => {
  const w = world();
  const cara = w.call('listContacts').body.items.find((c) => c.display_name === 'Cara (synthetic)').id;
  const dm = (att, identity, text, who) => w.call('createSendAttempt', { headers: { 'Idempotency-Key': att }, body: { client_draft_id: 'd', client_attempt_id: att, identity_id: identity, target: { kind: 'contact', id: who ?? cara }, content: { kind: 'text', text } } });
  const blind = dm('att_1', w.idn('alice_alt'), 'blind');
  assert.equal(blind.status, 201);
  assert.ok(schemaValidator('SendAttempt')(blind.body));
  assert.deepEqual([blind.body.status, blind.body.status_evidence.detail], ['failed', 'contact_not_held: Cara (synthetic)']);
  assert.equal(w.b.radio.length, 0);
  const read = w.call('getSendAttempt', { path: { attempt_id: blind.body.id } });
  assert.deepEqual([read.status, read.body.status], [200, 'failed']);
  assert.deepEqual([dm('att_1', w.idn('alice_alt'), 'blind').status, dm('att_1', w.idn('alice_alt'), 'blind').body.id], [200, blind.body.id]);
  assert.equal(w.call('listConversations').body.items.filter((c) => c.target.id === cara).length, 0);
  assert.deepEqual(w.b.invariantErrors(), []);
  assert.equal(dm('att_2', w.idn('alice_id'), 'held').body.status, 'transmitted');
  assert.equal(w.send('att_3', 'both', { identity: w.idn('alice_alt') }).body.status, 'transmitted');
  assert.equal(w.send('att_5', 'chan', { channel: true, identity: w.idn('alice_alt') }).body.status, 'transmitted');
  assert.deepEqual(w.b.holders('bob'), ['alice_companion', 'alice_companion_2']);
  // the 4xx refusals still come first, with no row: an over-budget text to a contact that is not held
  const over = dm('att_6', w.idn('alice_alt'), 'x'.repeat(200));
  assert.deepEqual([over.status, over.body.code], [422, 'over_budget']);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: 'att_6' } }).status, 404);
});

test('the options say beforehand what the send does, and one holder list decides visibility and sending', () => {
  const w = world();
  const cara = w.call('listContacts').body.items.find((c) => c.display_name === 'Cara (synthetic)').id;
  const opts = (identity, target) => w.call('getSendOptions', { query: { identity_id: identity, target_kind: 'contact', target_id: target } }).body;
  const no = opts(w.idn('alice_alt'), cara);
  assert.ok(schemaValidator('SendOptions')(no));
  assert.deepEqual(no.paths.backend, { state: 'unavailable', reason: 'contact_not_held' });
  assert.deepEqual([no.paths.direct.state, no.paths.direct.reason], ['not_permitted', 'contact_not_held']);
  assert.deepEqual(opts(w.idn('alice_id'), cara).paths.backend, { state: 'available', reason: null });
  assert.equal(opts(w.idn('alice_id'), w.bob).paths.backend.state, 'available');
  // a contact whose first holder is in another fleet and that your second Companion also holds is visible and sendable
  const dan = w.call('listContacts').body.items.find((c) => c.display_name === 'Dan (synthetic)')?.id;
  assert.ok(dan);
  assert.equal(opts(w.idn('alice_alt'), dan).paths.backend.state, 'available');
  assert.equal(opts(w.idn('alice_id'), dan).paths.backend.reason, 'contact_not_held');
  assert.equal(w.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_d' }, body: { client_draft_id: 'd', client_attempt_id: 'att_d', identity_id: w.idn('alice_alt'), target: { kind: 'contact', id: dan }, content: { kind: 'text', text: 'dan' } } }).body.status, 'transmitted');
  // a Companion whose inventory has not been read holds no contact, although the contact lists it
  w.b.action('sign-in', { client: 'd', user: 'dora' });
  const dora = w.b.handle('d', { operation: 'listIdentities' }).body.items[0].id;
  const bob = w.b.handle('d', { operation: 'listContacts' }).body.items.find((c) => c.display_name === 'Bob (synthetic)').id;
  const dopt = w.b.handle('d', { operation: 'getSendOptions', query: { identity_id: dora, target_kind: 'contact', target_id: bob } }).body;
  assert.deepEqual(dopt.paths.backend, { state: 'unavailable', reason: 'contact_not_held' });
  const sent = w.b.handle('d', { operation: 'createSendAttempt', headers: { 'Idempotency-Key': 'att_e' }, body: { client_draft_id: 'd', client_attempt_id: 'att_e', identity_id: dora, target: { kind: 'contact', id: bob }, content: { kind: 'text', text: 'fresh' } } });
  assert.deepEqual([sent.status, sent.body.status, sent.body.status_evidence.detail], [201, 'failed', 'contact_not_held: Bob (synthetic)']);
});

test('no session, no answer: every new operation needs one', () => {
  const b = new ChatBackend(WORLD);
  for (const op of ['getSendOptions', 'reportLocalSend', 'createSendAttempt']) assert.equal(b.handle('nobody', { operation: op }).status, 401);
  assert.throws(() => b.handle('nobody', { operation: 'deleteEverything' }));
  assert.throws(() => b.action('explode', {}));
});

// ---- compatibility
const stripNew = (o, names) => Object.fromEntries(Object.entries(o).filter(([k]) => !names.includes(k)));

test('an older client is served as before: the older members are unchanged and the new ones are extras it can ignore', () => {
  const nu = world();
  const old = world({ extensions: false });
  const a = nu.call('listIdentities').body.items;
  const b = old.call('listIdentities').body.items;
  assert.equal(a.length, b.length);
  for (const [i, x] of a.entries()) {
    assert.deepEqual(Object.keys(stripNew(x, ['primary', 'send_authorization', 'paths'])), Object.keys(b[i]));
    assert.equal(x.can_send, b[i].can_send);
  }
  const bodyOf = (w) => ({ client_draft_id: 'd', client_attempt_id: 'att_1', identity_id: w.idn('alice_id'), target: { kind: 'contact', id: w.bob }, content: { kind: 'text', text: 'older' } });
  const sentNew = nu.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_1' }, body: bodyOf(nu) });
  const sentOld = old.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_1' }, body: bodyOf(old) });
  assert.deepEqual([sentNew.status, sentOld.status], [201, 201]);
  assert.deepEqual(Object.keys(stripNew(sentNew.body, ['scope_id'])), Object.keys(sentOld.body));
  assert.equal(nu.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_1' }, body: bodyOf(nu) }).status, 200);
  const sessNew = nu.call('getSession').body;
  const sessOld = old.call('getSession').body;
  assert.deepEqual(Object.keys(stripNew(sessNew.capabilities, ['send_extensions'])), Object.keys(sessOld.capabilities));
});

test('a client that gates on the capability works against an older Backend, and one that does not is refused', () => {
  const old = world({ extensions: false });
  const caps = old.call('getSession').body.capabilities;
  assert.equal(caps.send_extensions, undefined);
  const gate = (c) => (c.send_extensions ?? 'unavailable') === 'available';
  assert.equal(gate(caps), false);
  assert.equal(gate(world().call('getSession').body.capabilities), true);
  assert.equal(old.options().status, 404);
  assert.equal(old.report('att_1', 'x').status, 404);
  assert.equal(old.send('att_1', 'x'.repeat(500)).status, 201);
  const ungated = old.send('att_2', 'x', { scope: 'scp_x' });
  assert.deepEqual([ungated.status, ungated.body.code], [422, 'invalid']);
  const im = old.call('listIdentities').body.items;
  assert.ok(im.every((i) => i.primary === undefined && i.send_authorization === undefined && i.paths === undefined));
});

test('the existing schemas keep their required members and only gain optional ones; every older operation and status remains', () => {
  const s = doc.components.schemas;
  assert.deepEqual(s.Identity.required, ['id', 'display_name', 'public_key_prefix', 'device_id', 'can_send']);
  assert.deepEqual(s.SendRequest.required, ['client_draft_id', 'client_attempt_id', 'identity_id', 'target', 'content']);
  assert.equal(s.SendRequest.additionalProperties, false);
  assert.deepEqual(s.SendAttempt.required, ['id', 'client_attempt_id', 'path', 'identity_id', 'status', 'status_evidence', 'created_at', 'updated_at']);
  // draft 20: csrf_token is required exactly when credential is absent (a cookie session), so a cookie session keeps it
  assert.deepEqual(s.Session.required, ['user', 'capabilities', 'contract_version', 'expires_at']);
  assert.deepEqual([s.Session.if, s.Session.then, s.Session.else], [{ required: ['credential'] }, { not: { required: ['csrf_token'] } }, { required: ['csrf_token'] }]);
  assert.deepEqual(s.Session.properties.capabilities.required, ['devices', 'messaging', 'send', 'events', 'observations']);
  for (const [schema, names] of [['Identity', ['primary', 'send_authorization', 'paths']], ['SendRequest', ['scope_id']], ['SendAttempt', ['scope_id']]]) {
    for (const n of names) { assert.ok(s[schema].properties[n], `${schema}.${n}`); assert.ok(!s[schema].required.includes(n)); }
  }
  assert.ok(s.Session.properties.capabilities.properties.send_extensions);
  const older = { getHealth: ['200'], startLogin: ['202', '403', '422'], pollLogin: ['200'], getSession: ['200', '401', '503'], logout: ['204', '401', '403', '503'], listDevices: ['200', '401', '422', '503'], listIdentities: ['200', '401', '503'],
    createSendAttempt: ['201', '200', '401', '403', '409', '422', '429', '503'], getSendAttempt: ['200', '401', '404', '503'], createLease: ['200', '401', '403', '404', '422', '429', '503'], listLeaseKeys: ['200', '401', '404'] };
  const byOp = {};
  for (const item of Object.values(doc.paths)) for (const op of Object.values(item)) byOp[op.operationId] = Object.keys(op.responses);
  for (const [op, statuses] of Object.entries(older)) for (const st of statuses) assert.ok(byOp[op]?.includes(st), `${op} ${st}`);
  assert.equal(Object.keys(byOp).length, 53); // 28 through draft 13, the seven Web Push operations of draft 14, the three offer operations of draft 16, the two sign-in link operations of draft 18, the confirm step and link script of draft 19, the seven native coverage credential operations of draft 22 and the report operation of draft 27 and the two native push token operations of draft 28, and the diagnostics upload of draft 29
  assert.ok(byOp.getSendOptions && byOp.reportLocalSend);
});

test('the new members are optional, so a draft 11 reading of a new answer finds everything it needs', () => {
  const nu = world();
  for (const [schema, body] of [['Identity', nu.call('listIdentities').body.items[0]], ['SendAttempt', nu.send('att_1', 'x').body], ['Session', nu.call('getSession').body]]) {
    const required = doc.components.schemas[schema].required;
    for (const k of required) assert.ok(k in body, `${schema}.${k}`);
    assert.ok(schemaValidator(schema)(body));
  }
});

test('fixtures: the options, the refusal and the record each satisfy their schema and agree with the budget arithmetic', () => {
  const read = (f) => JSON.parse(readFileSync(`${DIR}/fixtures/${f}`, 'utf8'));
  const o = read('send-options.json');
  assert.ok(schemaValidator('SendOptions')(o));
  const sum = o.budget.overhead.sender_label_bytes + o.budget.overhead.scope_bytes + o.budget.overhead.framing_bytes;
  assert.equal(o.budget.max_bytes, o.budget.native_payload_bytes - sum);
  assert.equal(o.scopes.filter((s) => s.default).length, 1);
  assert.equal(o.scope_id, o.scopes.find((s) => s.default).id);
  const r = read('send-refusal-over-budget.json');
  assert.ok(schemaValidator('SendRefusal')(r));
  assert.ok(r.used_bytes > r.budget.max_bytes);
  assert.equal(r.retryable, false);
  assert.equal(r.code, 'over_budget');
  assert.ok(schemaValidator('LocalSendRecord')(read('local-send-record.json')));
  assert.equal(read('local-send-record.json').backend_transmissions, 0);
  assert.equal(REFUSALS.over_budget, 422);
});

test('the schemas refuse what the contract forbids', () => {
  const bad = (schema, body) => assert.equal(schemaValidator(schema)(body), false, JSON.stringify(body).slice(0, 80));
  const rec = JSON.parse(readFileSync(`${DIR}/fixtures/local-send-record.json`, 'utf8'));
  bad('LocalSendRecord', { ...rec, backend_transmissions: 1 });
  bad('LocalSendRecord', { ...rec, path: 'backend' });
  bad('LocalSendRecord', { ...rec, extra: 1 });
  const o = JSON.parse(readFileSync(`${DIR}/fixtures/send-options.json`, 'utf8'));
  bad('SendOptions', { ...o, budget: { ...o.budget, unit: 'characters' } });
  bad('SendOptions', { ...o, budget: { ...o.budget, encoding: 'utf-16' } });
  bad('SendOptions', { ...o, budget: { ...o.budget, max_bytes: 0 } });
  bad('SendOptions', { ...o, send_authorization: 'admin' });
  const { overhead, ...noOverhead } = o.budget;
  void overhead;
  bad('SendOptions', { ...o, budget: noOverhead });
  const ref = JSON.parse(readFileSync(`${DIR}/fixtures/send-refusal-over-budget.json`, 'utf8'));
  bad('SendRefusal', { ...ref, budget: { unit: 'bytes' } });
  bad('SendRefusal', { ...ref, extra: 1 });
  bad('SendOptions', { ...o, scopes: [{ ...o.scopes[0], breadth: -1 }] });
  const rep = { client_draft_id: 'd', client_attempt_id: 'a', identity_id: 'i', target: { kind: 'contact', id: 'c' }, content: { kind: 'text', text: 'x' }, local_path: 'ble', status: 'transmitted', sent_at: '2030-01-01T00:00:00Z' };
  assert.ok(schemaValidator('LocalSendReport')(rep));
  assert.ok(schemaValidator('LocalSendReport')({ ...rep, packet_hash: '0123456789abcdef' }));
  bad('LocalSendReport', { ...rep, packet_hash: 'xyz' });
  const scope = JSON.parse(readFileSync(`${DIR}/fixtures/send-options.json`, 'utf8')).scopes[0];
  assert.ok(schemaValidator('RegionScope')(scope));
  const { wider_than_default: dropped, ...noFlag } = scope;
  void dropped;
  bad('RegionScope', noFlag);
  bad('LocalSendReport', { ...rep, local_path: 'backend' });
  bad('LocalSendReport', { ...rep, status: 'queued' });
  bad('LocalSendReport', { ...rep, content: { kind: 'location', text: 'x' } });
  const msg = { message_id: 'm', conversation_id: 'c', identity_id: null, direction: 'outbound', source_path: 'backend', observed_at: '2030-01-01T00:00:00Z', content: { kind: 'text', text: 'x' }, attempt_id: 'a', packet_hash: '0123456789ABCDEF', heard: { count: 0, first_heard_at: null } };
  assert.ok(schemaValidator('Message')(msg));
  bad('Message', { ...msg, packet_hash: 'xyz' });
  bad('Message', { ...msg, packet_hash: '0123456789abcdef' });
  bad('Message', { ...msg, heard: { count: -1, first_heard_at: null } });
  bad('Message', { ...msg, heard: { count: 1 } });
  bad('Message', { ...msg, heard: { count: 1, first_heard_at: null, extra: 1 } });
  bad('SendRequest', { client_draft_id: 'd', client_attempt_id: 'a', identity_id: 'i', target: { kind: 'contact', id: 'c' }, content: { kind: 'location', text: 'x' } });
});

// ---- the validator
const firstCase = (g, id) => caseFile(g).cases.find((c) => c.id === id);
const replayErrors = (c) => replayCase(c, WORLD, schemaValidator).errors;
const edit = (c, fn) => { const x = JSON.parse(JSON.stringify(c)); fn(x); return x; };

test('the replay passes an untouched case and fails one whose expectation is wrong', () => {
  for (const g of GROUPS) for (const c of caseFile(g).cases) assert.deepEqual(replayErrors(c), [], c.id);
  const c = firstCase('budget', 'budget-01');
  const exp = (x) => x.steps.find((s) => s.expect?.body?.['/budget/max_bytes']).expect.body;
  assert.ok(replayErrors(edit(c, (x) => { exp(x)['/budget/max_bytes'] = 95; })).length > 0);
  assert.ok(replayErrors(edit(c, (x) => { exp(x)['/budget/unit'] = 'characters'; })).length > 0);
  assert.ok(replayErrors(edit(c, (x) => { x.steps.find((s) => s.expect?.schema === 'SendOptions').expect.status = 201; })).length > 0);
});

test('the replay checks counts, captures, schema names and substitution', () => {
  const c = firstCase('identities', 'identities-01');
  const m = (x) => x.steps.find((s) => s.expect?.match).expect.match;
  assert.ok(replayErrors(edit(c, (x) => { m(x)[0].count = 2; })).length > 0);
  assert.ok(replayErrors(edit(c, (x) => { x.steps.find((s) => s.expect?.match).expect.body = { '/nothing_here': 1 }; })).length > 0);
  assert.ok(replayErrors(edit(c, (x) => { m(x)[0].count = undefined; m(x)[0].at_least = 5; })).length > 0);
  assert.equal(replayErrors(edit(c, (x) => { m(x)[0].count = undefined; m(x)[0].at_least = 1; })).length, 0);
  assert.ok(replayErrors(edit(c, (x) => { x.steps[1].expect.schema = 'Error'; })).length > 0);
  const s = firstCase('identities', 'identities-02');
  assert.ok(replayErrors(edit(s, (x) => { x.steps.find((t) => t.capture?.me).capture.me.where['/display_name'] = 'nobody'; })).length > 0);
  assert.ok(replayErrors(edit(s, (x) => { x.steps.find((t) => t.request?.operation === 'createSendAttempt').request.body.identity_id = '${nothing}'; })).length > 0);
});

test('the replay refuses an answer that is not a valid body of the schema the case names', () => {
  const c = firstCase('budget', 'budget-03');
  const broken = (x, schema) => { x.steps.find((s) => s.expect?.body?.['/code'] === 'over_budget').expect.schema = schema; };
  assert.deepEqual(replayErrors(edit(c, (x) => broken(x, 'SendRefusal'))), []);
  assert.ok(replayErrors(edit(c, (x) => broken(x, 'LocalSendRecord'))).length > 0);
});

test('the invariants fail a duplicate transmission, a transmitted local key, and a duplicated message', () => {
  const dupRadio = (rec) => { const b = new ChatBackend(WORLD); b.radio.push({ key: 'k' }, { key: 'k' }); b.attempts.set('k', rec); return b; };
  assert.ok(dupRadio({ path: 'backend' }).invariantErrors().length > 0);
  const b = new ChatBackend(WORLD);
  b.attempts.set('k', { path: 'ble' });
  b.radio.push({ key: 'k' });
  assert.ok(b.invariantErrors().some((e) => e.includes('local report')));
  const w = world();
  const r = w.send('att_1', 'x');
  const conv = [...w.b.conversations.values()].find((c) => c.kind === 'contact' && c.identity === 'alice_id');
  w.b.addMessage(conv, { direction: 'outbound', text: 'x', sourcePath: 'backend', attemptId: r.body.id });
  assert.ok(w.b.duplicateMessages().length > 0);
  const stray = world();
  stray.b.attempts.set('k2', { path: 'backend' });
  assert.ok(stray.b.invariantErrors().some((e) => e.includes('never queued')));
  const fake = (mk) => replayCase(firstCase('budget', 'budget-04'), WORLD, schemaValidator, mk).errors;
  assert.deepEqual(fake((w2) => new ChatBackend(w2)), []);
  assert.ok(replayCase(firstCase('budget', 'budget-04'), WORLD, schemaValidator, (w2) => { const x = new ChatBackend(w2); x.duplicateMessages = () => ['forced']; return x; }).errors.some((e) => e.includes('duplicate history')));
  assert.ok(fake((w2) => { const x = new ChatBackend(w2); const orig = x.createSendAttempt.bind(x); x.createSendAttempt = (u, r2) => { const out = orig(u, r2); if (out.status === 201) x.radio.push({ key: [...x.attempts.keys()].at(-1) }); return out; }; return x; }).some((e) => e.includes('no-duplicate-RF')));
});

test('a target the caller cannot see is 404 for a send, options and a report, and a channel conversation is the caller\'s one whatever the identity', () => {
  const w = world();
  w.b.action('sign-in', { client: 'c', user: 'carol' });
  const southOps = w.b.handle('c', { operation: 'listChannels' }).body.items.find((c) => c.name === 'Ops (synthetic)').id;
  const erin = w.b.handle('c', { operation: 'listContacts' }).body.items[0].id;
  assert.notEqual(southOps, w.ops);
  for (const target of [{ kind: 'channel', id: southOps }, { kind: 'contact', id: erin }, { kind: 'contact', id: 'cnt_unknown_synthetic' }]) {
    const body = { client_draft_id: 'd', client_attempt_id: 'att_1', identity_id: w.idn('alice_id'), target, content: { kind: 'text', text: 'x' } };
    assert.equal(w.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_1' }, body }).status, 404);
    assert.equal(w.call('reportLocalSend', { headers: { 'Idempotency-Key': 'att_1' }, body: { ...body, local_path: 'ble', status: 'unknown', sent_at: '2030-01-01T00:00:00Z' } }).status, 404);
    assert.equal(w.call('getSendOptions', { query: { identity_id: w.idn('alice_id'), target_kind: target.kind, target_id: target.id } }).status, 404);
  }
  assert.equal(w.send('att_2', 'via alt', { channel: true, identity: w.idn('alice_alt') }).status, 201);
  assert.equal(w.history('channel').filter((m) => m.content.text === 'via alt').length, 1);
});

test('a repeated body is the same body whatever the order of its keys, and a changed nested member is another body', () => {
  const w = world();
  const body = { client_draft_id: 'd', client_attempt_id: 'att_1', identity_id: w.idn('alice_id'), target: { kind: 'contact', id: w.bob }, content: { kind: 'text', text: 'x' } };
  const reordered = { content: { text: 'x', kind: 'text' }, target: { id: w.bob, kind: 'contact' }, identity_id: body.identity_id, client_attempt_id: 'att_1', client_draft_id: 'd' };
  const post = (b) => w.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_1' }, body: b });
  assert.equal(post(body).status, 201);
  assert.equal(post(reordered).status, 200);
  assert.equal(post({ ...body, content: { kind: 'text', text: 'y' } }).status, 409);
  assert.equal(post({ ...body, target: { kind: 'channel', id: w.ops } }).status, 409);
});

// ---- the validator, on an edited copy of the published directory
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'rcs-'));
  const messages = [];
  const e = console.error;
  const l = console.log;
  try {
    cpSync(DIR, dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    console.log = () => {};
    return { ...validateReaderChatSend(dir), messages };
  } finally { console.error = e; console.log = l; rmSync(dir, { recursive: true, force: true }); }
};

test('the validator passes the untouched copy', () => {
  const r = withCopy(() => {});
  assert.equal(r.failures, 0, r.messages.join('\n'));
});

test('the validator fails a vector the reference does not reproduce, a missing TRACE vector and a case naming a hash no vector has', () => {
  const wrong = withCopy((rd, wr) => { const f = rd('packet-hash-vectors.json'); f.vectors[0].packet_hash = '0000000000000000'; wr('packet-hash-vectors.json', f); });
  assert.ok(wrong.messages.some((m) => m.includes('ph-01') && m.includes('the reference computes')), wrong.messages.slice(0, 3).join('|'));
  const lower = withCopy((rd, wr) => { const f = rd('packet-hash-vectors.json'); f.vectors[0].packet_hash = f.vectors[0].packet_hash.toLowerCase(); wr('packet-hash-vectors.json', f); });
  assert.ok(lower.messages.some((m) => m.includes('16 uppercase hex digits')), lower.messages.slice(0, 3).join('|'));
  const noTrace = withCopy((rd, wr) => { const f = rd('packet-hash-vectors.json'); f.vectors = f.vectors.filter((v) => v.payload_type !== 9); wr('packet-hash-vectors.json', f); });
  assert.ok(noTrace.messages.some((m) => m.includes('no packet hash vector is a TRACE packet')), noTrace.messages.slice(0, 3).join('|'));
  const stray = withCopy((rd, wr) => { const f = rd('cases/packethash.json'); f.cases[0].steps.find((s) => s.action === 'receive-channel-hash').args.packet_hash = 'ABCDEF0123456789'; wr('cases/packethash.json', f); });
  assert.ok(stray.messages.some((m) => m.includes('is not the hash of a packet hash vector')), stray.messages.slice(0, 3).join('|'));
  const noPath = withCopy((rd, wr) => { const f = rd('packet-hash-vectors.json'); delete f.vectors.find((v) => v.payload_type === 9).path_len; wr('packet-hash-vectors.json', f); });
  assert.ok(noPath.messages.length > 0);
});

test('the validator fails when no case asserts a refusal code the extension adds', () => {
  for (const code of Object.keys(REFUSALS)) {
    const r = withCopy((rd, wr) => {
      for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !JSON.stringify(c).includes(`"${code}"`)); wr(`cases/${g}.json`, f); }
    });
    assert.ok(r.messages.some((m) => m.includes(`no case asserts the refusal ${code}`)), `${code}: ${r.messages.slice(0, 3).join(' | ')}`);
  }
});

test('the validator fails below the minimum number of cases and when a group loses its cases that read the history', () => {
  const few = withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.slice(0, 2); wr(`cases/${g}.json`, f); } });
  assert.ok(few.messages.some((m) => m.includes('at least')), few.messages.join('|'));
  const noHistory = withCopy((rd, wr) => { const f = rd('cases/budget.json'); const c = f.cases.find((x) => x.id === 'budget-04'); c.steps = c.steps.filter((s) => s.request?.operation !== 'listMessages' && s.request?.operation !== 'listConversations'); wr('cases/budget.json', f); });
  assert.ok(noHistory.messages.some((m) => m.includes('never reads the history')), noHistory.messages.join('|'));
});

test('the validator fails when an operation, a new member or the world loses its coverage', () => {
  const noReport = withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !JSON.stringify(c).includes('reportLocalSend')); wr(`cases/${g}.json`, f); } });
  assert.ok(noReport.messages.some((m) => m.includes('no case exercises reportLocalSend')), noReport.messages.slice(0, 4).join('|'));
  const noOptions = withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !JSON.stringify(c).includes('getSendOptions')); wr(`cases/${g}.json`, f); } });
  assert.ok(noOptions.messages.some((m) => m.includes('no case exercises getSendOptions')), noOptions.messages.slice(0, 4).join('|'));
  const noMember = withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !JSON.stringify(c).includes('used_bytes')); wr(`cases/${g}.json`, f); } });
  assert.ok(noMember.messages.some((m) => m.includes('no case asserts the member used_bytes')), noMember.messages.slice(0, 4).join('|'));
  const noWorld = withCopy((rd, wr) => { const w = rd('cases/worlds.json'); delete w.worlds['chat-send'].identities.alice_nodev; w.worlds['chat-send'].users.alice.identities = w.worlds['chat-send'].users.alice.identities.filter((x) => x !== 'alice_nodev'); wr('cases/worlds.json', w); });
  assert.ok(noWorld.messages.some((m) => m.includes('no identity that is device_absent')), noWorld.messages.slice(0, 4).join('|'));
  const unknownWorld = withCopy((rd, wr) => { const f = rd('cases/budget.json'); f.cases[0].world = 'nowhere'; wr('cases/budget.json', f); });
  assert.ok(unknownWorld.messages.some((m) => m.includes('unknown world')));
});

test('the validator fails a request that expects no status, a wrong version and a tampered expectation', () => {
  const noStatus = withCopy((rd, wr) => { const f = rd('cases/budget.json'); delete f.cases[0].steps.at(-1).expect.status; wr('cases/budget.json', f); });
  assert.ok(noStatus.messages.some((m) => m.includes('expects no status')), noStatus.messages.slice(0, 3).join('|'));
  const version = withCopy((rd, wr, dir) => { writeFileSync(join(dir, 'openapi.yaml'), readFileSync(join(dir, 'openapi.yaml'), 'utf8').replace('  version: 1.0.0-', '  version: 2.0.0-')); });
  assert.ok(version.messages.some((m) => m.includes('the reference models')));
  const tampered = withCopy((rd, wr) => { const f = rd('cases/scope.json'); f.cases.find((c) => c.id === 'scope-06').steps.find((s) => s.expect?.body?.['/used_bytes']).expect.body['/used_bytes'] = 88; wr('cases/scope.json', f); });
  assert.ok(tampered.messages.some((m) => m.includes('used_bytes')), tampered.messages.slice(0, 3).join('|'));
  assert.ok(MIN_CASES >= 15 && GROUPS.length === 7);
});

// ---- the relay path: a send whose own Companion cannot send is carried by a repeater of the caller's own fleet
const down = (w, device = 'alice_companion') => w.b.action('set-reachability', { device, value: 'offline' });
const up = (w, device) => w.b.action('set-reachability', { device, value: 'online' });
const NORTH = 'North repeater (synthetic)';
const SPARE = 'North spare repeater (synthetic)';
const via = (w) => w.b.radio.map((t) => t.via);

test('the relay is used only when the own Companion is offline, and only through an online repeater of the caller\'s own fleet', () => {
  const w = world();
  const own = w.send('att_1', 'own');
  assert.equal(own.body.status_evidence.relay_origin, null);
  assert.deepEqual(via(w), [null]);
  assert.deepEqual(w.options().body.paths.relay, { state: 'unavailable', reason: 'own_companion_available' });
  down(w);
  assert.deepEqual(w.options().body.paths.relay, { state: 'available', reason: null });
  const r = w.send('att_2', 'relayed');
  assert.deepEqual([r.status, r.body.path, r.body.status, r.body.status_evidence.relay_origin.label], [201, 'backend', 'transmitted', NORTH]);
  assert.ok(schemaValidator('SendAttempt')(r.body));
  assert.deepEqual(via(w), [null, 'north_repeater']);
  // the usual repeater goes offline: the spare is used; both offline: another fleet's repeater is online and never used
  w.b.action('set-reachability', { device: 'north_repeater', value: 'offline' });
  w.b.action('set-reachability', { device: 'north_repeater_spare', value: 'online' });
  assert.equal(w.send('att_3', 'spare').body.status_evidence.relay_origin.label, SPARE);
  w.b.action('set-reachability', { device: 'north_repeater_spare', value: 'offline' });
  assert.equal(w.b.online.get('south_repeater'), true);
  const none = w.send('att_4', 'nobody');
  assert.deepEqual([none.status, none.body.status, none.body.status_evidence.detail, none.body.status_evidence.relay_origin], [201, 'failed', 'no_eligible_relay: Alice (synthetic)', null]);
  assert.ok(via(w).every((v) => v !== 'south_repeater'));
  assert.deepEqual(w.b.invariantErrors(), []);
  assert.equal(w.history().filter((m) => m.content.text === 'nobody').length, 0);
});

test('a repeater of another fleet never carries a send, and each fleet\'s users are carried by their own fleet\'s repeater', () => {
  const w = world();
  w.b.action('sign-in', { client: 'c', user: 'carol' });
  const c = (operation, rest = {}) => w.b.handle('c', { operation, ...rest });
  const me = c('listIdentities').body.items[0].id;
  const south = c('listChannels').body.items.find((x) => x.name === 'Ops (synthetic)').id;
  const send = (att, text) => c('createSendAttempt', { headers: { 'Idempotency-Key': att }, body: { client_draft_id: `d_${att}`, client_attempt_id: att, identity_id: me, target: { kind: 'channel', id: south }, content: { kind: 'text', text } } });
  down(w, 'carol_companion');
  assert.equal(send('att_1', 'south').body.status_evidence.relay_origin.label, 'South repeater (synthetic)');
  w.b.action('set-reachability', { device: 'south_repeater', value: 'offline' });
  // the north repeater is online, and carol is south: nothing eligible
  assert.equal(w.b.online.get('north_repeater'), true);
  const r = send('att_2', 'south again');
  assert.deepEqual([r.body.status, r.body.status_evidence.relay_origin], ['failed', null]);
  assert.deepEqual(via(w), ['south_repeater']);
  const opts = c('getSendOptions', { query: { identity_id: me, target_kind: 'channel', target_id: south } }).body.paths;
  assert.deepEqual([opts.backend.reason, opts.relay.reason], ['no_eligible_relay', 'no_eligible_relay']);
});

test('the options and the send agree in every state, and no state sends more than one transmission', () => {
  const states = [
    ['own online', () => {}, 'available', 'own_companion_available', 'transmitted', null],
    ['own offline, repeater online', (w) => down(w), 'available', null, 'transmitted', NORTH],
    ['own offline, no repeater', (w) => { down(w); w.b.action('set-reachability', { device: 'north_repeater', value: 'offline' }); }, 'unavailable', 'no_eligible_relay', 'failed', null],
    ['own offline, repeater out of duty', (w) => { down(w); w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'exhausted' }); }, 'available', null, 'duty_held', NORTH],
  ];
  for (const [name, setup, backendState, relayReason, status, label] of states) {
    const w = world();
    setup(w);
    const o = w.options().body.paths;
    assert.equal(o.backend.state, backendState, name);
    assert.equal(o.relay.reason, name === 'own offline, no repeater' ? 'no_eligible_relay' : relayReason, name);
    assert.equal(o.relay.state, name === 'own online' || name === 'own offline, no repeater' ? 'unavailable' : 'available', name);
    assert.equal(o.backend.reason, backendState === 'unavailable' ? 'no_eligible_relay' : null, name);
    const s = w.send('att_1', 'agree');
    assert.deepEqual([s.status, s.body.status, s.body.status_evidence.relay_origin?.label ?? null], [201, status, label], name);
    assert.ok(w.b.radio.length <= 1, name);
    assert.deepEqual(w.b.invariantErrors(), [], name);
  }
});

test('a held relayed attempt is transmitted once when its repeater has time, through that repeater, and is not listed until then', () => {
  const w = world();
  down(w);
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'exhausted' });
  const s = w.send('att_1', 'held');
  assert.deepEqual([s.body.status, s.body.status_evidence.detail], ['duty_held', `duty_cycle_hold: ${NORTH}`]);
  assert.ok(schemaValidator('SendAttempt')(s.body));
  assert.equal(w.history().filter((m) => m.content.text === 'held').length, 0);
  w.b.action('transmit-pending', {});
  assert.equal(w.b.radio.length, 0);
  up(w, 'alice_companion');
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.deepEqual(via(w), ['north_repeater']);
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.equal(w.b.radio.length, 1);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: s.body.id } }).body.status, 'transmitted');
  assert.equal(w.send('att_1', 'held').status, 200);
  assert.equal(w.b.radio.length, 1);
  assert.equal(w.history().filter((m) => m.content.text === 'held' && m.relay_origin.label === NORTH).length, 1);
  // with transmission held, a released attempt waits for the switch like any other
  const h = world();
  down(h);
  h.b.action('set-duty-cycle', { device: 'north_repeater', value: 'exhausted' });
  h.b.action('set-switch', { switch: 'transmission', value: 'held' });
  const t = h.send('att_1', 'held twice');
  h.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.deepEqual([h.b.radio.length, h.call('getSendAttempt', { path: { attempt_id: t.body.id } }).body.status], [0, 'queued']);
  h.b.action('transmit-pending', {});
  assert.deepEqual(via(h), ['north_repeater']);
});

test('an attempt is never moved: a failed one stays failed when a repeater returns, and a repeat is the same attempt', () => {
  const w = world();
  down(w);
  w.b.action('set-reachability', { device: 'north_repeater', value: 'offline' });
  const failed = w.send('att_1', 'failed once');
  assert.equal(failed.body.status, 'failed');
  w.b.action('set-reachability', { device: 'north_repeater', value: 'online' });
  const again = w.send('att_1', 'failed once');
  assert.deepEqual([again.status, again.body.id, again.body.status], [200, failed.body.id, 'failed']);
  assert.equal(w.b.radio.length, 0);
  assert.equal(w.send('att_2', 'failed once').body.status, 'transmitted');
  assert.equal(w.b.radio.length, 1);
});

test('the history names the origin, and an echo or an acknowledgement changes neither it nor the count of messages', () => {
  const w = world();
  down(w);
  const s = w.send('att_1', 'relayed dm');
  const [m] = outbound(w, 'relayed dm');
  assert.deepEqual(m.relay_origin, s.body.status_evidence.relay_origin);
  assert.ok(schemaValidator('Message')(m));
  w.b.action('observe-echo', { packet_hash: m.packet_hash });
  w.b.action('observe-ack', { packet_hash: m.packet_hash });
  const [n] = outbound(w, 'relayed dm');
  assert.equal(outbound(w, 'relayed dm').length, 1);
  assert.deepEqual([n.message_id, n.heard.count, n.relay_origin], [m.message_id, 1, m.relay_origin]);
  assert.equal(w.call('getSendAttempt', { path: { attempt_id: s.body.id } }).body.status, 'acked');
  assert.deepEqual(w.call('getSendAttempt', { path: { attempt_id: s.body.id } }).body.status_evidence.relay_origin, m.relay_origin);
  assert.equal(w.report('att_1', 'relayed dm').status, 409);
});

test('an identity that may not send, a contact that is not held and a switched-off Backend are refused as before and offer no relay', () => {
  const w = world();
  down(w);
  const rx = w.options({ identity: w.idn('alice_rx') }).body.paths;
  assert.deepEqual([rx.backend.reason, rx.relay], ['identity_receive_only', { state: 'unavailable', reason: 'identity_receive_only' }]);
  const refused = w.send('att_1', 'rx', { identity: w.idn('alice_rx') });
  assert.deepEqual([refused.status, refused.body.code], [403, 'identity_receive_only']);
  const dan = w.call('listContacts').body.items.find((c) => c.display_name === 'Dan (synthetic)').id;
  const o = w.call('getSendOptions', { query: { identity_id: w.idn('alice_id'), target_kind: 'contact', target_id: dan } }).body.paths;
  assert.deepEqual([o.backend.reason, o.relay.reason], ['contact_not_held', 'contact_not_held']);
  const d = w.call('createSendAttempt', { headers: { 'Idempotency-Key': 'att_d' }, body: { client_draft_id: 'd', client_attempt_id: 'att_d', identity_id: w.idn('alice_id'), target: { kind: 'contact', id: dan }, content: { kind: 'text', text: 'dan' } } });
  assert.deepEqual([d.body.status, d.body.status_evidence.detail, d.body.status_evidence.relay_origin], ['failed', 'contact_not_held: Dan (synthetic)', null]);
  w.b.action('set-switch', { switch: 'sending', value: 'off' });
  assert.deepEqual([w.options().body.paths.relay, w.send('att_2', 'off').status], [{ state: 'unavailable', reason: 'sending_disabled' }, 403]);
  assert.equal(w.b.radio.length, 0);
});

test('a relayed packet has the budget of any other and a refusal before dispatch records nothing', () => {
  const w = world();
  const own = w.options().body.budget;
  down(w);
  assert.deepEqual(w.options().body.budget, own);
  const over = w.send('att_1', 'x'.repeat(own.max_bytes + 1));
  assert.deepEqual([over.status, over.body.code], [422, 'over_budget']);
  assert.equal(w.send('att_2', 'y'.repeat(own.max_bytes)).body.status, 'transmitted');
  assert.equal(w.b.radio.length, 1);
});

test('an older client and an older Backend are unaffected: the new members are extras, and without the relay path nothing changes', () => {
  const nu = world();
  const draft12 = world({ relay: false });
  const draft11 = world({ extensions: false });
  assert.equal(draft12.options().body.paths.relay, undefined);
  const strip = (x) => { const y = JSON.parse(JSON.stringify(x)); delete y.status_evidence?.relay_origin; delete y.relay_origin; if (y.paths) delete y.paths.relay; return y; };
  for (const offline of [false, true]) {
    for (const w of [nu, draft12, draft11]) if (offline) down(w);
    const answers = [nu, draft12].map((w) => w.send(`att_${offline}`, 'same'));
    const same = (x) => { const y = strip(x); delete y.id; delete y.scope_id; return y; }; // ids are minted per Backend
    assert.deepEqual(same(answers[0].body), same(answers[1].body));
    assert.equal(answers[1].body.status_evidence.relay_origin, undefined);
    assert.equal(draft11.send(`att_${offline}`, 'same').status, 201);
    assert.equal(strip(nu.history().find((m) => m.content.text === 'same' && m.attempt_id === answers[0].body.id)).relay_origin, undefined);
    assert.ok(draft12.history().every((m) => m.relay_origin === undefined));
    assert.ok(draft11.history().every((m) => m.relay_origin === undefined));
    assert.deepEqual(Object.keys(nu.call('getSession').body.capabilities), Object.keys(draft12.call('getSession').body.capabilities));
  }
  // a Backend without the relay path sends through the own Companion as it always did, offline or not
  assert.deepEqual(via(draft12), [null, null]);
  assert.equal(draft12.b.radio.length, 2);
  assert.ok(nu.b.radio[1].via);
});

test('the relay members are optional, strict and valid, and no required member or older status changed', () => {
  const s = doc.components.schemas;
  assert.deepEqual(s.SendAttempt.required, ['id', 'client_attempt_id', 'path', 'identity_id', 'status', 'status_evidence', 'created_at', 'updated_at']);
  assert.deepEqual(s.SendAttempt.properties.status_evidence.required, ['accepted_at', 'source']);
  assert.equal(s.SendAttempt.properties.path.const, 'backend');
  assert.deepEqual(s.Message.required, ['message_id', 'conversation_id', 'identity_id', 'direction', 'source_path', 'observed_at', 'content']);
  assert.deepEqual(s.SendOptions.properties.paths.required, ['backend', 'direct']);
  assert.deepEqual(s.SendOptions.required, ['identity_id', 'target', 'send_authorization', 'scope_id', 'scopes', 'budget', 'paths', 'as_of']);
  assert.deepEqual(s.SendStatus.enum, ['queued', 'duty_held', 'transmitted', 'acked', 'timed_out', 'failed', 'unknown']);
  assert.ok(s.SendAttempt.properties.status_evidence.properties.relay_origin && s.Message.properties.relay_origin);
  const origin = schemaValidator('RelayOrigin');
  assert.ok(origin({ id: 'ref_1', label: 'Hill (synthetic)' }));
  for (const bad of [{ id: 'ref_1' }, { label: 'x' }, { id: 'ref_1', label: 'x', fleet: 'north' }, { id: '', label: 'x' }, null]) assert.ok(!origin(bad), JSON.stringify(bad));
  const w = world();
  down(w);
  const sent = w.send('att_1', 'valid');
  assert.ok(schemaValidator('SendAttempt')(sent.body));
  const bad = JSON.parse(JSON.stringify(sent.body));
  bad.status_evidence.relay_origin = { id: 'r', label: 'x', fleet: 'north' };
  assert.ok(!schemaValidator('SendAttempt')(bad));
  const so = w.options().body;
  assert.ok(schemaValidator('SendOptions')(so));
  for (const mut of [(x) => { x.paths.relay.reason = 'busy'; }, (x) => { x.paths.relay.state = 'maybe'; }, (x) => { delete x.paths.relay.reason; }, (x) => { x.paths.relay.origin = 'north'; }, (x) => { x.paths.backend.reason = 'busy'; }]) {
    const x = JSON.parse(JSON.stringify(so));
    mut(x);
    assert.ok(!schemaValidator('SendOptions')(x));
  }
  const noRelay = JSON.parse(JSON.stringify(so));
  delete noRelay.paths.relay;
  assert.ok(schemaValidator('SendOptions')(noRelay));
  // every relay reason the reference gives is one the document lists
  const reasons = doc.components.schemas.SendOptions.properties.paths.properties.relay.properties.reason.enum;
  for (const r of ['own_companion_available', 'no_eligible_relay', 'sending_disabled', 'identity_receive_only', 'identity_device_absent', 'contact_not_held', null]) assert.ok(reasons.includes(r), String(r));
  assert.ok(doc.components.schemas.SendOptions.properties.paths.properties.backend.properties.reason.enum.includes('no_eligible_relay'));
});

test('the invariants fail a relay through another fleet\'s repeater, through a device that is not a repeater, and through an offline own Companion', () => {
  const w = world();
  down(w);
  w.send('att_1', 'ok');
  assert.deepEqual(w.b.invariantErrors(), []);
  const key = w.b.radio[0].key;
  w.b.radio[0].via = 'south_repeater';
  assert.ok(w.b.invariantErrors().some((m) => m.includes('not a repeater of the sender')));
  w.b.radio[0].via = 'dora_companion';
  assert.ok(w.b.invariantErrors().some((m) => m.includes('not a repeater of the sender')));
  w.b.radio[0].via = null;
  assert.ok(w.b.invariantErrors().some((m) => m.includes('offline')), key);
});

test('the world has repeaters in two fleets, one of them offline, and the actions refuse a device it does not have', () => {
  const reps = Object.entries(WORLD.devices).filter(([, d]) => d.role === 'repeater');
  assert.ok(reps.length >= 3);
  assert.ok(reps.every(([, d]) => WORLD.fleets.includes(d.fleet)));
  assert.deepEqual([...new Set(reps.map(([, d]) => d.fleet))].sort(), ['north', 'south']);
  assert.ok(reps.some(([, d]) => d.reachable === false) && reps.some(([, d]) => d.reachable === true && d.fleet === 'south'));
  assert.equal(new Set(reps.map(([, d]) => d.label)).size, reps.length);
  const w = world();
  assert.throws(() => w.b.action('set-reachability', { device: 'nowhere', value: 'offline' }));
  assert.throws(() => w.b.action('set-duty-cycle', { device: 'alice_companion', value: 'exhausted' }));
  for (const name of ['set-reachability', 'set-duty-cycle']) assert.ok(worlds.actions[name]);
});

test('the validator fails when no case asserts a relay reason, a held attempt or a relay action', () => {
  const drop = (needle) => withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !JSON.stringify(c).includes(needle)); wr(`cases/${g}.json`, f); } });
  assert.ok(drop('own_companion_available').messages.some((m) => m.includes('no case asserts the relay reason own_companion_available')));
  assert.ok(drop('no_eligible_relay').messages.some((m) => m.includes('no case asserts the relay reason no_eligible_relay')));
  assert.ok(drop('duty_held').messages.some((m) => m.includes('no case asserts a held attempt')));
  assert.ok(drop('set-duty-cycle').messages.some((m) => m.includes('no case uses the action set-duty-cycle')));
  assert.ok(drop('set-reachability').messages.some((m) => m.includes('no case uses the action set-reachability')));
  assert.ok(drop('relay_origin').messages.some((m) => m.includes('no case asserts the member relay_origin')));
});

// ---- held attempts: release, loss, eligibility, preference, lifetime, "already heard"
const holdOne = (w, text = 'held', att = 'att_h') => {
  down(w);
  w.b.action('set-switch', { switch: 'transmission', value: 'held' });
  const s = w.send(att, text);
  assert.equal(s.body.status, 'queued');
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'exhausted' });
  w.b.action('transmit-pending', {});
  w.b.action('set-switch', { switch: 'transmission', value: 'on' });
  const got = w.call('getSendAttempt', { path: { attempt_id: s.body.id } }).body;
  assert.equal(got.status, 'duty_held');
  return s.body.id;
};
const statusOf = (w, id) => w.call('getSendAttempt', { path: { attempt_id: id } }).body;

test('a refusal after dispatch holds the attempt with a lifetime, and a send is never required to know the repeater\'s time beforehand', () => {
  const w = world();
  const id = holdOne(w);
  const a = statusOf(w, id);
  assert.match(a.expires_at, /^20\d\d-/);
  assert.ok(schemaValidator('SendAttempt')(a));
  assert.equal(a.status_evidence.detail, `duty_cycle_hold: ${NORTH}`);
  assert.equal(w.history().filter((m) => m.content.text === 'held').length, 0);
  assert.equal(w.b.radio.length, 0);
  // without the relay path or while not held there is no lifetime
  const own = world();
  assert.equal(own.send('att_1', 'x').body.expires_at, undefined);
  const old = world({ relay: false });
  assert.equal(old.send('att_1', 'x').body.expires_at, undefined);
});

test('a held attempt is released only when its repeater is online, has time and is still owned by the fleet', () => {
  const w = world();
  const id = holdOne(w);
  w.b.action('set-reachability', { device: 'north_repeater', value: 'offline' });
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.equal(statusOf(w, id).status, 'duty_held');
  assert.equal(w.b.radio.length, 0);
  w.b.action('transmit-pending', {}); // sending what is pending never sends what is held
  assert.deepEqual([statusOf(w, id).status, w.b.radio.length], ['duty_held', 0]);
  w.b.action('set-reachability', { device: 'north_repeater', value: 'online' });
  assert.equal(statusOf(w, id).status, 'transmitted');
  assert.deepEqual(via(w), ['north_repeater']);
  assert.equal(statusOf(w, id).expires_at, undefined);
  // online with no time: still held, and time alone releases it
  const v = world();
  const id2 = holdOne(v);
  v.b.action('set-reachability', { device: 'north_repeater', value: 'offline' });
  v.b.action('set-reachability', { device: 'north_repeater', value: 'online' });
  assert.equal(statusOf(v, id2).status, 'duty_held');
  v.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.equal(statusOf(v, id2).status, 'transmitted');
  assert.equal(v.b.radio.length, 1);
});

test('a held attempt whose lifetime ends is failed relay_lost, never transmitted or moved, and a repeater that is no longer owned fails it too', () => {
  const w = world();
  const id = holdOne(w);
  w.b.action('set-reachability', { device: 'north_repeater_spare', value: 'online' });
  w.b.action('expire-held', {});
  const a = statusOf(w, id);
  assert.deepEqual([a.status, a.status_evidence.detail, a.status_evidence.relay_origin.label, a.expires_at], ['failed', `relay_lost: ${NORTH}`, NORTH, undefined]);
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.equal(statusOf(w, id).status, 'failed');
  assert.equal(w.b.radio.length, 0);
  assert.equal(w.history().filter((m) => m.content.text === 'held').length, 0);
  const v = world();
  const id2 = holdOne(v);
  v.b.action('set-owner', { device: 'north_repeater', fleet: 'south' });
  v.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.deepEqual([statusOf(v, id2).status, statusOf(v, id2).status_evidence.detail], ['failed', `relay_no_longer_eligible: ${NORTH}`]);
  assert.equal(v.b.radio.length, 0);
  assert.deepEqual(v.b.invariantErrors(), []);
  // shared (owned by no fleet of the world) is the same
  const s = world();
  const id3 = holdOne(s);
  s.b.action('set-owner', { device: 'north_repeater', fleet: 'shared' });
  s.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.equal(statusOf(s, id3).status_evidence.detail, `relay_no_longer_eligible: ${NORTH}`);
});

test('a repeater that is only shared into the fleet is never eligible, however it is online; ownership moves with the action', () => {
  const w = world();
  down(w);
  for (const d of ['north_repeater', 'south_repeater']) w.b.action('set-reachability', { device: d, value: 'offline' });
  w.b.action('set-reachability', { device: 'shared_repeater', value: 'online' });
  assert.equal(w.b.eligibleRelays('alice').length, 0);
  assert.equal(w.options().body.paths.relay.reason, 'no_eligible_relay');
  assert.equal(w.send('att_1', 'x').body.status, 'failed');
  // the south fleet owns it, so carol may use it; moving it to the north fleet makes it eligible for alice
  assert.deepEqual(w.b.eligibleRelays('carol'), ['shared_repeater']);
  w.b.action('set-owner', { device: 'shared_repeater', fleet: 'north' });
  assert.deepEqual(w.b.eligibleRelays('alice'), ['shared_repeater']);
  assert.equal(w.b.eligibleRelays('carol').length, 0);
});

test('a repeater known to have no time is not preferred, and the options say so; a repeater that has time again is plain available', () => {
  const w = world();
  const id = holdOne(w);
  assert.deepEqual(w.options().body.paths.relay, { state: 'available', reason: 'duty_cycle_hold' });
  assert.equal(w.options().body.paths.backend.state, 'available');
  w.b.action('set-reachability', { device: 'north_repeater_spare', value: 'online' });
  assert.deepEqual(w.options().body.paths.relay, { state: 'available', reason: null });
  assert.equal(w.send('att_2', 'next').body.status_evidence.relay_origin.label, SPARE);
  w.b.action('set-reachability', { device: 'north_repeater_spare', value: 'offline' });
  assert.equal(w.options().body.paths.relay.reason, 'duty_cycle_hold');
  assert.equal(w.send('att_3', 'again').body.status, 'duty_held');
  w.b.action('set-duty-cycle', { device: 'north_repeater', value: 'open' });
  assert.deepEqual(w.options().body.paths.relay, { state: 'available', reason: null });
  assert.equal(statusOf(w, id).status, 'transmitted');
  // a repeater that restarts has no time until it has run: it stays known to be out of it
  const r = world();
  holdOne(r);
  r.b.action('set-reachability', { device: 'north_repeater', value: 'offline' });
  r.b.action('set-reachability', { device: 'north_repeater', value: 'online' });
  assert.equal(r.options().body.paths.relay.reason, 'duty_cycle_hold');
  assert.ok(schemaValidator('SendOptions')(r.options().body));
});

test('"already heard" is not a failure: the attempt is transmitted, one message holds the hash and counts the hearing', () => {
  const w = world();
  down(w);
  w.b.action('set-already-heard', { device: 'north_repeater' });
  const s = w.send('att_1', 'on air');
  assert.deepEqual([s.body.status, s.body.status_evidence.relay_origin.label], ['transmitted', NORTH]);
  const ms = outbound(w, 'on air');
  assert.equal(ms.length, 1);
  assert.equal(ms[0].heard.count, 1);
  w.b.action('observe-echo', { packet_hash: ms[0].packet_hash });
  assert.deepEqual([outbound(w, 'on air').length, outbound(w, 'on air')[0].heard.count], [1, 2]);
  // it applies to the next send only
  assert.equal(w.send('att_2', 'later').body.status, 'transmitted');
  assert.equal(outbound(w, 'later')[0].heard.count, 0);
  assert.throws(() => w.b.action('set-already-heard', { device: 'alice_companion' }));
});

test('the validator fails when no case asserts the lifetime, a held failure detail or a new action', () => {
  const drop = (needle) => withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !JSON.stringify(c).includes(needle)); wr(`cases/${g}.json`, f); } });
  assert.ok(drop('expires_at').messages.some((m) => m.includes('no case asserts the member expires_at')));
  assert.ok(drop('relay_lost').messages.some((m) => m.includes('no case asserts the failure detail relay_lost')));
  assert.ok(drop('relay_no_longer_eligible').messages.some((m) => m.includes('no case asserts the failure detail relay_no_longer_eligible')));
  assert.ok(drop('set-owner').messages.some((m) => m.includes('no case uses the action set-owner')));
  assert.ok(drop('expire-held').messages.some((m) => m.includes('no case uses the action expire-held')));
  assert.ok(drop('set-already-heard').messages.some((m) => m.includes('no case uses the action set-already-heard')));
  assert.ok(drop('duty_cycle_hold').messages.some((m) => m.includes('no case asserts the relay reason duty_cycle_hold')));
});
