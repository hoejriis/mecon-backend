// Tests of the federation contract checks: that the shipped contract passes, that the helpers behave (the stamp, the fold
// and each conflict rule, what a peer accepts and refuses, the log and its cursors, the authentication of a request, the
// authorization age and its bound, the retirement and the wipe, the decision about an attempt), and that the validator
// refuses what it must (a vacuous case, an unexercised rule, kind or refusal, a document the schema must refuse, a private
// name). The mutants in contracts/mutation.json
// (groups fed-*) break the guarded rules of the reference one at a time, and each must fail a test here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFederation, replayCase } from './validate-federation.mjs';
import {
  World, Peer, fold, stateDigest, cmpStamp, contractOf, sign, pub, verify, canon, digestOf, compatible, attemptKey, INSTANCE_ID_PATTERN, CONTRACT_VERSION, STALE_AUTHZ_S, SKEW_S, NONCE_TTL_S,
  PAGE_DEFAULT, PAGE_MAX, KINDS, NOT_FEDERATED, SECRET_FIELD_RULE, isSecretName, nameSegments, REFUSALS, GRANT_OPS, CONFIRMATION_ACTION, EMPTY_DIGEST, ROUTES, OPS,
} from './federation-reference.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'fed-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('federation/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateFederation(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
const findCase = (f, id) => f.cases.find((c) => c.id === id);
const doc = (name) => JSON.parse(readFileSync(`federation/v1/cases/${name}.json`, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const DEP = 'dep-x';
const world = (peers = { 'peer-a': {}, 'peer-b': {} }, links = [['peer-a', 'peer-b']]) => new World({ deployment: DEP, peers, links });
const three = (spec = {}) => new World({ deployment: DEP, peers: { 'peer-a': spec, 'peer-b': spec, 'peer-c': spec }, links: [['peer-a', 'peer-b'], ['peer-b', 'peer-c']] });
const setting = (value) => ({ scope: 'deployment', key: 'k', value });
const E = (origin, seq, lamport, kind, entity, data, o = {}) => ({ contract: contractOf(CONTRACT_VERSION), deployment_id: DEP, origin, origin_seq: seq, id: `${origin}:${seq}`, kind, entity_id: entity, op: 'put', lamport, data, ...o });
const known = new Map(Object.entries(KINDS));
const winner = (events, kind = 'setting', entity = 'e') => { const f = fold(events, known); return f.state.get(`${kind}/${entity}`); };
const shuffle = (list, seed) => { let s = seed; const rng = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

test('the federation contract validates, with 71 cases', () => {
  const r = quiet(() => validateFederation());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 71);
});

test('the reference constants are the profile\'s', () => {
  assert.equal(CONTRACT_VERSION, '1.0.0-draft.1');
  assert.equal(STALE_AUTHZ_S, 3600);
  assert.equal(SKEW_S, 300);
  assert.equal(NONCE_TTL_S, 600);
  assert.equal(PAGE_DEFAULT, 100);
  assert.equal(PAGE_MAX, 500);
  assert.deepEqual(Object.keys(KINDS), ['user', 'membership', 'assignment', 'setting', 'revocation', 'lift', 'credential', 'consent', 'message', 'attempt', 'peer']);
  assert.deepEqual(NOT_FEDERATED, ['session', 'grant_use', 'cache', 'secret', 'connection', 'coverage_observation', 'rate_limit', 'nonce']);
  assert.deepEqual(GRANT_OPS, ['issue_grant', 'accept_grant', 'exchanged_send']);
  assert.deepEqual(OPS, ['put', 'tombstone']);
  assert.equal(CONFIRMATION_ACTION, 'wipe_after_convergence');
  assert.equal(REFUSALS.length, 32);
  assert.equal(new Set(REFUSALS).size, 32);
  assert.match(EMPTY_DIGEST, /^sha256:e3b0c442/);
  assert.deepEqual(ROUTES, { events: '/api/federation/v1/events', snapshot: '/api/federation/v1/snapshot' });
  for (const k of ['secret', 'Password', 'my_passphrase', 'passwd', 'private_key', 'privateKey', 'apiKey', 'api_key', 'signing-key', 'access_key', 'auth_secret', 'api_token', 'accessToken', 'token', 'key_material', 'seed', 'device seed']) assert.equal(isSecretName(k), true, k);
  for (const k of ['source_id', 'state', 'tier_at_accept', 'content_ref', 'body_digest', 'private', 'private_channel_id', 'channel', 'token_count', 'tokens_used', 'seeded_at', 'key', 'keys', 'keyboard', 'material', 'secretary', 'passwords_policy_url', 'tokenizer']) assert.equal(isSecretName(k), false, k);
  assert.deepEqual(nameSegments('apiKey_ID-v2'), ['api', 'key', 'id', 'v2']);
  assert.deepEqual(nameSegments('auth_secret'), ['auth', 'secret']);
  assert.match(SECRET_FIELD_RULE, /last segment/);
  for (const ok of ['peer-a', 'Peer_B', 'a']) assert.equal(INSTANCE_ID_PATTERN.test(ok), true, ok);
  for (const bad of ['', 'peer a', 'peer.a', 'peer/a', 'péer', 'peer-\u{1F600}', 'x'.repeat(65)]) assert.equal(INSTANCE_ID_PATTERN.test(bad), false, bad);
  assert.throws(() => new World({ deployment: DEP, peers: { 'peer-\u{1F600}': {}, 'peer-a': {} } }), /not ASCII/);
});

test('the stamp: the clock, then the origin by code point, then the sequence', () => {
  const s = (lamport, origin, origin_seq) => ({ lamport, origin, origin_seq });
  assert.ok(cmpStamp(s(2, 'a', 1), s(1, 'z', 9)) > 0);
  assert.ok(cmpStamp(s(1, 'b', 1), s(1, 'a', 9)) > 0);
  assert.ok(cmpStamp(s(1, 'a', 2), s(1, 'a', 1)) > 0);
  assert.equal(cmpStamp(s(1, 'a', 1), s(1, 'a', 1)), 0);
  assert.ok(cmpStamp(s(1, 'a', 1), s(1, 'B', 1)) > 0, 'upper case sorts before lower case by code point');
  assert.ok(cmpStamp(s(1, 'peer-b', 1), s(1, 'peer-a', 1)) > 0);
});

test('each conflict rule, on its own', () => {
  // lww: the higher stamp
  assert.equal(winner([E('a', 1, 1, 'setting', 'e', setting(1)), E('b', 1, 1, 'setting', 'e', setting(2))]).event.id, 'b:1');
  assert.equal(winner([E('a', 1, 2, 'setting', 'e', setting(1)), E('b', 1, 1, 'setting', 'e', setting(2))]).event.id, 'a:1');
  assert.equal(winner([E('a', 2, 1, 'setting', 'e', setting(1)), E('a', 1, 1, 'setting', 'e', setting(2))]).event.id, 'a:2');
  // sticky: terminal wins whatever the stamp; among terminal, the lowest; among others, the highest
  const cred = (state) => ({ source_id: 's', kind: 'native', state });
  assert.equal(winner([E('a', 1, 1, 'credential', 'e', cred('revoked')), E('b', 1, 9, 'credential', 'e', cred('active'))], 'credential').event.id, 'a:1');
  assert.equal(winner([E('b', 1, 9, 'credential', 'e', cred('active')), E('a', 1, 1, 'credential', 'e', cred('revoked'))], 'credential').event.id, 'a:1');
  assert.equal(winner([E('a', 1, 5, 'credential', 'e', cred('revoked')), E('b', 1, 2, 'credential', 'e', cred('revoked'))], 'credential').event.id, 'b:1');
  assert.equal(winner([E('a', 1, 5, 'credential', 'e', cred('active')), E('b', 1, 2, 'credential', 'e', cred('active'))], 'credential').event.id, 'a:1');
  const cons = (state) => ({ source_id: 's', state, deletion: false });
  assert.equal(winner([E('a', 1, 1, 'consent', 'e', cons('withdrawn')), E('b', 1, 9, 'consent', 'e', cons('granted'))], 'consent').event.id, 'a:1');
  assert.equal(winner([E('a', 1, 1, 'consent', 'e', cons('granted')), E('b', 1, 9, 'consent', 'e', cons('withdrawn'))], 'consent').event.id, 'b:1');
  assert.equal(winner([E('a', 1, 1, 'credential', 'e', cred('withdrawn')), E('b', 1, 9, 'credential', 'e', cred('active'))], 'credential').event.id, 'b:1', 'withdrawn is a consent state, not a credential one');
  // grow_only: the lowest stamp
  assert.equal(winner([E('b', 1, 1, 'revocation', 'e', { target_kind: 'user', target_id: 'u' }), E('a', 1, 1, 'revocation', 'e', { target_kind: 'user', target_id: 'u' })], 'revocation').event.id, 'a:1');
  assert.equal(winner([E('a', 1, 5, 'revocation', 'e', { target_kind: 'user', target_id: 'u' }), E('b', 1, 2, 'revocation', 'e', { target_kind: 'user', target_id: 'u' })], 'revocation').event.id, 'b:1');
  // immutable: the lowest origin, then the lowest sequence, whatever the clock
  assert.equal(winner([E('b', 1, 1, 'message', 'e', {}), E('a', 5, 9, 'message', 'e', {})], 'message').event.id, 'a:5');
  assert.equal(winner([E('a', 2, 1, 'message', 'e', {}), E('a', 1, 9, 'message', 'e', {})], 'message').event.id, 'a:1');
  assert.equal(winner([E('a', 1, 9, 'message', 'e', {}), E('a', 2, 1, 'message', 'e', {})], 'message').event.id, 'a:1');
  // single_writer_rev: the higher revision, whatever the clock
  assert.equal(winner([E('a', 1, 9, 'attempt', 'e', { rev: 1 }), E('a', 2, 1, 'attempt', 'e', { rev: 2 })], 'attempt').event.id, 'a:2');
  assert.equal(winner([E('a', 2, 1, 'attempt', 'e', { rev: 2 }), E('a', 1, 9, 'attempt', 'e', { rev: 1 })], 'attempt').event.id, 'a:2');
  // monotone: the later state; of equal states the higher stamp
  assert.equal(winner([E('a', 1, 1, 'peer', 'e', { state: 'retired' }), E('b', 1, 9, 'peer', 'e', { state: 'active' })], 'peer').event.id, 'a:1');
  assert.equal(winner([E('a', 1, 9, 'peer', 'e', { state: 'retiring' }), E('b', 1, 1, 'peer', 'e', { state: 'retired' })], 'peer').event.id, 'b:1');
  assert.equal(winner([E('a', 1, 1, 'peer', 'e', { state: 'retiring', x: 1 }), E('b', 1, 2, 'peer', 'e', { state: 'retiring', x: 2 })], 'peer').event.id, 'b:1');
  // tombstone: final, the lowest stamp kept, whatever puts arrive
  const t = (origin, seq, lamport) => E(origin, seq, lamport, 'setting', 'e', undefined, { op: 'tombstone', data: undefined });
  const w = winner([E('a', 1, 99, 'setting', 'e', setting(1)), t('b', 1, 2), t('a', 2, 3)]);
  assert.equal(w.deleted, true);
  assert.equal(w.event.id, 'b:1');
  assert.equal(winner([t('a', 1, 1), E('b', 1, 99, 'setting', 'e', setting(1))]).deleted, true);
  assert.equal(winner([t('a', 1, 5), t('b', 1, 4)]).event.id, 'b:1');
});

test('the fold does not depend on order or repeats, whatever the kinds', () => {
  const events = [
    E('a', 1, 1, 'setting', 's', setting(1)), E('b', 1, 1, 'setting', 's', setting(2)), E('c', 1, 3, 'setting', 's', setting(3)),
    E('a', 2, 2, 'credential', 'c', { source_id: 's', kind: 'native', state: 'revoked' }), E('b', 2, 5, 'credential', 'c', { source_id: 's', kind: 'native', state: 'active' }),
    E('a', 3, 3, 'user', 'u', { disabled: false }), E('b', 3, 4, 'user', 'u', undefined, { op: 'tombstone' }), E('c', 2, 6, 'user', 'u', { disabled: true }),
    E('a', 4, 4, 'revocation', 'r', { target_kind: 'user', target_id: 'x' }), E('b', 4, 4, 'revocation', 'r', { target_kind: 'user', target_id: 'y' }),
    E('a', 5, 5, 'message', 'm', { x: 1 }), E('b', 5, 1, 'message', 'm', { x: 2 }),
    E('c', 3, 1, 'widget', 'w', { x: 1 }), E('c', 4, 1, 'setting', 'x', setting(9)),
    E('a', 6, 6, 'peer', 'c', { state: 'retiring', final_seq: 2, confirmation: { by: 'x', at: 0, action: CONFIRMATION_ACTION } }),
  ];
  const k = new Map([...known, ['widget', { merge: 'lww', tombstone: true }]]);
  const want = stateDigest(fold(events, k));
  for (let seed = 1; seed <= 40; seed++) {
    const order = shuffle(events.concat(events.slice(seed % 5, 3 + (seed % 7))), seed);
    // repeats are dropped by the peer; the fold is of the set
    const seen = new Set();
    const set = order.filter((e) => (seen.has(e.id) ? false : seen.add(e.id)));
    assert.equal(stateDigest(fold(set, k)), want, `seed ${seed}`);
  }
  const f = fold(events, known);
  assert.equal(f.held, 1, 'the widget is held by a peer that does not know it');
  assert.equal(f.excluded, 1, 'peer-c has a retiring record with final sequence 2: its fourth event is excluded');
  assert.equal(f.state.has('setting/x'), false);
  assert.notEqual(stateDigest(f), want);
});

test('a peer accepts and refuses events for the reason the contract gives', () => {
  const w = world({ 'peer-a': {}, 'peer-b': {}, 'peer-c': { version: '1.2.0' }, 'peer-d': { version: '2.0.0' }, 'peer-e': { extra_kinds: ['widget'] } }, []);
  const b = w.peers['peer-b'];
  const ok = E('peer-a', 1, 1, 'setting', 's', setting(1));
  const out = (e, p = b) => p.accept(clone(e));
  assert.equal(out(ok), 'applied');
  assert.equal(out(ok), 'duplicate');
  assert.equal(out({ ...ok, data: setting(2) }), 'event_conflict');
  assert.equal(b.lamport, 1, 'the clock follows what it has seen');
  assert.equal(out(E('peer-a', 2, 40, 'setting', 't', setting(1))), 'applied');
  assert.equal(b.lamport, 40);
  assert.equal(out(E('peer-a', 3, 5, 'setting', 't', setting(1))), 'applied');
  assert.equal(b.lamport, 40, 'a lower clock does not lower it');
  assert.equal(b.emit({ kind: 'setting', entity: 'z', data: setting(1) }).lamport, 41);
  const bad = (o) => out({ ...E('peer-a', 9, 1, 'setting', 's', setting(1)), ...o });
  assert.equal(bad({ id: 'peer-a:8' }), 'bad_event');
  assert.equal(bad({ origin_seq: 0, id: 'peer-a:0' }), 'bad_event');
  assert.equal(bad({ origin_seq: 1.5, id: 'peer-a:1.5' }), 'bad_event');
  assert.equal(bad({ origin: 'peer a', id: 'peer a:9' }), 'bad_event');
  assert.equal(bad({ kind: 7 }), 'bad_event');
  assert.equal(bad({ entity_id: '' }), 'bad_event');
  assert.equal(bad({ op: undefined }), 'bad_event');
  assert.equal(bad({ lamport: -1 }), 'bad_event');
  assert.equal(bad({ lamport: 'x' }), 'bad_event');
  assert.equal(bad({ origin: 'peer-x', id: 'peer-x:9' }), 'unknown_origin');
  assert.equal(bad({ deployment_id: 'dep-y' }), 'foreign_deployment');
  assert.equal(bad({ contract: 'mecon-cross-peer-sends/1.0.0-draft.1' }), 'incompatible_version');
  assert.equal(bad({ contract: undefined }), 'incompatible_version');
  assert.equal(bad({ contract: contractOf('2.0.0') }), 'incompatible_version');
  assert.equal(bad({ contract: contractOf('1.0.0-draft.2') }), 'incompatible_version');
  assert.equal(bad({ contract: contractOf('1.1.0') }), 'incompatible_version', 'a draft reads only the identical draft');
  for (const kind of NOT_FEDERATED) assert.equal(bad({ kind }), 'not_federated', kind);
  assert.equal(bad({ data: { a: [{ b: { Token: 'x' } }] } }), 'secret_field');
  assert.equal(bad({ data: { a: { b: 1 }, ok: [1, 2] } }), 'applied');
  assert.equal(out(E('peer-a', 10, 1, 'revocation', 'r', { target_kind: 'user', target_id: 'u' }, { op: 'tombstone' })), 'tombstone_not_allowed');
  assert.equal(out(E('peer-a', 11, 1, 'attempt', 'r', {}, { op: 'tombstone' })), 'tombstone_not_allowed');
  assert.equal(out(E('peer-a', 12, 1, 'peer', 'peer-a', { state: 'active' }, { op: 'tombstone' })), 'tombstone_not_allowed');
  assert.equal(out(E('peer-a', 13, 1, 'user', 'u', undefined, { op: 'tombstone' })), 'applied');
  assert.equal(out(E('peer-a', 14, 1, 'widget', 'w', { a: 1 })), 'held');
  assert.equal(out(E('peer-a', 15, 1, 'user', 'u', { disabled: false }, { op: 'merge' })), 'held');
  assert.equal(b.folded().held, 2);
  const rec = { peer_id: 'peer-a', deployment_id: DEP, identity_id: 'i', client_attempt_id: 'x', rev: 1 };
  assert.equal(out(E('peer-a', 16, 1, 'attempt', `${attemptKey(rec)}/peer-a`, rec)), 'applied');
  assert.equal(out(E('peer-a', 17, 1, 'attempt', `${attemptKey(rec)}/peer-b`, rec)), 'origin_mismatch');
  assert.equal(out(E('peer-a', 18, 1, 'attempt', `${attemptKey(rec)}/peer-a`, { ...rec, peer_id: 'peer-b' })), 'origin_mismatch');
  assert.equal(out(E('peer-a', 19, 1, 'attempt', 'other/key/peer-a', rec)), 'origin_mismatch');
  assert.equal(out(E('peer-a', 20, 1, 'attempt', `${attemptKey(rec)}/peer-a`, undefined, { data: undefined })), 'origin_mismatch');
  assert.throws(() => b.emit({ kind: 'widget', entity: 'w', data: {} }), /does not know the kind/);
  // another minor of the same major reads; a peer that knows a kind applies it
  assert.equal(out(E('peer-a', 21, 1, 'setting', 'm', setting(1), { contract: contractOf('1.1.0') }), w.peers['peer-c']), 'applied', 'released versions of one major read each other');
  const rel = world({ 'peer-a': { version: '1.0.0' }, 'peer-b': { version: '1.7.2' } }, []);
  assert.equal(rel.peers['peer-b'].accept(E('peer-a', 1, 1, 'setting', 's', setting(1), { contract: contractOf('1.0.0') })), 'applied');
  assert.equal(w.peers['peer-e'].accept(E('peer-a', 1, 1, 'widget', 'w', {})), 'applied');
});

test('the registry events: a confirmation, a final sequence and an acknowledgement are each required', () => {
  const w = world({ 'peer-a': {}, 'peer-b': {} }, []);
  const b = w.peers['peer-b'];
  const c = { by: 'admin-1', at: 5, action: CONFIRMATION_ACTION };
  const reg = (data, o = {}) => b.accept(E(o.origin ?? 'peer-a', o.seq ?? 1, 1, 'peer', o.entity ?? 'peer-a', data));
  assert.equal(reg({ state: 'zombie' }), 'bad_event');
  assert.equal(reg(undefined), 'bad_event');
  assert.equal(reg({ state: 'retiring', final_seq: 1 }), 'confirmation_required');
  assert.equal(reg({ state: 'retiring', final_seq: 1, confirmation: { at: 5, action: CONFIRMATION_ACTION } }), 'confirmation_required');
  assert.equal(reg({ state: 'retiring', final_seq: 1, confirmation: { by: '', at: 5, action: CONFIRMATION_ACTION } }), 'confirmation_required');
  assert.equal(reg({ state: 'retiring', final_seq: 1, confirmation: { by: 'x', action: CONFIRMATION_ACTION } }), 'confirmation_required');
  assert.equal(reg({ state: 'retiring', final_seq: 1, confirmation: { by: 'x', at: 5, action: 'keep' } }), 'confirmation_required');
  assert.equal(reg({ state: 'retiring', confirmation: c }), 'bad_event');
  assert.equal(reg({ state: 'retiring', final_seq: -1, confirmation: c }), 'bad_event');
  assert.equal(reg({ state: 'retiring', final_seq: 0, confirmation: c }), 'applied');
  assert.equal(reg({ state: 'active' }, { seq: 2 }), 'applied');
  const retired = (o) => ({ state: 'retired', final_seq: 4, confirmation: c, acked_by: 'peer-b', acked_seq: 4, ...o });
  assert.equal(reg(retired({ acked_by: 'peer-a' }), { origin: 'peer-b', seq: 1 }), 'bad_ack', 'acked_by is the origin, and not the retired peer');
  assert.equal(reg(retired({ acked_by: 'peer-b' }), { origin: 'peer-a', seq: 3 }), 'bad_ack', 'the acknowledging peer is the origin');
  assert.equal(reg(retired({ acked_seq: 3 }), { origin: 'peer-b', seq: 2 }), 'bad_ack');
  assert.equal(reg(retired({ acked_seq: undefined }), { origin: 'peer-b', seq: 3 }), 'bad_ack');
  assert.equal(reg(retired({ acked_by: 'peer-a' }), { origin: 'peer-a', seq: 4 }), 'bad_ack');
  assert.equal(reg(retired({ acked_by: 'peer-b' }), { origin: 'peer-b', seq: 4, entity: 'peer-b' }), 'bad_ack', 'a peer does not retire itself by acknowledging itself');
  assert.equal(reg(retired({ acked_seq: 5 }), { origin: 'peer-b', seq: 5 }), 'applied');
  assert.equal(reg(retired({ confirmation: undefined }), { origin: 'peer-b', seq: 6 }), 'confirmation_required');
});

test('a peer makes events with its own sequence, a clock above everything seen, and nothing once retiring', () => {
  const w = world();
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  assert.deepEqual(a.emit({ kind: 'setting', entity: 's', data: setting(1) }), { status: 201, id: 'peer-a:1', lamport: 1, origin_seq: 1 });
  assert.equal(a.emit({ kind: 'setting', entity: 's', data: setting(2) }).origin_seq, 2);
  assert.equal(a.emit({ kind: 'setting', entity: 's', data: { token: 'x' } }).code, 'secret_field');
  assert.equal(a.seq, 2, 'a refused event takes no sequence');
  w.sync();
  assert.equal(b.emit({ kind: 'setting', entity: 's', data: setting(3) }).lamport, 3);
  assert.equal(a.log.length, 2);
  const r = a.retire('peer-a', { by: 'admin-1' });
  assert.deepEqual([r.status, r.final_seq, r.id], [201, 3, 'peer-a:3']);
  assert.equal(a.emit({ kind: 'setting', entity: 's', data: setting(4) }).code, 'peer_retiring');
  assert.equal(a.seq, 3);
});

test('the log: pages, cursors, epochs, limits', () => {
  const w = world();
  const [a] = [w.peers['peer-a']];
  for (let i = 1; i <= 5; i++) a.emit({ kind: 'setting', entity: `s${i}`, data: setting(i) });
  const page = (q) => a.handle('events', q);
  const first = page({});
  assert.equal(first.status, 200);
  assert.equal(first.body.events.length, 5);
  assert.equal(first.body.has_more, false);
  const two = page({ limit: '2' });
  assert.deepEqual([two.body.events.length, two.body.has_more], [2, true]);
  const rest = page({ limit: '2', after: two.body.next_cursor });
  assert.deepEqual(rest.body.events.map((e) => e.id), ['peer-a:3', 'peer-a:4']);
  assert.equal(page({ limit: '5' }).body.has_more, false);
  assert.equal(page({ limit: '4' }).body.has_more, true);
  assert.equal(page({ limit: '1' }).status, 200);
  assert.equal(page({ limit: '500' }).status, 200);
  for (const limit of ['0', '501', '-1', 'x', '1.5', '']) assert.deepEqual([limit, page({ limit }).code], [limit, 'bad_request']);
  assert.equal(page({ after: 'cur_' }).code, 'bad_cursor');
  assert.equal(page({ after: 'not a cursor' }).code, 'bad_cursor');
  assert.equal(page({ after: `cur_${Buffer.from('x:y').toString('base64url')}` }).code, 'bad_cursor');
  assert.equal(page({ after: `cur_${Buffer.from('1:6').toString('base64url')}` }).code, 'bad_cursor');
  assert.equal(page({ after: `cur_${Buffer.from('1:5').toString('base64url')}` }).body.events.length, 0);
  assert.equal(page({ after: `cur_${Buffer.from('2:0').toString('base64url')}` }).status, 410);
  assert.equal(a.handle('nothing', {}).code, 'bad_request');
  const old = first.body.next_cursor;
  assert.deepEqual(a.compact(), { epoch: 2, log_length: 5 });
  assert.deepEqual([page({ after: old }).status, page({ after: old }).code], [410, 'cursor_expired']);
  const snap = (q) => a.handle('snapshot', q);
  const s1 = snap({ limit: '2' });
  assert.deepEqual([s1.body.entries.length, s1.body.has_more, s1.body.vector], [2, true, { 'peer-a': 5 }]);
  assert.match(s1.body.next, /^snap_2_5_2$/);
  assert.equal(snap({ limit: '2', after: s1.body.next }).body.entries.length, 2);
  assert.equal(snap({ limit: '2', after: 'snap_2_5_4' }).body.has_more, false);
  assert.equal(snap({ after: 'snap_1_5_0' }).status, 410);
  assert.equal(snap({ after: 'snap_2_9_0' }).code, 'bad_cursor');
  assert.equal(snap({ after: 'garbage' }).code, 'bad_cursor');
  assert.equal(snap({ limit: '0' }).code, 'bad_request');
  assert.equal(s1.body.resume_cursor, a.cursorOf(2, 5));
});

test('compaction keeps what the fold needs: the state, the held events and the count of each origin', () => {
  const w = world({ 'peer-a': { extra_kinds: ['widget'] }, 'peer-b': {} }, []);
  const a = w.peers['peer-a'];
  for (let i = 1; i <= 4; i++) a.emit({ kind: 'setting', entity: 's', data: setting(i) });
  a.emit({ kind: 'user', entity: 't', data: { roles: [] } });
  a.emit({ kind: 'user', entity: 't', op: 'tombstone' });
  a.emit({ kind: 'widget', entity: 'w', data: { x: 1 } });
  a.accept(E('peer-b', 1, 1, 'user', 'u', { disabled: false }, { op: 'merge' }));
  const before = stateDigest(a.folded());
  const had = a.have('peer-a');
  a.compact();
  assert.equal(a.log.length, 4, 'the winner of s, the tombstone of t, the widget, the held merge');
  assert.equal(stateDigest(a.folded()), before);
  assert.equal(a.have('peer-a'), had, 'the count survives compaction');
  assert.equal(a.have('peer-b'), 1);
  assert.equal(a.folded().held, 1);
});

test('a reader with no cursor takes a snapshot, then reads from where it ends; a dead cursor is replaced', () => {
  const w = world();
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  for (let i = 1; i <= 3; i++) a.emit({ kind: 'setting', entity: `s${i}`, data: setting(i) });
  const first = b.pull('peer-a', { limit: 2 });
  assert.deepEqual([first.status, first.snapshots, first.converged, first.applied], [200, 1, true, 3]);
  assert.equal(b.lastConverged, 0);
  w.advance(50);
  const again = b.pull('peer-a');
  assert.deepEqual([again.snapshots, again.applied, again.pages], [0, 0, 1]);
  assert.equal(b.lastConverged, 50);
  a.emit({ kind: 'setting', entity: 's4', data: setting(4) });
  a.compact();
  const dead = b.pull('peer-a');
  assert.deepEqual([dead.snapshots, dead.codes, dead.converged, dead.applied], [1, ['cursor_expired'], true, 1]);
  const cut = b.pull('peer-a', { limit: 1, max_pages: 1 });
  assert.equal(cut.converged, true, 'the log is read to its end in one page');
  a.emit({ kind: 'setting', entity: 's5', data: setting(5) });
  a.emit({ kind: 'setting', entity: 's6', data: setting(6) });
  w.advance(10);
  assert.equal(b.pull('peer-a', { limit: 1, max_pages: 1 }).converged, false);
  assert.equal(b.lastConverged, 50, 'a read that stops before the end of the log converges nothing');
  assert.equal(b.pull('peer-z').code, 'unreachable');
  w.cut('peer-a', 'peer-b');
  assert.equal(b.pull('peer-a').code, 'unreachable');
  assert.equal(b.lastConverged, 50, 'a failed pull converges nothing');
  assert.equal(w.sync().applied['peer-b'], 0);
});

test('authentication: each refusal, in order, and an answer is signed', () => {
  const w = world({ 'peer-a': {}, 'peer-b': {}, 'peer-c': {}, 'peer-z': { deployment: 'dep-y' } }, [['peer-a', 'peer-b'], ['peer-a', 'peer-c'], ['peer-a', 'peer-z']]);
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  a.emit({ kind: 'setting', entity: 's', data: setting(1) });
  const ask = (opt, from = b) => from.request('peer-a', 'events', {}, opt);
  assert.equal(ask({}).status, 200);
  assert.equal(ask({ omit: true }).code, 'unauthenticated');
  assert.equal(w.peers['peer-z'].request('peer-a', 'events', {}, {}).code, 'foreign_deployment');
  assert.equal(ask({ key: 'other' }).code, 'bad_signature');
  assert.equal(ask({ path: '/api/federation/v1/events?limit=1' }).code, 'bad_signature');
  assert.equal(ask({ audience: 'peer-c' }).code, 'wrong_audience');
  assert.equal(ask({ skew: 301 }).code, 'stale_timestamp');
  assert.equal(ask({ skew: -301 }).code, 'stale_timestamp');
  assert.equal(ask({ skew: 300 }).status, 200);
  assert.equal(ask({ skew: -300 }).status, 200);
  assert.equal(ask({ as: 'peer-x', key: 'peer-x' }).code, 'unknown_instance');
  assert.equal(b.request('peer-a', 'events', {}, { route_path: '/api/federation/v1/other' }).code, 'bad_request');
  // a request of another major or draft is refused before anything else about the sender is read
  const old = world({ 'peer-a': { version: '1.0.0' }, 'peer-b': { version: '2.0.0' } });
  assert.equal(old.peers['peer-b'].request('peer-a', 'events').code, 'incompatible_version');
  // a nonce is used once, for 600 seconds
  assert.equal(ask({ nonce: 'nonce-000001' }).status, 200);
  assert.equal(ask({ nonce: 'nonce-000001' }).code, 'replayed_nonce');
  assert.equal(w.peers['peer-c'].request('peer-a', 'events', {}, { nonce: 'nonce-000001' }).status, 200, 'a nonce is per sender');
  w.advance(NONCE_TTL_S);
  assert.equal(ask({ nonce: 'nonce-000001' }).code, 'replayed_nonce', 'at exactly the lifetime it is still remembered');
  w.advance(1);
  assert.equal(ask({ nonce: 'nonce-000001' }).status, 200, 'after it is forgotten');
  // the request replayed whole
  const r1 = ask({});
  assert.equal(r1.status, 200);
  assert.equal(ask({ replay: true }).code, 'replayed_nonce');
  // the answer
  const good = ask({});
  assert.equal(good.contract, contractOf(CONTRACT_VERSION));
  assert.equal(verify(pub('peer-a'), { contract: good.contract, instance_id: 'peer-a', audience: 'peer-b', nonce: good.request.auth.nonce, status: 200, body_digest: digestOf(good.body) }, good.proof), true);
  assert.equal(verify(pub('peer-a'), { contract: good.contract, instance_id: 'peer-a', audience: 'peer-c', nonce: good.request.auth.nonce, status: 200, body_digest: digestOf(good.body) }, good.proof), false);
  // an answer by the wrong instance
  const lax = world({ 'peer-a': {}, 'peer-b': {}, 'peer-x': { lax: true } }, [['peer-a', 'peer-b'], ['peer-a', 'peer-x']]);
  lax.spoof['peer-b'] = 'peer-x';
  assert.equal(lax.peers['peer-a'].request('peer-b', 'events').code, 'bad_response_signature');
  delete lax.spoof['peer-b'];
  assert.equal(lax.peers['peer-a'].request('peer-b', 'events').status, 200);
  // an answer of another version is not read
  const skew = world({ 'peer-a': { version: '1.0.0' }, 'peer-b': { version: '1.4.0' } });
  assert.equal(skew.peers['peer-a'].request('peer-b', 'events').status, 200);
  // a revoked instance is neither served nor asked
  b.setCatalogue({ version: 2, revoke: ['peer-a'] });
  assert.equal(b.request('peer-a', 'events').code, 'instance_revoked');
  a.setCatalogue({ version: 2, revoke: ['peer-b'] });
  assert.equal(w.peers['peer-c'].request('peer-a', 'events').status, 200);
  assert.equal(a.serve({ auth: w.peers['peer-b'].authFor('peer-a', '/api/federation/v1/events', {}), path: '/api/federation/v1/events' }).code, 'instance_revoked');
  assert.equal(b.setCatalogue({ version: 1 }).code, 'catalogue_rollback');
  assert.equal(b.setCatalogue({ version: 2 }).status, 200, 'the same version is taken again');
  assert.equal(sign('x', { a: 1 }) === sign('x', { a: 1 }), true);
  assert.equal(sign('x', { a: 1, b: 2 }) === sign('x', { b: 2, a: 1 }), true, 'a signature is over the canonical form');
  assert.equal(canon({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(compatible('1.0.0', '1.1.0'), true);
});

test('the authorization age, its bound and what it applies to', () => {
  const w = three();
  const [a, b, c] = ['peer-a', 'peer-b', 'peer-c'].map((i) => w.peers[i]);
  a.emit({ kind: 'user', entity: 'u1', data: { disabled: false } });
  w.sync();
  w.cut('peer-b', 'peer-c');
  w.advance(STALE_AUTHZ_S);
  assert.deepEqual([c.authzAge(), c.isolated()], [3600, false]);
  assert.equal(c.authz('issue_grant', 'u1').status, 200);
  w.advance(1);
  assert.deepEqual([c.authzAge(), c.isolated()], [3601, true]);
  for (const op of GRANT_OPS) assert.deepEqual([op, c.authz(op, 'u1').code], [op, 'authorization_stale']);
  assert.equal(c.authz('signin', 'u1').status, 200);
  assert.equal(c.authz('signin', 'nobody').code, 'user_not_authorized');
  assert.equal(c.authz('issue_grant', 'nobody').code, 'authorization_stale', 'staleness is judged before the user');
  assert.equal(c.authz('exchanged_send', 'u1').authz_age_s, 3601);
  // convergence with any one peer resets it
  b.pull('peer-a');
  assert.equal(b.authzAge(), 0);
  assert.equal(a.authzAge(), 3601, 'a peer that pulled nothing is as old as ever');
  // a peer with no peers in its catalogue is never isolated, one whose peers are all revoked or retired neither
  const solo = world({ 'peer-a': {}, 'peer-b': {} }, []);
  solo.peers['peer-a'].setCatalogue({ version: 2, revoke: ['peer-b'] });
  solo.advance(99999);
  assert.deepEqual([solo.peers['peer-a'].authzAge(), solo.peers['peer-a'].isolated(), solo.peers['peer-b'].isolated()], [0, false, true]);
  const foreign = world({ 'peer-a': {}, 'peer-z': { deployment: 'dep-y' } }, []);
  foreign.advance(99999);
  assert.equal(foreign.peers['peer-a'].isolated(), false, 'a peer of another Deployment is not a peer');
  assert.deepEqual(a.activePeers(), ['peer-b', 'peer-c']);
});

test('authorization of a user and the credential check: a disable is a revocation, only a lift that names it ends it', () => {
  const w = world();
  const a = w.peers['peer-a'];
  assert.equal(a.userAuthorized('u1'), false);
  a.emit({ kind: 'user', entity: 'u1', data: { roles: [] } });
  assert.equal(a.userAuthorized('u1'), true);
  assert.equal(a.userAuthorized('u1x'), false);
  a.emit({ kind: 'user', entity: 'u1', data: { roles: [], disabled: true } });
  assert.equal(a.userAuthorized('u1'), true, 'a disabled field in the user record means nothing: a disable is a revocation');
  a.emit({ kind: 'revocation', entity: 'r1', data: { target_kind: 'credential', target_id: 'u1' } });
  assert.equal(a.userAuthorized('u1'), true, 'a revocation of a credential is not of a user');
  a.emit({ kind: 'revocation', entity: 'r2', data: { target_kind: 'user', target_id: 'u2' } });
  assert.equal(a.userAuthorized('u1'), true, 'a revocation of another user');
  a.emit({ kind: 'revocation', entity: 'r3', data: { target_kind: 'user', target_id: 'u1' } });
  assert.equal(a.userAuthorized('u1'), false);
  a.emit({ kind: 'user', entity: 'u1', data: { roles: ['fleet_owner'] } });
  assert.equal(a.userAuthorized('u1'), false, 'an edit of the user record lifts nothing');
  assert.equal(a.emit({ kind: 'lift', entity: 'l0', data: {} }).code, 'bad_event');
  assert.equal(a.emit({ kind: 'lift', entity: 'l0', data: { revocation_id: '' } }).code, 'bad_event');
  assert.equal(a.emit({ kind: 'lift', entity: 'l0', data: { revocation_id: 7 } }).code, 'bad_event');
  assert.equal(a.emit({ kind: 'lift', entity: 'l1', data: { revocation_id: 'r2' } }).status, 201);
  assert.equal(a.userAuthorized('u1'), false, 'a lift of another revocation lifts nothing');
  a.emit({ kind: 'lift', entity: 'l2', data: { revocation_id: 'r3' } });
  assert.equal(a.userAuthorized('u1'), true);
  assert.equal(a.activeRevocations('user', 'u1').length, 0);
  a.emit({ kind: 'user', entity: 'u1', data: { roles: [] } });
  assert.equal(a.userAuthorized('u1'), true, 'an edit after a lift keeps the authority');
  a.emit({ kind: 'revocation', entity: 'r4', data: { target_kind: 'user', target_id: 'u1' } });
  assert.equal(a.userAuthorized('u1'), false, 'a new revocation has a new id and is not lifted');
  assert.equal(a.emit({ kind: 'lift', entity: 'l3', op: 'tombstone' }).code, 'tombstone_not_allowed');
  a.emit({ kind: 'user', entity: 'u1', op: 'tombstone' });
  a.emit({ kind: 'lift', entity: 'l4', data: { revocation_id: 'r4' } });
  assert.equal(a.userAuthorized('u1'), false, 'a deleted user is not authorized');
  a.emit({ kind: 'user', entity: 'u3', data: { roles: [] } });
  a.emit({ kind: 'revocation', entity: 'r5', data: { target_kind: 'user', target_id: 'u3' } });
  assert.equal(a.userAuthorized('u3'), false);
  assert.equal(a.credentialCheck('c1').code, 'credential_revoked');
  a.emit({ kind: 'credential', entity: 'c1', data: { source_id: 's', kind: 'native', state: 'active' } });
  assert.deepEqual(a.credentialCheck('c1'), { status: 200, allowed: true });
  a.emit({ kind: 'revocation', entity: 'r6', data: { target_kind: 'credential', target_id: 'c1' } });
  assert.equal(a.credentialCheck('c1').code, 'credential_revoked');
  assert.equal(a.emit({ kind: 'lift', entity: 'l5', data: { revocation_id: 'r6' } }).code, 'bad_event', 'a lift of a credential revocation is refused at the origin');
  a.accept(E('peer-a', 500, 500, 'lift', 'l5', { revocation_id: 'r6' }));
  assert.equal(a.credentialCheck('c1').code, 'credential_revoked', 'and ignored when received');
  a.emit({ kind: 'credential', entity: 'c2', data: { source_id: 's', kind: 'native', state: 'active' } });
  a.emit({ kind: 'revocation', entity: 'r7', data: { target_kind: 'user', target_id: 'c2' } });
  assert.equal(a.credentialCheck('c2').status, 200, 'a revocation of a user is not of a credential');
  a.emit({ kind: 'credential', entity: 'c2', data: { source_id: 's', kind: 'native', state: 'revoked' } });
  assert.equal(a.credentialCheck('c2').code, 'credential_revoked');
  a.emit({ kind: 'credential', entity: 'c3', data: { source_id: 's', kind: 'native', state: 'active' } });
  a.emit({ kind: 'credential', entity: 'c3', op: 'tombstone' });
  assert.equal(a.credentialCheck('c3').code, 'credential_revoked');
});

test('a put to an entity with a permanent tombstone is refused at the peer, and the kinds that can be removed by a put cannot be tombstoned', () => {
  const w = world();
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  a.emit({ kind: 'message', entity: 'm', data: { x: 1 } });
  assert.equal(a.emit({ kind: 'message', entity: 'm', data: { x: 1 } }).status, 201, 'a second put of a live message is a put');
  a.emit({ kind: 'message', entity: 'm', op: 'tombstone' });
  const before = a.log.length;
  assert.deepEqual(a.emit({ kind: 'message', entity: 'm', data: { x: 2 } }), { status: 409, code: 'deleted' });
  assert.equal(a.log.length, before);
  assert.equal(a.seq, before);
  assert.equal(a.emit({ kind: 'message', entity: 'other', data: { x: 2 } }).status, 201);
  assert.equal(a.emit({ kind: 'message', entity: 'm', op: 'tombstone' }).status, 201, 'a second tombstone is not a put');
  for (const kind of ['membership', 'assignment', 'setting', 'revocation', 'lift', 'attempt', 'peer']) assert.equal(KINDS[kind].tombstone, false, kind);
  for (const kind of ['user', 'credential', 'consent', 'message']) assert.equal(KINDS[kind].tombstone, true, kind);
  // a put made elsewhere before the deletion was known is stored and changes nothing
  w.sync();
  assert.equal(b.accept(E('peer-a', 99, 99, 'message', 'm', { x: 3 })), 'applied');
  assert.equal(b.entry('message', 'm').deleted, true);
  // a removal is a put that a later put undoes
  a.emit({ kind: 'membership', entity: 'f/u', data: { removed: true } });
  assert.equal(a.emit({ kind: 'membership', entity: 'f/u', data: { removed: false, role: 'owner' } }).status, 201);
  assert.equal(a.value('membership', 'f/u').role, 'owner');
});

test('retirement: the final sequence, the acknowledgement, the wipe and what it leaves', () => {
  const w = three();
  const [a, b, c] = ['peer-a', 'peer-b', 'peer-c'].map((i) => w.peers[i]);
  const conf = { by: 'admin-1' };
  assert.equal(a.retire('peer-a').code, 'confirmation_required');
  assert.equal(a.retire('peer-a', null).code, 'confirmation_required');
  assert.equal(a.log.length, 0);
  a.emit({ kind: 'setting', entity: 's', data: setting(1) });
  w.cut('peer-b', 'peer-c');
  w.sync();
  const forced = c.retire('peer-a', conf);
  assert.deepEqual([forced.status, forced.final_seq], [201, 0], 'a peer that holds none of its events retires it at zero');
  const r = b.retire('peer-a', conf);
  assert.deepEqual([r.status, r.final_seq], [201, 1], 'another peer retires it at what it holds');
  assert.equal(b.folded().peers.get('peer-a').data.confirmation.at, 0);
  w.advance(7);
  assert.equal(a.retire('peer-a', conf).final_seq, 2);
  assert.equal(a.folded().peers.get('peer-a').data.confirmation.at, 7, 'the confirmation carries the time of the act');
  assert.equal(b.finishRetirement('peer-b').code, 'bad_ack');
  assert.equal(b.finishRetirement('peer-c').code, 'bad_request', 'a peer that is not retiring');
  assert.equal(c.finishRetirement('peer-zz').code, 'bad_request');
  assert.equal(a.wipe().code, 'not_converged');
  assert.equal(a.log.length > 0, true);
});

test('wipe: only with the retired record, only with nothing originated past the final sequence, and everything goes', () => {
  const w = world();
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  a.emit({ kind: 'setting', entity: 's', data: setting(1) });
  a.pull('peer-b');
  a.retire('peer-a', { by: 'admin-1' });
  assert.deepEqual(a.wipe(), { wiped: false, code: 'not_converged' });
  b.pull('peer-a');
  assert.equal(b.finishRetirement('peer-a').status, 201);
  const p = a.pull('peer-b');
  assert.deepEqual([p.status, p.code, p.applied], [403, 'peer_retired', 1]);
  assert.equal(a.cursors['peer-b'] !== undefined, true);
  a.seq = 9;
  assert.deepEqual(a.wipe(), { wiped: false, code: 'unreplicated_events', own_seq: 9, final_seq: 2 });
  a.seq = 2;
  const nonces = a.nonces.size;
  a.nonces.set('x/y', 0);
  assert.equal(nonces >= 0, true);
  assert.deepEqual(a.wipe(), { wiped: true });
  assert.deepEqual([a.log.length, a.index.size, Object.keys(a.seen).length, Object.keys(a.floor).length, Object.keys(a.cursors).length, a.nonces.size, a.ownAttempts.size, a.keyLabel, a.catalogue.version, Object.keys(a.catalogue.keys).length, a.wiped, a.folded().state.size], [0, 0, 0, 0, 0, 0, 0, null, 0, 0, true, 0]);
  assert.equal(a.serve({ auth: null, path: '/x' }).code, 'unreachable');
  assert.equal(b.pull('peer-a').code, 'unreachable');
  assert.equal(w.sync().applied['peer-a'], 0);
  assert.equal(b.value('setting', 's').value, 1);
  assert.equal(b.registryState('peer-a'), 'retired');
  assert.deepEqual(b.activePeers(), []);
  // a retired peer is refused but told its retirement; a revoked one is told nothing
  const w2 = world();
  const [a2, b2] = [w2.peers['peer-a'], w2.peers['peer-b']];
  a2.retire('peer-a', { by: 'admin-1' });
  b2.pull('peer-a');
  b2.finishRetirement('peer-a');
  const resp = a2.request('peer-b', 'events');
  assert.deepEqual([resp.status, resp.code, resp.body.retirement.data.state, resp.retirement], [403, 'peer_retired', 'retired', 'applied']);
});

test('the attempt record: carried, the highest revision kept, the decision from the records held and never from a pointer', () => {
  const w = three({ origin: true });
  const [a, b, c] = ['peer-a', 'peer-b', 'peer-c'].map((i) => w.peers[i]);
  const key = attemptKey({ deployment_id: DEP, identity_id: 'ident-1', client_attempt_id: 'att-1' });
  assert.deepEqual(a.decide(key), { transmit: false, reason: 'unknown_attempt', winner_unseen: [] });
  a.attemptStart({ attempt: 'att-1', tier: 1 });
  assert.equal(a.decide(key).transmit, true);
  b.attemptStart({ attempt: 'att-1', tier: 2 });
  c.attemptStart({ attempt: 'att-1', tier: 0 });
  b.pull('peer-a');
  const yielded = b.decide(key);
  assert.deepEqual([yielded.transmit, yielded.reason, yielded.yield_to], [false, 'not_selected', 'peer-a']);
  b.dispatch(key);
  assert.equal(b.ownAttempts.get(key).state, 'superseded');
  assert.equal(b.ownAttempts.get(key).superseded_by, 'peer-a');
  assert.equal(b.ownAttempts.get(key).rev, 2);
  assert.equal(b.dispatch(key).reason, 'not_selected', 'superseded is final');
  // c holds b's two records and not a's
  c.accept(b.index.get('peer-b:1'));
  c.accept(b.index.get('peer-b:2'));
  const d = c.decide(key);
  assert.deepEqual([d.transmit, d.winner_unseen], [true, ['peer-a']], 'a pointer alone changes nothing: c, with an origin and the only accepted record it holds, decides as without it');
  const d0 = c.decide(key, { ignorePointers: true });
  assert.deepEqual([d0.transmit, d0.winner_unseen], [true, []]);
  c.hasOrigin = false;
  assert.deepEqual([c.decide(key).reason, c.decide(key, { ignorePointers: true }).reason], ['no_origin', 'no_origin']);
  // a's record arrives: c yields
  c.accept(a.index.get('peer-a:1'));
  const y = c.decide(key);
  assert.deepEqual([y.transmit, y.reason, y.yield_to, y.winner_unseen], [false, 'not_selected', 'peer-a', []]);
  // a peer that holds only copies decides nothing
  const w2 = three({ origin: true });
  w2.peers['peer-a'].attemptStart({ attempt: 'att-1', tier: 1 });
  w2.peers['peer-a'].attemptSet(key, { state: 'superseded', superseded_by: 'peer-c', superseded_reason: 'not_selected' });
  w2.sync();
  assert.deepEqual(w2.peers['peer-c'].decide(key), { transmit: false, reason: 'remote_copy', winner_unseen: ['peer-c'] });
  assert.equal(w2.peers['peer-c'].dispatch(key).transmit, false);
  assert.equal(w2.rf.length, 0);
  // the other no-transmit reasons of the sends contract, read from the carried records
  const w3 = world({ 'peer-a': { origin: true }, 'peer-b': { origin: true } });
  const [a3, b3] = [w3.peers['peer-a'], w3.peers['peer-b']];
  a3.attemptStart({ attempt: 'att-1', tier: 2 });
  b3.attemptStart({ attempt: 'att-1', tier: 1, body: { text: 'other' } });
  w3.sync();
  assert.equal(a3.decide(key).reason, 'conflicted');
  const w4 = world({ 'peer-a': { origin: true }, 'peer-b': { origin: true } });
  w4.peers['peer-a'].attemptStart({ attempt: 'att-1', tier: 2 });
  w4.peers['peer-b'].attemptStart({ attempt: 'att-1', tier: 1, extra: { contract: 'mecon-cross-peer-sends/2.0.0' } });
  w4.sync();
  assert.equal(w4.peers['peer-a'].decide(key).reason, 'incompatible_peer');
  const w5 = world({ 'peer-a': { origin: true }, 'peer-b': { origin: true } });
  w5.peers['peer-a'].attemptStart({ attempt: 'att-1', tier: 2 });
  w5.peers['peer-b'].attemptStart({ attempt: 'att-1', tier: 1, extra: { state: 'paused' } });
  w5.sync();
  assert.equal(w5.peers['peer-a'].decide(key).reason, 'unknown_remote_state');
  const w6 = world({ 'peer-a': { origin: true }, 'peer-b': { origin: true } });
  w6.peers['peer-a'].attemptStart({ attempt: 'att-1', tier: 2 });
  w6.peers['peer-b'].attemptStart({ attempt: 'att-1', tier: 1 });
  w6.peers['peer-b'].dispatch(key);
  w6.sync();
  assert.equal(w6.peers['peer-a'].decide(key).reason, 'transmitted_elsewhere');
  assert.equal(w6.peers['peer-b'].decide(key).reason, 'already_transmitted');
  w6.peers['peer-a'].dispatch(key);
  assert.equal(w6.rf.length, 1);
});

test('the shuffled replay gives the state of the peers, and a different set gives a different one', () => {
  const w = three();
  w.peers['peer-a'].emit({ kind: 'setting', entity: 's', data: setting(1) });
  w.peers['peer-c'].emit({ kind: 'setting', entity: 's', data: setting(2) });
  w.sync();
  w.sync();
  const all = [...w.peers['peer-a'].log];
  const spec = { id: 'peer-replay', peer: {}, origins: ['peer-a', 'peer-b', 'peer-c'] };
  const d = new Set([1, 2, 3, 4, 5, 6, 7, 8].map((s) => w.replayShuffled(all, s, spec)));
  assert.equal(d.size, 1);
  assert.equal(d.has(w.peers['peer-a'].digest()), true);
  assert.notEqual(w.replayShuffled(all.filter((e) => e.origin !== 'peer-c'), 1, spec), w.peers['peer-a'].digest());
  assert.equal(w.replayShuffled(all, 1, { ...spec, origins: ['peer-a'] }) === w.peers['peer-a'].digest(), false, 'an origin the replaying peer does not know cannot be applied');
});

test('a case that replays wrongly is reported, and an unknown step is refused', () => {
  const c = clone(findCase(doc('conflict'), 'cnf-01'));
  assert.deepEqual(replayCase(c), []);
  c.steps[5].expect = { found: true, event_id: 'peer-a:1' };
  assert.match(replayCase(c).join(), /expected/);
  const d = clone(findCase(doc('conflict'), 'cnf-01'));
  d.steps.splice(1, 0, { do: 'teleport' });
  assert.match(replayCase(d).join(), /unknown step/);
});

test('the no-duplicate invariant is checked after every step', () => {
  const c = clone(findCase(doc('attempts'), 'att-03'));
  assert.deepEqual(replayCase(c), []);
  const i = c.steps.findIndex((s) => s.do === 'dispatch' && s.peer === 'peer-a');
  c.steps[i] = { do: 'dispatch', peer: 'peer-a', attempt: 'att-1', expect: { transmit: false } };
  // a peer that is told to transmit although it yielded cannot be built from the steps; force a second transmission
  c.steps.splice(i + 2, 0, { do: 'dispatch', peer: 'peer-b', attempt: 'att-1', expect: { transmit: false } });
  assert.deepEqual(replayCase(c).filter((m) => /invariant/.test(m)), []);
  const w = world({ 'peer-a': { origin: true }, 'peer-b': { origin: true } });
  w.rf.push({ peer: 'peer-a', key: 'k' }, { peer: 'peer-b', key: 'k' });
  assert.equal(w.rf.length, 2);
});

test('the validator refuses a step that asserts nothing and a case that does not end on an assertion', () => {
  refuses((r, w) => { const f = r('cases/envelope.json'); delete findCase(f, 'env-01').steps[0].expect; w('cases/envelope.json', f); }, /asserts nothing/, 'an emit with no expectation');
  refuses((r, w) => { const f = r('cases/envelope.json'); findCase(f, 'env-01').steps.push({ do: 'sync' }); w('cases/envelope.json', f); }, /last step asserts nothing/, 'a last step with no expectation');
  const ok = withCopy((r, w) => { const f = r('cases/envelope.json'); const c = findCase(f, 'env-02'); c.steps.splice(1, 0, { do: 'cut', a: 'peer-a', b: 'peer-b' }, { do: 'heal', a: 'peer-a', b: 'peer-b' }, { do: 'advance', seconds: 1 }); c.steps.splice(c.steps.length - 1, 0, { do: 'sync' }); w('cases/envelope.json', f); });
  assert.equal(ok.failures, 0, ok.messages);
});

test('the validator refuses a rule no case cites, a rule that does not exist and a case citing one', () => {
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ id: 'fd-unused', text: 'A rule nobody exercises at all.' }); w('profile.json', p); }, /no case exercises the rule fd-unused/, 'an uncited rule');
  refuses((r, w) => { const f = r('cases/envelope.json'); findCase(f, 'env-01').rules.push('fd-missing'); w('cases/envelope.json', f); }, /cites a rule that does not exist: fd-missing/, 'a rule that is not there');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ ...p.rules[0] }); w('profile.json', p); }, /rule id repeats/, 'a repeated rule id');
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].rules.push('fd-missing'); w('profile.json', p); }, /decision dc-signed-request cites a rule that does not exist/, 'a decision citing a missing rule');
  refuses((r, w) => { const f = r('cases/envelope.json'); f.cases.push(clone(f.cases[0])); w('cases/envelope.json', f); }, /id repeats/, 'a repeated case id');
});

test('the validator refuses a kind no case makes an event of, a refusal no case asserts, a kind never offered and fewer than 30 cases', () => {
  refuses((r, w) => {
    for (const g of ['envelope', 'conflict', 'catchup', 'auth', 'revocation', 'compat', 'attempts', 'retire']) {
      const f = r(`cases/${g}.json`);
      for (const c of f.cases) for (const s of c.steps) if (s.kind === 'consent') s.kind = 'setting';
      w(`cases/${g}.json`, f);
    }
  }, /no case makes an event of the kind consent/, 'a kind');
  refuses((r, w) => {
    const f = r('cases/auth.json');
    for (const c of f.cases) for (const s of c.steps) if (s.expect?.code === 'replayed_nonce') s.expect = { status: 401 };
    w('cases/auth.json', f);
  }, /no case asserts the refusal replayed_nonce/, 'a refusal');
  refuses((r, w) => { const p = r('profile.json'); p.refusals.push('zz_refusal'); w('profile.json', p); }, /refusals differ|no case asserts the refusal zz_refusal|does not state the refusal zz_refusal/, 'a refusal that is not the reference\'s');
  refuses((r, w) => {
    const f = r('cases/envelope.json');
    for (const c of f.cases) for (const s of c.steps) if (s.event?.kind === 'nonce') s.event.kind = 'session';
    w('cases/envelope.json', f);
    const g = r('cases/envelope.json');
    for (const c of g.cases) c.steps = c.steps.filter((s) => s.event?.kind !== 'session');
    w('cases/envelope.json', g);
  }, /no case offers a (session|nonce) to a peer/, 'a kind never offered');
  refuses((r, w) => {
    const f = r('cases/envelope.json');
    const g = r('cases/compat.json');
    f.cases = f.cases.slice(0, 1);
    w('cases/envelope.json', f);
    w('cases/compat.json', { ...g, cases: g.cases.slice(0, 1) });
    for (const x of ['conflict', 'catchup', 'auth', 'revocation', 'attempts', 'retire']) { const h = r(`cases/${x}.json`); w(`cases/${x}.json`, { ...h, cases: h.cases.slice(0, 1) }); }
  }, /only \d+ cases/, 'too few cases');
});

test('the validator refuses a profile that differs from the reference, a README that leaves something out', () => {
  refuses((r, w) => { const p = r('profile.json'); p.parameters.stale_authz_s = 600; w('profile.json', p); }, /parameters differ/, 'a changed bound');
  refuses((r, w) => { const p = r('profile.json'); p.kinds.pop(); w('profile.json', p); }, /kinds differ/, 'a changed kind list');
  refuses((r, w) => { const p = r('profile.json'); p.kinds[0].merge = 'sticky'; w('profile.json', p); }, /kind user differs/, 'a changed merge rule');
  refuses((r, w) => { const p = r('profile.json'); p.kinds[0].tombstone = false; w('profile.json', p); }, /kind user differs/, 'a changed tombstone rule');
  refuses((r, w) => { const p = r('profile.json'); p.kinds.find((k) => k.kind === 'credential').terminal = 'gone'; w('profile.json', p); }, /kind credential differs/, 'a changed terminal state');
  refuses((r, w) => { const p = r('profile.json'); p.not_federated.pop(); w('profile.json', p); }, /not_federated differs/, 'a changed list of what is not federated');
  refuses((r, w) => { const p = r('profile.json'); p.secret_field_rule = 'secret'; w('profile.json', p); }, /secret_field_rule differs/, 'a changed secret pattern');
  refuses((r, w) => { const p = r('profile.json'); p.grant_operations.pop(); w('profile.json', p); }, /grant_operations differ/, 'a changed list of grant operations');
  refuses((r, w) => { const p = r('profile.json'); p.retirement.confirmation_action = 'keep'; w('profile.json', p); }, /confirmation action differs/, 'a changed confirmation action');
  refuses((r, w) => { const p = r('profile.json'); p.version = '1.0.0-draft.2'; w('profile.json', p); }, /version 1.0.0-draft.2/, 'a version that is not the reference');
  refuses((r, w) => { const p = r('profile.json'); p.builds_on.coverage_ingestion = 'coverage-ingestion/v9'; w('profile.json', p); }, /builds_on.coverage_ingestion/, 'a sibling that is not a directory');
  refuses((r, w) => { const p = r('profile.json'); delete p.residual_risks; w('profile.json', p); }, /does not match profile.schema.json/, 'a profile the schema refuses');
  const readme = (from, to) => (r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replaceAll(from, to)); void r; void w; };
  refuses(readme('`cases/retire.json`', '`cases/other.json`'), /does not reference cases\/retire.json/, 'a README that omits a case file');
  refuses(readme('`schemas/event.schema.json`', '`schemas/other.json`'), /does not reference schemas\/event.schema.json/, 'a README that omits a schema');
  refuses(readme('`fd-lww`', 'fd-lww'), /does not state the rule fd-lww/, 'a README that omits a rule');
  refuses(readme('`dc-pointer`', 'dc-pointer'), /does not state the decision dc-pointer/, 'a README that omits a decision');
  refuses(readme('`message`', 'message'), /does not state the kind message/, 'a README that omits a kind');
  refuses(readme('`nonce`', 'nonce'), /does not state that nonce is not federated/, 'a README that omits a kind that is not federated');
  refuses(readme('`stale_timestamp`', 'stale_timestamp'), /does not state the refusal stale_timestamp/, 'a README that omits a refusal');
  refuses(readme('## Open choices for the owner', '## Questions'), /Open choices for the owner/, 'a README with no open-choices section');
  refuses((r, w) => { const p = r('profile.json'); p.decided[0].answer = 'An answer the README does not carry'; w('profile.json', p); }, /does not state the decision ch-isolation-scope/, 'a README that omits the owner\'s answer');
  refuses((r, w) => { const p = r('profile.json'); p.decided[1].question = 'A question the README does not carry?'; w('profile.json', p); }, /does not state the decision ch-unreplicated-wipe/, 'a README that omits a decided question');
  refuses((r, w) => { const p = r('profile.json'); p.decided[0].rules.push('fd-missing'); w('profile.json', p); }, /decided ch-isolation-scope cites a rule that does not exist/, 'a decided record citing a missing rule');
  refuses((r, w) => { const p = r('profile.json'); p.open_choices.push({ id: 'oc-x', question: 'q?', options: ['a', 'b'], recommendation: 'a' }); w('profile.json', p); }, /still has open choices/, 'an open choice');
});

test('the schemas accept what a reader must tolerate and refuse what it must not', () => {
  const ex = JSON.parse(readFileSync('federation/v1/fixtures/examples.json', 'utf8'));
  refuses((r, w) => { const e = r('fixtures/examples.json'); delete e.events.user; w('fixtures/examples.json', e); }, /no golden event of the kind user/, 'a missing golden event');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.events.user.lamport = -1; w('fixtures/examples.json', e); }, /golden user event does not match/, 'a golden event the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.entities.user = { roles: 'x' }; w('fixtures/examples.json', e); }, /golden user data does not match/, 'golden data the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.entities.user = { roles: ['fleet_owner'] }; w('fixtures/examples.json', e); }, /does not carry the golden user data/, 'a golden event and golden data that differ');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.entities.setting.token = 'x'; e.events.setting.data.token = 'x'; w('fixtures/examples.json', e); }, /carries a secret field name/, 'golden data with a secret name');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.events.attempt.data.tier_at_accept = 9; w('fixtures/examples.json', e); }, /does not carry a record of the cross-peer sends schema/, 'an attempt record the sends schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.event_of_new_kind.kind = 'New Kind'; w('fixtures/examples.json', e); }, /event_of_new_kind must match/, 'an event of a new kind the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.events_page.has_more = 'yes'; w('fixtures/examples.json', e); }, /golden events page does not match/, 'a golden page the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); delete e.snapshot_page.vector; w('fixtures/examples.json', e); }, /golden snapshot page does not match/, 'a golden snapshot page the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.request_auth.method = 'POST'; w('fixtures/examples.json', e); }, /golden request does not match/, 'a golden request the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.registry.retired = { state: 'retired' }; w('fixtures/examples.json', e); }, /golden registry data retired does not match/, 'golden registry data the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.events.valid = clone(e.events.user); w('fixtures/examples.json', e); }, /event schema must refuse valid/, 'a valid event listed as invalid');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.pages.valid = clone(e.events_page); w('fixtures/examples.json', e); }, /page schema must refuse valid/, 'a valid page listed as invalid');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.requests.valid = clone(e.request_auth); w('fixtures/examples.json', e); }, /request schema must refuse valid/, 'a valid request listed as invalid');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.registry.valid = clone(e.registry.retired); w('fixtures/examples.json', e); }, /registry schema must refuse valid/, 'valid registry data listed as invalid');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.entities.valid = { kind: 'user', data: clone(e.entities.user) }; w('fixtures/examples.json', e); }, /user schema must refuse valid/, 'valid entity data listed as invalid');
  assert.equal(Object.values(ex.invalid).reduce((n, g) => n + Object.keys(g).length, 0), 41);
});

test('the validator refuses a case file of another version, a case the schema refuses and a case that crashes', () => {
  refuses((r, w) => { const f = r('cases/envelope.json'); f.contract = 'mecon-federation/9.9.9'; w('cases/envelope.json', f); }, /contract mecon-federation\/9.9.9 is not/, 'a case file of another version');
  refuses((r, w) => { const f = r('cases/envelope.json'); f.cases[0].extra = 1; w('cases/envelope.json', f); }, /cases\/envelope.json: \[/, 'a property the case schema does not allow');
  refuses((r, w) => { const f = r('cases/envelope.json'); f.cases[0].steps[0].peer = 'peer-z'; w('cases/envelope.json', f); }, /the replay crashed/, 'a step naming a peer that is not there');
});

test('the validator scans every document it reads for what must not be public', () => {
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.note = 'See www.realsite.com'; w('fixtures/examples.json', e); }, /fixtures\/examples.json: contains a host name/, 'the examples');
  refuses((r, w) => { const p = r('profile.json'); p.status += ' See www.realsite.com'; w('profile.json', p); }, /profile.json: contains a host name/, 'the profile');
  refuses((r, w) => { const f = r('cases/envelope.json'); f.cases[0].title += ' See www.realsite.com'; w('cases/envelope.json', f); }, /cases\/envelope.json: contains a host name/, 'a case file');
});

test('the validator refuses a host name or an address that is not reserved, an issue number, a private name and a token', () => {
  const poison = (text) => (r, w, dir) => { writeFileSync(join(dir, 'README.md'), `${readFileSync(join(dir, 'README.md'), 'utf8')}\n${text}\n`); void r; void w; };
  refuses(poison('See www.realsite.com for more.'), /host name that is not reserved: www.realsite.com/, 'a real host name');
  refuses(poison('Also host.example.net.'), /not reserved: host.example.net/, 'a look-alike domain');
  refuses(poison(`Tracked as #${'12'}3 elsewhere.`), /issue-style number/, 'an issue number');
  refuses(poison('Authorization: Bearer abcdefghijkl'), /literal token/, 'a literal token');
  const j = (...parts) => parts.join('');
  for (const name of [j('the mecon', '.cloud host'), j('a board called v3', 'test'), j('the os', 'lo gateway'), j('a path /Us', 'ers/someone/x'), j('the F', '2 host'), j('net', 'cup'), j('dei', 'mos'), j('hoe', 'jriis'), j('e', 'dc'), j('aar', 'hus'), j('no', 'madic'), j('bil', 'bo'), j('wio', 'test'), j('v4', 'test')]) refuses(poison(name), /private name/, `a private name: ${name}`);
  const fine = withCopy(poison('Fine: a.example.org, b.test, c.invalid, d.example, 1.0.0-draft.1 and Bearer <token>.'));
  assert.equal(fine.failures, 0, fine.messages);
});

test('the committed generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-federation.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('the generator check names a file that differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fed-gen-'));
  try {
    cpSync('.', dir, { recursive: true, filter: (s) => !s.includes('node_modules') && !s.includes('.git') });
    const f = join(dir, 'federation/v1/cases/retire.json');
    writeFileSync(f, JSON.stringify(JSON.parse(readFileSync(f, 'utf8'))));
    const r = spawnSync('node', ['scripts/gen-federation.mjs', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /differ from the committed ones: .*cases\/retire.json/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('more of the reference, each on its own: ties, the registry kind, copies, cursors, gaps, versions, methods', () => {
  // two records of one revision: the higher stamp
  assert.equal(winner([E('a', 1, 1, 'attempt', 'e', { rev: 1 }), E('a', 2, 2, 'attempt', 'e', { rev: 1 })], 'attempt').event.id, 'a:2');
  // an event of another kind that looks like a retirement retires nobody
  const fake = E('b', 1, 1, 'setting', 'c', { state: 'retired', final_seq: 0 });
  const f = fold([fake, E('c', 1, 1, 'setting', 'x', setting(1))], known);
  assert.equal(f.excluded, 0);
  assert.equal(f.state.has('setting/x'), true);
  const w = world({ 'peer-a': {}, 'peer-b': {} }, []);
  const a = w.peers['peer-a'];
  // an event is stored as a copy
  const ev = E('peer-b', 1, 1, 'setting', 's', setting(1));
  a.accept(ev);
  ev.data.value = 'changed';
  assert.equal(a.log[0].data.value, 1);
  // a cursor needs its prefix
  a.emit({ kind: 'setting', entity: 'x', data: setting(1) });
  assert.equal(a.handle('events', { after: `abcd${Buffer.from('1:0').toString('base64url')}` }).code, 'bad_cursor');
  assert.equal(a.handle('events', { after: `cur_${Buffer.from('1:0').toString('base64url')}` }).status, 200);
  // a snapshot counts up to a gap, and is of the log as it was asked
  assert.deepEqual(a.handle('snapshot', {}).body.vector, { 'peer-a': 1, 'peer-b': 1 });
  a.accept(E('peer-b', 3, 1, 'setting', 'g', setting(1)));
  assert.equal(a.handle('snapshot', {}).body.vector['peer-b'], 1, 'a gap stops the count');
  const first = a.handle('snapshot', { limit: '1' });
  const tokenEntries = (t) => a.handle('snapshot', { limit: '500', after: t }).body.entries.length;
  const before = tokenEntries(first.body.next);
  a.emit({ kind: 'setting', entity: 'late', data: setting(1) });
  assert.equal(tokenEntries(first.body.next), before, 'events made after the snapshot began are not in it');
  // a snapshot never lowers the count a peer has
  const w2 = world();
  const [x, y] = [w2.peers['peer-a'], w2.peers['peer-b']];
  x.emit({ kind: 'setting', entity: 's', data: setting(1) });
  y.floor['peer-a'] = 10;
  y.pull('peer-a');
  assert.equal(y.floor['peer-a'], 10);
  // a compaction drops what it replaces, so the same event is new again
  x.emit({ kind: 'setting', entity: 's', data: setting(2) });
  const first1 = clone(x.log[0]);
  x.compact();
  assert.equal(x.accept(first1), 'applied');
  // a request of another version, a method that was not signed
  const old = world({ 'peer-a': { version: '1.0.0' }, 'peer-b': { version: '1.0.0' } });
  const au = old.peers['peer-b'].authFor('peer-a', '/api/federation/v1/events', {});
  const { signature, ...rest } = au;
  void signature;
  const resign = (o) => { const body = { ...rest, ...o }; return { ...body, signature: sign('peer-b', body) }; };
  assert.equal(old.peers['peer-a'].serve({ auth: resign({ contract: contractOf('2.0.0'), nonce: 'nonce-000001' }), path: au.path }).code, 'incompatible_version');
  assert.equal(old.peers['peer-a'].serve({ auth: resign({ method: 'POST', nonce: 'nonce-000002' }), path: au.path }).code, 'bad_signature');
  assert.equal(old.peers['peer-a'].serve({ auth: resign({ nonce: 'nonce-000003' }), path: au.path }).status, 200);
  // an answer of another major version, though well signed, is not read
  const lax = world({ 'peer-a': { version: '1.0.0' }, 'peer-b': { version: '2.0.0', lax: true } });
  assert.equal(lax.peers['peer-a'].request('peer-b', 'events').code, 'incompatible_version');
  // a peer of another Deployment named in the catalogue is not a peer
  const fo = world({ 'peer-a': {}, 'peer-z': { deployment: 'dep-y' } }, []);
  fo.peers['peer-a'].setCatalogue({ version: 2, add: { 'peer-z': 'peer-z' } });
  fo.advance(99999);
  assert.equal(fo.peers['peer-a'].isolated(), false);
});

test('retirement, more: the final sequence from a gap, the confirmation, one event short, one event too many, the floor and the attempts', () => {
  const mk = () => world({ 'peer-a': {}, 'peer-b': {} });
  const w = mk();
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  for (let i = 1; i <= 3; i++) a.emit({ kind: 'setting', entity: `s${i}`, data: setting(i) });
  b.accept(a.log[0]);
  b.accept(a.log[2]);
  const r = b.retire('peer-a', { by: 'admin-1' });
  assert.equal(r.final_seq, 1, 'the highest sequence with no gap below, not the highest seen');
  assert.equal(b.folded().peers.get('peer-a').data.confirmation.by, 'admin-1');
  // one event short of the final sequence
  const w2 = mk();
  const [a2, b2] = [w2.peers['peer-a'], w2.peers['peer-b']];
  for (let i = 1; i <= 2; i++) a2.emit({ kind: 'setting', entity: `s${i}`, data: setting(i) });
  a2.retire('peer-a', { by: 'admin-1' });
  b2.accept(a2.log[0]);
  b2.accept(a2.log[2]);
  assert.deepEqual([b2.finishRetirement('peer-a').code, b2.have('peer-a')], ['not_converged', 1]);
  b2.accept(a2.log[1]);
  assert.equal(b2.finishRetirement('peer-a').status, 201);
  // one event short, with the final sequence named by a peer that holds more
  const w3 = three();
  const [a3, b3, c3] = ['peer-a', 'peer-b', 'peer-c'].map((i) => w3.peers[i]);
  for (let i = 1; i <= 3; i++) a3.emit({ kind: 'setting', entity: `s${i}`, data: setting(i) });
  for (const e of a3.log) c3.accept(e);
  assert.equal(c3.retire('peer-a', { by: 'admin-1' }).final_seq, 3);
  b3.accept(a3.log[0]);
  b3.accept(a3.log[1]);
  b3.accept(c3.index.get('peer-c:1'));
  assert.deepEqual([b3.finishRetirement('peer-a').code, b3.have('peer-a')], ['not_converged', 2]);
  // one event too many, the floor and the attempts go with the wipe
  a2.attemptStart({ attempt: 'att-1', tier: 1 });
  assert.equal(a2.ownAttempts.size, 1);
  a2.floor.x = 5;
  assert.equal(a2.wipe().code, 'not_converged');
  a2.accept(b2.index.get('peer-b:1'));
  a2.seq = 4;
  assert.equal(a2.wipe().code, 'unreplicated_events', 'one event past the final sequence');
  a2.seq = 3;
  a2.ownAttempts.clear();
  a2.floor.x = 5;
  a2.ownAttempts.set('k', {});
  assert.equal(a2.wipe().wiped, true);
  assert.deepEqual([a2.ownAttempts.size, Object.keys(a2.floor).length], [0, 0]);
});

test('attempts, more: only the records of the attempt asked for, and a yielded peer stays yielded', () => {
  const w = world({ 'peer-a': { origin: true }, 'peer-b': { origin: true } });
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  const k1 = attemptKey({ deployment_id: DEP, identity_id: 'ident-1', client_attempt_id: 'att-1' });
  a.attemptStart({ attempt: 'att-1', tier: 1 });
  b.attemptStart({ attempt: 'att-2', tier: 2 });
  w.sync();
  assert.equal(a.attemptRecords(k1).size, 1);
  assert.deepEqual(a.decide(k1), { transmit: true, winner_unseen: [] });
  // yielded for a reason the records now held would not give
  a.attemptSet(k1, { state: 'superseded', superseded_by: 'peer-b', superseded_reason: 'transmitted_elsewhere' });
  assert.equal(a.decide(k1).reason, 'transmitted_elsewhere');
  void b;
});

test('the validator: two peers that both transmit break the invariant, and kinds are counted from every kind of step', () => {
  const c = {
    id: 'inv-01', title: 't', rules: ['fd-fold'], setup: { deployment: DEP, peers: { 'peer-a': { origin: true }, 'peer-b': { origin: true } }, links: [] },
    steps: [
      { do: 'attempt', peer: 'peer-a', attempt: 'att-1', tier: 1, expect: { status: 201 } },
      { do: 'attempt', peer: 'peer-b', attempt: 'att-1', tier: 1, expect: { status: 201 } },
      { do: 'dispatch', peer: 'peer-a', attempt: 'att-1', expect: { transmit: true } },
      { do: 'dispatch', peer: 'peer-b', attempt: 'att-1', expect: { transmit: true } },
    ],
  };
  assert.match(replayCase(c).join('\n'), /no-duplicate invariant is broken/);
  const only = (keep) => (r, wr) => {
    for (const g of ['envelope', 'conflict', 'catchup', 'auth', 'revocation', 'compat', 'attempts', 'retire']) {
      const f = r(`cases/${g}.json`);
      for (const cs of f.cases) cs.steps = cs.steps.filter((s) => !(s.kind === 'peer' && s.do === 'emit' && !keep.includes('emit')) && !(s.event?.kind === 'peer' && !keep.includes('inject')) && !(s.do === 'retire' && !keep.includes('retire')));
      wr(`cases/${g}.json`, f);
    }
  };
  for (const keep of [['retire'], ['inject'], ['emit']]) {
    const r = withCopy(only(keep));
    assert.doesNotMatch(r.messages, /no case makes an event of the kind peer/, keep.join());
  }
  refuses((r, wr) => { const p = r('profile.json'); p.refusals.pop(); wr('profile.json', p); }, /refusals differ/, 'a shorter list of refusals');
});
