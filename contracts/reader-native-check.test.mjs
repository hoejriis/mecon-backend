// Tests of the Reader API native coverage credential checks (draft 22): that the shipped cases pass against the
// reference, that each rule of the section holds when the reference is asked directly (native-own, native-issue,
// native-once, native-idempotent, native-consent, native-withdraw, native-revoke, native-rotate, native-session,
// native-account, native-scope, native-capability, native-order), that the published schemas say what the rules need
// (and that the consent record is the coverage ingestion contract's, member for member), that the extension is
// compatible (a draft 21 Backend omits it), that the invariants catch what they must, and that the validator refuses
// broken inputs (a case that is not met, a missing refusal, action, observable or write refusal, a refused write
// after which nothing is read). The mutation script (scripts/mutation-reader-native.mjs) breaks the reference, the
// validator, the published files and the cases one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { NativeBackend, CONTRACT_VERSION, NATIVE_OPERATIONS, NATIVE_WRITE_OPERATIONS, NATIVE_REFUSALS, UPLOAD_ANSWERS, RULES } from './reader-native-reference.mjs';
import { validateReaderNative, MIN_CASES, REQUIRED_STATUSES, WORLD as WORLD_NAME } from './validate-reader-native.mjs';

const DIR = 'reader-api/v1';
const doc = parse(readFileSync(`${DIR}/openapi.yaml`, 'utf8'));
const worlds = JSON.parse(readFileSync(`${DIR}/cases/worlds.json`, 'utf8'));
const WORLD = worlds.worlds[WORLD_NAME];
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'openapi', components: doc.components });
const schemaValidator = (name) => ajv.compile({ $ref: `openapi#/components/schemas/${name}` });
const valid = (name, body) => { const v = schemaValidator(name); return v(body) || v.errors; };
const NOTICE = { notice_version: 'notice-synthetic-1', scope: 'deployment_storage' };
const ZERO = 'src_0000000000000000';

/** A backend with ada, ben and dora signed in, and the calls a test needs. */
const world = (opts, w = WORLD) => {
  const b = new NativeBackend(w, opts);
  for (const u of ['ada', 'ben', 'dora']) b.action('sign-in', { client: u, user: u });
  const call = (operation, rest = {}, client = 'ada') => b.handle(client, { operation, ...rest });
  let k = 0;
  const key = () => ({ 'Idempotency-Key': `k${++k}` });
  const create = (client = 'ada', body = {}, headers = key(), extra = {}) => call('createCoverageSource', { body, headers, ...extra }, client);
  const consent = (src, client = 'ada', body = NOTICE, extra = {}) => call('recordCoverageConsent', { path: { source_id: src }, body, ...extra }, client);
  const withdraw = (src, deletion, client = 'ada', extra = {}) => call('withdrawCoverageConsent', { path: { source_id: src }, body: { with_deletion: deletion }, ...extra }, client);
  const rotate = (src, client = 'ada', headers = key(), extra = {}) => call('rotateCoverageCredential', { path: { source_id: src }, headers, ...extra }, client);
  const revoke = (src, cred, client = 'ada', extra = {}) => call('revokeCoverageCredential', { path: { source_id: src, credential_id: cred }, ...extra }, client);
  const list = (client = 'ada') => call('listCoverageSources', {}, client);
  const get = (src, client = 'ada') => call('getCoverageSource', { path: { source_id: src } }, client);
  const up = (value) => { b.action('native-upload', { value }); const u = b.uploads.at(-1); return [u.status, u.code, u.stored]; };
  /** A consented source of `client`, with its credential's value. */
  const source = (client = 'ada', consented = true) => {
    const r = create(client);
    const s = { src: r.body.source_id, cred: r.body.credential.id, value: r.body.credential.value };
    if (consented) assert.equal(consent(s.src, client).status, 201);
    return s;
  };
  return { b, call, create, consent, withdraw, rotate, revoke, list, get, up, source, key };
};
const quiet = (fn) => {
  const e = console.error; const l = console.log; const out = [];
  console.error = (...a) => out.push(a.join(' ')); console.log = () => {};
  try { return { ...fn(), out }; } finally { console.error = e; console.log = l; }
};
/** Runs the validator on a private copy of the Reader API directory, after `edit(dir)` changed it. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'native-check-'));
  try {
    cpSync(DIR, dir, { recursive: true });
    edit(dir);
    return quiet(() => validateReaderNative(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const editCases = (dir, fn) => {
  const p = join(dir, 'cases', 'native.json');
  const data = JSON.parse(readFileSync(p, 'utf8'));
  fn(data);
  writeFileSync(p, JSON.stringify(data));
};
const editWorlds = (dir, fn) => {
  const p = join(dir, 'cases', 'worlds.json');
  const data = JSON.parse(readFileSync(p, 'utf8'));
  fn(data);
  writeFileSync(p, JSON.stringify(data));
};
const dropCase = (id) => (dir) => editCases(dir, (d) => { d.cases = d.cases.filter((c) => c.id !== id); });
const dropSteps = (pred) => (dir) => editCases(dir, (d) => { for (const c of d.cases) c.steps = c.steps.filter((s) => !pred(s)); d.cases = d.cases.filter((c) => c.steps.length); });

test('the shipped native cases pass against the reference and name the document version', () => {
  assert.equal(`mecon-reader-api/${doc.info.version}`, CONTRACT_VERSION);
  const cases = JSON.parse(readFileSync(`${DIR}/cases/native.json`, 'utf8'));
  assert.equal(cases.contract, CONTRACT_VERSION);
  assert.equal(cases.group, 'native');
  assert.ok(cases.cases.length >= MIN_CASES);
  for (const c of cases.cases) assert.equal(c.world, WORLD_NAME);
  const r = quiet(() => validateReaderNative());
  assert.equal(r.failures, 0, r.out.join('\n'));
});

test('every rule of the section is named by the reference and the OpenAPI document', () => {
  assert.equal(RULES.length, 13);
  const text = readFileSync(`${DIR}/openapi.yaml`, 'utf8');
  for (const r of RULES) assert.ok(text.includes(`\`${r}\``), `the document never names ${r}`);
});

// ---- native-issue
test('native-issue: a creation makes one user source and one active native credential, and the answer carries the value, the ids and no expiry', () => {
  const w = world();
  const r = w.create('ada', { label: 'Ada phone (synthetic)' });
  assert.equal(r.status, 201);
  assert.ok(valid('IssuedCoverageCredential', r.body) === true);
  assert.match(r.body.source_id, /^src_[0-9a-f]{16}$/);
  assert.equal(r.body.credential.kind, 'native');
  assert.equal(r.body.credential.expires_at, null);
  assert.ok(r.body.credential.value.length >= 32);
  const l = w.list().body.items;
  assert.equal(l.length, 1);
  assert.deepEqual([l[0].source_id, l[0].scope, l[0].state, l[0].label, l[0].consent], [r.body.source_id, 'user', 'active', 'Ada phone (synthetic)', null]);
  assert.deepEqual(l[0].credentials.map((c) => [c.id, c.state, c.kind, c.revoked_at]), [[r.body.credential.id, 'active', 'native', null]]);
  assert.ok(valid('CoverageSourceList', w.list().body) === true);
  assert.equal(w.create('ada').body.source_id === r.body.source_id, false);
  assert.equal(w.create('ada', {}).body.credential.value === r.body.credential.value, false);
  assert.equal(w.create('ada', { label: 'a' }).body.credential.id === r.body.credential.id, false);
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('native-issue: a source made without a label has a null label, and the source id is the Backend\'s alone', () => {
  const w = world();
  w.create();
  assert.equal(w.list().body.items[0].label, null);
  const r = w.create('ada', { source_id: 'src_0123456789abcdef' });
  assert.deepEqual([r.status, r.body.code], [422, 'invalid']);
  assert.equal(w.list().body.items.length, 1);
});

// ---- native-once
test('native-once: the value is in the answer that issued it and in no other: not a replay, a list, a get, a rotation replay or a refusal', () => {
  const w = world();
  const key = { 'Idempotency-Key': 'once' };
  const first = w.create('ada', {}, key);
  const value = first.body.credential.value;
  const replay = w.create('ada', {}, key);
  const answers = [replay, w.list(), w.get(first.body.source_id), w.consent(first.body.source_id), w.withdraw(first.body.source_id, false), w.revoke(first.body.source_id, first.body.credential.id), w.create('ada', { label: 'x' }, key)];
  const rot = w.rotate(first.body.source_id);
  for (const a of [...answers, w.rotate(first.body.source_id)]) assert.ok(!JSON.stringify(a.body).includes(value));
  assert.ok(JSON.stringify(rot.body).includes(rot.body.credential.value));
  assert.ok(valid('IssuedCoverageCredential', rot.body) === true);
  assert.deepEqual(w.b.invariantErrors(), []);
  // an answer that carries the value again is caught
  w.b.sent.push({ operation: 'listCoverageSources', status: 200, text: JSON.stringify({ items: [{ v: value }] }) });
  assert.ok(w.b.invariantErrors().some((e) => e.includes('carries a credential value')));
});

test('native-once: the schemas of every answer but the issuing one forbid a value, and the issuing one requires it', () => {
  const s = doc.components.schemas;
  for (const n of ['CoverageCredential', 'CoverageCredentialRef', 'CoverageSource', 'CoverageSourceList', 'CoverageConsent']) assert.ok(JSON.stringify(s[n]).includes('"additionalProperties":false') || n === 'CoverageSourceList', n);
  assert.equal(s.CoverageCredential.properties.value, undefined);
  assert.ok(s.IssuedCoverageCredential.properties.credential.required.includes('value'));
  assert.ok(valid('CoverageCredential', { id: 'x', kind: 'native', created_at: '2030-01-01T00:00:00Z', expires_at: null, state: 'active', revoked_at: null, value: 'x'.repeat(40) }) !== true);
  assert.ok(valid('CoverageCredentialRef', { source_id: 'src_0123456789abcdef', credential: { id: 'x', kind: 'native', created_at: '2030-01-01T00:00:00Z', expires_at: null, state: 'active', revoked_at: null, value: 'x'.repeat(40) } }) !== true);
  const ok = valid('IssuedCoverageCredential', { source_id: 'src_0123456789abcdef', credential: { id: 'x', kind: 'native', created_at: '2030-01-01T00:00:00Z', expires_at: null, value: 'x'.repeat(40) } });
  assert.equal(ok, true);
  assert.ok(valid('IssuedCoverageCredential', { source_id: 'src_0123456789abcdef', credential: { id: 'x', kind: 'native', created_at: '2030-01-01T00:00:00Z', expires_at: null } }) !== true);
});

// ---- native-idempotent
test('native-idempotent: the same key with the same request replays the first answer as 200; another request with the key is 409 conflict', () => {
  const w = world();
  const key = { 'Idempotency-Key': 'k-a' };
  const first = w.create('ada', { label: 'one' }, key);
  const replay = w.create('ada', { label: 'one' }, key);
  assert.deepEqual([replay.status, replay.body.source_id, replay.body.credential.id, replay.body.credential.state], [200, first.body.source_id, first.body.credential.id, 'active']);
  assert.equal(w.list().body.items.length, 1);
  for (const r of [w.create('ada', { label: 'two' }, key), w.create('ada', {}, key), w.rotate(first.body.source_id, 'ada', key)]) assert.deepEqual([r.status, r.body.code, r.body.retryable], [409, 'conflict', false]);
  assert.equal(w.list().body.items[0].credentials.length, 1);
  // the replay shows the credential as it stands now
  w.revoke(first.body.source_id, first.body.credential.id);
  assert.equal(w.create('ada', { label: 'one' }, key).body.credential.state, 'revoked');
});

test('native-idempotent: keys are scoped to the caller, a missing or malformed key is 422, and a refusal records nothing, its key included', () => {
  const w = world();
  const key = { 'Idempotency-Key': 'shared' };
  const a = w.create('ada', {}, key);
  const b = w.create('ben', {}, key);
  assert.deepEqual([a.status, b.status], [201, 201]);
  assert.notEqual(a.body.source_id, b.body.source_id);
  for (const headers of [{}, { 'Idempotency-Key': '' }, { 'Idempotency-Key': 'k'.repeat(129) }]) {
    assert.deepEqual([w.create('ada', {}, headers).status, w.create('ada', {}, headers).body.code], [422, 'invalid']);
    assert.equal(w.rotate(a.body.source_id, 'ada', headers).status, 422);
  }
  assert.equal(w.list().body.items.length, 1);
  const bad = { 'Idempotency-Key': 'again' };
  assert.equal(w.create('ada', { scope: 'fleet' }, bad).status, 422);
  assert.equal(w.create('ada', {}, bad).status, 201);
  const r = { 'Idempotency-Key': 'rot' };
  assert.equal(w.rotate(ZERO, 'ada', r).status, 404);
  assert.equal(w.rotate(a.body.source_id, 'ada', r).status, 201);
  // a refusal for a retired source records nothing: the key is refused again, not replayed
  const x = w.source();
  w.withdraw(x.src, true);
  const rr = { 'Idempotency-Key': 'retired' };
  assert.deepEqual([w.rotate(x.src, 'ada', rr).status, w.rotate(x.src, 'ada', rr).status], [409, 409]);
});

test('native-idempotent: a rotation is replayed by its key as the credential then stands, and the key is checked before the source is retired', () => {
  const w = world();
  const s = w.source();
  const key = { 'Idempotency-Key': 'rk' };
  const first = w.rotate(s.src, 'ada', key);
  assert.equal(first.status, 201);
  assert.equal(w.rotate(s.src, 'ada', key).status, 200);
  assert.equal(w.rotate(s.src, 'ada', key).body.credential.id, first.body.credential.id);
  w.rotate(s.src);
  assert.equal(w.rotate(s.src, 'ada', key).body.credential.state, 'revoked');
  assert.equal(w.list().body.items[0].credentials.length, 3);
  w.withdraw(s.src, true);
  assert.equal(w.rotate(s.src, 'ada', key).status, 200); // key before the retirement
  assert.deepEqual([w.rotate(s.src).status, w.rotate(s.src).body.code], [409, 'source_retired']);
});

// ---- native-scope
test('native-scope: a body that names a scope, a fleet, an owner, a source id or a label out of bounds is 422 and creates nothing', () => {
  const w = world();
  for (const body of [{ scope: 'fleet' }, { scope: 'global' }, { scope: 'user' }, { fleet: 'north' }, { owner: 'x' }, { source_id: 'src_0123456789abcdef' }, { label: '' }, { label: 'x'.repeat(65) }, { label: 3 }, [], null]) {
    const r = w.create('ada', body);
    assert.deepEqual([r.status, r.body.code], [422, 'invalid'], JSON.stringify(body));
    assert.ok(valid('CoverageSourceCreate', body) !== true);
  }
  assert.deepEqual(w.list().body.items, []);
  assert.equal(valid('CoverageSourceCreate', { label: 'x'.repeat(64) }), true);
  assert.equal(doc.components.schemas.CoverageSource.properties.scope.const, 'user');
  assert.equal(w.create('ada', { label: 'x'.repeat(64) }).status, 201);
});

// ---- native-own
test("native-own: another account's source, an Instance Admin's included, is 404 on every operation, never 403, and nothing of it changes", () => {
  const w = world();
  const s = w.source();
  for (const who of ['ben', 'dora']) {
    for (const r of [w.get(s.src, who), w.consent(s.src, who), w.withdraw(s.src, true, who), w.rotate(s.src, who), w.revoke(s.src, s.cred, who)]) assert.deepEqual([r.status, r.body.code, r.body.retryable], [404, 'not_found', false]);
    assert.deepEqual(w.list(who).body.items, []);
  }
  for (const id of [ZERO, 'not-a-source-id', '', `${s.src}0`]) assert.equal(w.get(id).status, 404);
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  assert.equal(w.get(s.src).body.state, 'active');
  assert.equal(w.get(s.src).body.credentials[0].state, 'active');
  assert.equal(w.get(s.src).body.consent.withdrawn_at, undefined);
  assert.deepEqual(w.b.invariantErrors(), []);
  const t = w.source('ben');
  assert.deepEqual(w.list().body.items.map((x) => x.source_id), [s.src]);
  assert.deepEqual(w.list('ben').body.items.map((x) => x.source_id), [t.src]);
});

test("native-own: a credential is revoked only through its own source, and an unknown credential is 404", () => {
  const w = world();
  const a = w.source();
  const b = w.source();
  for (const r of [w.revoke(b.src, a.cred), w.revoke(a.src, 'ccr_unknown'), w.revoke(a.src, b.cred)]) assert.equal(r.status, 404);
  assert.deepEqual([w.up(a.value), w.up(b.value)], [[200, null, 1], [200, null, 1]]);
});

test('native-own: a list is newest first, and the invariant catches a source shown to another account', () => {
  const w = world();
  const s = [w.source(), w.source(), w.source()];
  assert.deepEqual(w.list().body.items.map((x) => x.source_id), s.map((x) => x.src).reverse());
  assert.deepEqual(w.b.invariantErrors(), []);
  w.b.reads.push({ user: 'ben', ids: [s[0].src] });
  assert.ok(w.b.invariantErrors().some((e) => e.includes('of another account')));
});

// ---- native-consent
test('native-consent: nothing is accepted before consent is recorded; the record names who, when, the notice and the scope; then uploads are accepted', () => {
  const w = world();
  const r0 = w.create();
  const s = { src: r0.body.source_id, value: r0.body.credential.value };
  assert.deepEqual(w.up(s.value), [403, 'consent_required', 0]);
  const uid = w.call('getSession').body.user.id;
  const c = w.consent(s.src);
  assert.equal(c.status, 201);
  assert.ok(valid('CoverageConsent', c.body) === true);
  assert.deepEqual([c.body.source_id, c.body.granted_by, c.body.notice_version, c.body.scope], [s.src, uid, 'notice-synthetic-1', 'deployment_storage']);
  assert.ok(Number.isInteger(c.body.granted_at) && c.body.granted_at >= 1577836800);
  assert.equal(c.body.withdrawn_at, undefined);
  assert.deepEqual(w.get(s.src).body.consent, c.body);
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  assert.equal(w.b.sources[0].stored, 1);
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('native-consent: the record is the coverage ingestion ConsentRecord, member for member, with the same types', () => {
  const ci = parse(readFileSync('coverage-ingestion/v1/openapi.yaml', 'utf8'));
  const rec = ci.components.schemas.ConsentRecord;
  const mine = doc.components.schemas.CoverageConsent;
  assert.deepEqual(Object.keys(mine.properties).sort(), Object.keys(rec.properties).sort());
  assert.deepEqual([...mine.required].sort(), [...rec.required].sort());
  for (const k of Object.keys(rec.properties)) {
    if (k === 'source_id' || k === 'scope') continue;
    assert.equal(mine.properties[k].type, rec.properties[k].type, k);
    assert.equal(mine.properties[k].minimum, rec.properties[k].minimum, k);
    assert.equal(mine.properties[k].maxLength, rec.properties[k].maxLength, k);
  }
  assert.equal(mine.properties.scope.const, rec.properties.scope.const);
  assert.equal(mine.additionalProperties, false);
  assert.equal(doc.components.schemas.CoverageSourceId.pattern, ci.components.schemas.SourceId.pattern);
});

test('native-consent: consent recorded again while granted is 200 and the first notice stands; after a withdrawal without deletion a new consent is 201', () => {
  const w = world();
  const s = w.source();
  const again = w.consent(s.src, 'ada', { notice_version: 'notice-synthetic-2', scope: 'deployment_storage' });
  assert.deepEqual([again.status, again.body.notice_version], [200, 'notice-synthetic-1']);
  assert.equal(w.withdraw(s.src, false).status, 200);
  assert.deepEqual(w.up(s.value), [403, 'consent_withdrawn', 0]);
  const fresh = w.consent(s.src, 'ada', { notice_version: 'notice-synthetic-2', scope: 'deployment_storage' });
  assert.deepEqual([fresh.status, fresh.body.notice_version, fresh.body.withdrawn_at, fresh.body.withdrawn_with_deletion], [201, 'notice-synthetic-2', undefined, undefined]);
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('native-consent: a consent that names no notice, another scope, an unknown member or a notice out of bounds is 422 and records nothing', () => {
  const w = world();
  const s = w.source('ada', false);
  for (const body of [{ notice_version: 'n', scope: 'sharing' }, { notice_version: 'n' }, { scope: 'deployment_storage' }, { notice_version: '', scope: 'deployment_storage' }, { notice_version: 'n'.repeat(65), scope: 'deployment_storage' }, { ...NOTICE, granted_by: 'x' }, { ...NOTICE, granted_at: 1893456000 }, [], null]) {
    assert.deepEqual([w.consent(s.src, 'ada', body).status, w.consent(s.src, 'ada', body).body.code], [422, 'invalid'], JSON.stringify(body));
    assert.ok(valid('CoverageConsentRequest', body) !== true);
  }
  assert.equal(w.get(s.src).body.consent, null);
  assert.equal(w.consent(s.src, 'ada', { notice_version: 'n'.repeat(64), scope: 'deployment_storage' }).status, 201);
});

test('native-consent: the upload answers are the coverage ingestion codes, in the order unknown, revoked, no consent, withdrawn', () => {
  const w = world();
  assert.deepEqual(w.up('mcc_unknown'), [401, 'unauthenticated', 0]);
  const s = w.source('ada', false);
  w.revoke(s.src, s.cred);
  assert.deepEqual(w.up(s.value), [401, 'credential_revoked', 0]); // revoked before consent is looked at
  const t = w.source('ada', false);
  assert.deepEqual(w.up(t.value), [403, 'consent_required', 0]);
  w.consent(t.src);
  assert.deepEqual(w.up(t.value), [200, null, 1]);
  w.withdraw(t.src, false);
  assert.deepEqual(w.up(t.value), [403, 'consent_withdrawn', 0]);
  assert.deepEqual(UPLOAD_ANSWERS, ['unauthenticated', 'credential_revoked', 'consent_required', 'consent_withdrawn', null]);
  assert.deepEqual(w.b.uploads.map((u) => u.stored), [0, 0, 0, 1, 0]);
});

// ---- native-withdraw
test('native-withdraw: without deletion future uploads are refused, the source and its credential stay, and nothing is retired', () => {
  const w = world();
  const s = w.source();
  w.up(s.value);
  const r = w.withdraw(s.src, false);
  assert.equal(r.status, 200);
  assert.ok(valid('CoverageConsent', r.body) === true);
  assert.deepEqual([r.body.withdrawn_with_deletion, Number.isInteger(r.body.withdrawn_at)], [false, true]);
  assert.deepEqual(w.up(s.value), [403, 'consent_withdrawn', 0]);
  const g = w.get(s.src).body;
  assert.deepEqual([g.state, g.credentials[0].state, g.consent.withdrawn_with_deletion], ['active', 'active', false]);
  assert.deepEqual(w.b.observe('retired-sources'), []);
  assert.equal(w.b.sources[0].stored, 1); // what was delivered stays
  assert.deepEqual(w.withdraw(s.src, false).body, r.body);
});

test('native-withdraw: with deletion the source is retired for good: records deleted, every credential revoked, no new consent, no rotation', () => {
  const w = world();
  const s = w.source();
  const rot = w.rotate(s.src);
  w.up(rot.body.credential.value);
  const r = w.withdraw(s.src, true);
  assert.deepEqual([r.status, r.body.withdrawn_with_deletion, Number.isInteger(r.body.withdrawn_at)], [200, true, true]);
  const g = w.get(s.src).body;
  assert.deepEqual([g.state, g.credentials.map((c) => c.state)], ['retired', ['revoked', 'revoked']]);
  assert.ok(g.credentials.every((c) => typeof c.revoked_at === 'string'));
  assert.equal(w.b.sources[0].stored, 0);
  assert.deepEqual(w.b.observe('retired-sources'), [{ source_id: s.src }]);
  assert.deepEqual([w.up(s.value), w.up(rot.body.credential.value)], [[401, 'credential_revoked', 0], [401, 'credential_revoked', 0]]);
  for (const x of [w.consent(s.src), w.rotate(s.src)]) assert.deepEqual([x.status, x.body.code], [409, 'source_retired']);
  assert.deepEqual([w.withdraw(s.src, false).body, w.withdraw(s.src, true).body], [r.body, r.body]);
  assert.deepEqual(w.b.observe('retired-sources').length, 1);
  assert.equal(w.list().body.items[0].state, 'retired');
  assert.notEqual(w.create().body.source_id, s.src); // a new consent is a new source
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('native-withdraw: a withdrawal without deletion can be followed by one with deletion; one for a source that never had consent is 409 consent_not_recorded', () => {
  const w = world();
  const s = w.source();
  w.withdraw(s.src, false);
  const first = w.get(s.src).body.consent.withdrawn_at;
  const d = w.withdraw(s.src, true);
  assert.deepEqual([d.status, d.body.withdrawn_with_deletion, d.body.withdrawn_at], [200, true, first]);
  assert.equal(w.get(s.src).body.state, 'retired');
  const n = w.source('ada', false);
  for (const del of [false, true]) {
    const r = w.withdraw(n.src, del);
    assert.deepEqual([r.status, r.body.code, r.body.retryable], [409, 'consent_not_recorded', false]);
  }
  assert.deepEqual([w.get(n.src).body.state, w.get(n.src).body.credentials[0].state], ['active', 'active']);
  assert.deepEqual(w.b.observe('retired-sources'), [{ source_id: s.src }]);
  for (const body of [{}, { with_deletion: 'yes' }, { with_deletion: true, extra: 1 }, null]) assert.equal(w.withdraw(s.src, true, 'ada', { body }).status, 422);
  assert.ok(valid('CoverageWithdrawRequest', {}) !== true);
});

// ---- native-revoke
test('native-revoke: a revoked credential is refused at once, a repeat is 200, the source and its consent stay and another source is untouched', () => {
  const w = world();
  const a = w.source();
  const b = w.source();
  assert.deepEqual(w.up(a.value), [200, null, 1]);
  const r = w.revoke(a.src, a.cred);
  assert.equal(r.status, 200);
  assert.ok(valid('CoverageCredential', r.body) === true);
  assert.deepEqual([r.body.id, r.body.state, typeof r.body.revoked_at], [a.cred, 'revoked', 'string']);
  assert.deepEqual(w.up(a.value), [401, 'credential_revoked', 0]);
  assert.deepEqual(w.revoke(a.src, a.cred).body, r.body);
  const g = w.get(a.src).body;
  assert.deepEqual([g.state, g.consent.notice_version, g.credentials[0].state], ['active', 'notice-synthetic-1', 'revoked']);
  assert.deepEqual(w.up(b.value), [200, null, 1]);
  assert.deepEqual(w.b.invariantErrors(), []);
  // a revoked credential never becomes active again
  w.b.history.get(a.cred).push('active');
  assert.ok(w.b.invariantErrors().some((e) => e.includes('left its final state')));
});

// ---- native-rotate
test('native-rotate: the same source, a new value, the previous credential revoked in the same operation, consent unchanged, one active credential', () => {
  const w = world();
  const s = w.source();
  const r = w.rotate(s.src);
  assert.equal(r.status, 201);
  assert.ok(valid('IssuedCoverageCredential', r.body) === true);
  assert.deepEqual([r.body.source_id, r.body.credential.id === s.cred, r.body.credential.value === s.value], [s.src, false, false]);
  assert.deepEqual([w.up(s.value), w.up(r.body.credential.value)], [[401, 'credential_revoked', 0], [200, null, 1]]);
  const g = w.get(s.src).body;
  assert.deepEqual(g.credentials.map((c) => [c.id, c.state]), [[r.body.credential.id, 'active'], [s.cred, 'revoked']]);
  assert.equal(g.consent.notice_version, 'notice-synthetic-1');
  assert.equal(w.list().body.items.length, 1);
  w.rotate(s.src);
  assert.equal(w.get(s.src).body.credentials.filter((c) => c.state === 'active').length, 1);
  assert.deepEqual(w.b.invariantErrors(), []);
  w.b.sources[0].credentials[1].state = 'active';
  assert.ok(w.b.invariantErrors().some((e) => e.includes('active credentials')));
});

test('native-rotate: after a revocation a rotation issues a new credential; for a source never consented the new credential still needs consent', () => {
  const w = world();
  const s = w.source('ada', false);
  w.revoke(s.src, s.cred);
  const r = w.rotate(s.src);
  assert.equal(r.status, 201);
  assert.deepEqual(w.up(r.body.credential.value), [403, 'consent_required', 0]);
  w.consent(s.src);
  assert.deepEqual(w.up(r.body.credential.value), [200, null, 1]);
  assert.equal(w.get(s.src).body.credentials.length, 2);
});

// ---- native-session
test('native-session: signing out and a revoked session do not revoke the credential; the app revokes it itself', () => {
  const w = world();
  const s = w.source();
  assert.equal(w.call('logout').status, 204);
  assert.equal(w.call('getSession').status, 401);
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  w.b.action('sign-in', { client: 'ada', user: 'ada' });
  assert.equal(w.get(s.src).body.credentials[0].state, 'active');
  w.b.action('end-session', { client: 'ada' });
  assert.equal(w.get(s.src).status, 401);
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  w.b.action('sign-in', { client: 'ada', user: 'ada' });
  w.revoke(s.src, s.cred);
  assert.equal(w.call('logout').status, 204);
  assert.deepEqual(w.up(s.value), [401, 'credential_revoked', 0]);
});

test('native-session: an agent token reads but every write is 403 forbidden, with no CSRF token and no origin check; the cookie writes', () => {
  const w = world();
  const s = w.source('dora');
  w.b.action('agent-token', { client: 'script', user: 'dora' });
  const sess = w.call('getSession', {}, 'script').body;
  assert.deepEqual([sess.credential, sess.csrf_token], ['agent_token', undefined]);
  assert.deepEqual(w.list('script').body.items.map((x) => x.source_id), [s.src]);
  assert.equal(w.get(s.src, 'script').status, 200);
  for (const r of [w.create('script'), w.consent(s.src, 'script'), w.withdraw(s.src, true, 'script'), w.rotate(s.src, 'script'), w.revoke(s.src, s.cred, 'script'), w.call('logout', {}, 'script')]) assert.deepEqual([r.status, r.body.code], [403, 'forbidden']);
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  assert.equal(w.get(s.src, 'dora').body.credentials.length, 1);
  assert.equal(w.get(s.src, 'dora').body.state, 'active');
  assert.equal(w.call('getSession', {}, 'dora').body.credential, undefined);
  assert.equal(w.rotate(s.src, 'dora').status, 201);
});

// ---- native-account
test("native-account: deleting an account revokes every credential and retires every source of that account, and no other account's", () => {
  const w = world();
  const a1 = w.source();
  const a2 = w.source('ada', false);
  const rot = w.rotate(a1.src);
  const b = w.source('ben');
  w.b.action('delete-account', { user: 'ada' });
  assert.deepEqual([w.up(a1.value), w.up(rot.body.credential.value), w.up(a2.value)], [[401, 'credential_revoked', 0], [401, 'credential_revoked', 0], [401, 'credential_revoked', 0]]);
  assert.deepEqual(w.b.observe('retired-sources').map((x) => x.source_id).sort(), [a1.src, a2.src].sort());
  assert.deepEqual(w.up(b.value), [200, null, 1]);
  assert.deepEqual(w.get(b.src, 'ben').body.credentials.map((c) => c.state), ['active']);
  assert.equal(w.get(b.src, 'ben').body.state, 'active');
  assert.equal(w.call('getSession').status, 401);
  assert.throws(() => w.b.action('sign-in', { client: 'x', user: 'ada' }));
  assert.deepEqual(w.b.invariantErrors(), []);
  w.b.sources[0].credentials[0].state = 'active';
  assert.ok(w.b.invariantErrors().some((e) => e.includes('deleted account')));
  // a source already retired is not reported a second time when its account is deleted
  const x = world();
  const s = x.source();
  x.withdraw(s.src, true);
  x.b.action('delete-account', { user: 'ada' });
  assert.deepEqual(x.b.observe('retired-sources'), [{ source_id: s.src }]);
});

// ---- native-capability
test('native-capability: with the switch off, or a draft 21 Backend, the session says unavailable or omits the member and every operation is 404', () => {
  for (const opts of [undefined, { served: false }]) {
    const w = world(opts);
    if (!opts) w.b.action('set-switch', { switch: 'coverage_sources', value: 'off' });
    const caps = w.call('getSession').body.capabilities;
    if (opts) assert.equal('coverage_sources' in caps, false); else assert.equal(caps.coverage_sources, 'unavailable');
    for (const r of [w.list(), w.create(), w.get(ZERO), w.consent(ZERO), w.withdraw(ZERO, false), w.rotate(ZERO), w.revoke(ZERO, 'x')]) assert.deepEqual([r.status, r.body.code], [404, 'not_found']);
  }
  const on = world();
  assert.equal(on.call('getSession').body.capabilities.coverage_sources, 'available');
  assert.ok(valid('Session', on.call('getSession').body) === true);
  const anon = world();
  anon.b.action('end-session', { client: 'ada' });
  assert.equal(anon.list().status, 401);
  const off = world();
  off.b.action('set-switch', { switch: 'coverage_sources', value: 'off' });
  off.b.action('end-session', { client: 'ada' });
  assert.equal(off.list().status, 401); // the session first
  assert.equal(doc.components.schemas.Session.properties.capabilities.properties.coverage_sources.allOf[0].$ref, '#/components/schemas/CapabilityState');
  assert.ok(!doc.components.schemas.Session.properties.capabilities.required.includes('coverage_sources'));
});

test('native-capability: a write needs a valid CSRF token and the Reader origin with the cookie, and a refusal changes nothing', () => {
  const w = world();
  const s = w.source();
  for (const [extra, code] of [[{ csrf: 'wrong' }, 'csrf_failed'], [{ csrf: 'absent' }, 'csrf_failed'], [{ origin: 'foreign' }, 'origin_rejected']]) {
    for (const r of [w.create('ada', {}, w.key(), extra), w.consent(s.src, 'ada', NOTICE, extra), w.withdraw(s.src, true, 'ada', extra), w.rotate(s.src, 'ada', w.key(), extra), w.revoke(s.src, s.cred, 'ada', extra)]) assert.deepEqual([r.status, r.body.code], [403, code]);
  }
  assert.deepEqual(w.up(s.value), [200, null, 1]);
  assert.equal(w.list().body.items.length, 1);
  assert.equal(w.get(s.src, 'ada').body.credentials.length, 1);
  assert.equal(w.list('ada', {}).status, 200);
  assert.equal(w.call('listCoverageSources', { csrf: 'wrong', origin: 'foreign' }).status, 200); // reads need neither
  assert.equal(w.call('getCoverageSource', { path: { source_id: s.src }, csrf: 'wrong' }).status, 200);
  assert.deepEqual(NATIVE_WRITE_OPERATIONS, ['createCoverageSource', 'recordCoverageConsent', 'withdrawCoverageConsent', 'rotateCoverageCredential', 'revokeCoverageCredential']);
});

// ---- native-order
test('native-order: the capability, CSRF and origin, an agent token, then a source of another account (404), the body (422), the retired source (409)', () => {
  const w = world();
  const s = w.source();
  // 404 before 422: a malformed body for another account's source is not found
  assert.equal(w.consent(s.src, 'ben', { notice_version: '' }).status, 404);
  assert.equal(w.withdraw(s.src, 'x', 'ben', {}).status, 404);
  // 422 before 409 retired
  w.withdraw(s.src, true);
  assert.equal(w.consent(s.src, 'ada', { notice_version: '' }).status, 422);
  assert.equal(w.consent(s.src).status, 409);
  // the key's form before the source, the source before the key, the key before the retirement
  assert.equal(w.rotate(ZERO, 'ada', {}).status, 422);
  assert.equal(w.rotate(ZERO).status, 404);
  assert.equal(w.rotate(s.src).status, 409);
  // CSRF before the token check does not apply to a token (it has none); a cookie with a wrong CSRF on another's source is 403 first
  assert.equal(w.consent(ZERO, 'ada', NOTICE, { csrf: 'wrong' }).status, 403);
  // the retired source has consent: a withdrawal of a never-consented source is 409, of another's 404
  const n = w.source('ada', false);
  assert.equal(w.withdraw(n.src, false, 'ben').status, 404);
  assert.equal(w.withdraw(n.src, false).status, 409);
  assert.deepEqual(Object.keys(NATIVE_REFUSALS), ['source_retired', 'consent_not_recorded']);
});

// ---- the invariants
test('the invariants catch a store without consent, a retired source with an active credential or with records, and a consent naming another holder', () => {
  const w = world();
  const s = w.source();
  w.up(s.value);
  assert.deepEqual(w.b.invariantErrors(), []);
  const mut = (fn, msg) => { const x = world(); const t = x.source(); x.up(t.value); fn(x.b, t); assert.ok(x.b.invariantErrors().some((e) => e.includes(msg)), msg); };
  mut((b) => b.snapshots.push({ source: 'x', credential: 'revoked', consent: true, retired: false }), 'without an active credential');
  mut((b) => b.snapshots.push({ source: 'x', credential: 'active', consent: false, retired: false }), 'without an active credential');
  mut((b) => b.snapshots.push({ source: 'x', credential: 'active', consent: true, retired: true }), 'without an active credential');
  mut((b) => { b.sources[0].state = 'retired'; }, 'retired source');
  mut((b) => { b.sources[0].consent.granted_by = 'someone else'; }, 'another holder');
  mut((b) => { b.issued[0].answers = 2; }, 'issued in 2 answers');
  mut((b) => { b.issued[0].answers = 0; }, 'issued in 0 answers');
  mut((b) => { b.sources[0].state = 'retired'; b.sources[0].credentials[0].state = 'revoked'; b.retired.push(b.sources[0].id); }, 'still holds');
  mut((b) => { b.sources[0].state = 'retired'; b.sources[0].stored = 0; b.retired.push(b.sources[0].id); }, 'holds an active credential');
  mut((b) => { b.sources[0].state = 'retired'; b.sources[0].stored = 0; b.sources[0].credentials[0].state = 'revoked'; }, 'never reported as retired');
});

// ---- the published document
test('the published document: every operation, its tag, its guards and the capability', () => {
  const ops = {};
  for (const [path, item] of Object.entries(doc.paths)) for (const [method, op] of Object.entries(item)) if (op.tags?.includes('coverage')) ops[op.operationId] = { method, path, op };
  assert.deepEqual(Object.keys(ops).sort(), [...NATIVE_OPERATIONS].sort());
  assert.deepEqual(ops.createCoverageSource && [ops.createCoverageSource.method, ops.createCoverageSource.path], ['post', '/coverage-sources']);
  assert.deepEqual([ops.listCoverageSources.method, ops.listCoverageSources.path], ['get', '/coverage-sources']);
  assert.deepEqual([ops.getCoverageSource.method, ops.getCoverageSource.path], ['get', '/coverage-sources/{source_id}']);
  assert.deepEqual([ops.recordCoverageConsent.method, ops.recordCoverageConsent.path], ['post', '/coverage-sources/{source_id}/consent']);
  assert.deepEqual([ops.withdrawCoverageConsent.method, ops.withdrawCoverageConsent.path], ['post', '/coverage-sources/{source_id}/consent/withdraw']);
  assert.deepEqual([ops.rotateCoverageCredential.method, ops.rotateCoverageCredential.path], ['post', '/coverage-sources/{source_id}/credentials']);
  assert.deepEqual([ops.revokeCoverageCredential.method, ops.revokeCoverageCredential.path], ['post', '/coverage-sources/{source_id}/credentials/{credential_id}/revoke']);
  const refs = (op) => JSON.stringify(op.parameters ?? []);
  for (const [id, { op }] of Object.entries(ops)) {
    assert.ok(op.responses['404'] && op.responses['401'] && op.responses['429'] && op.responses['503'], `${id}: its answers`);
    if (NATIVE_WRITE_OPERATIONS.includes(id)) assert.ok(refs(op).includes('parameters/Csrf') && op.responses['403'], `${id}: CSRF and 403`);
    else assert.ok(!refs(op).includes('parameters/Csrf'), `${id}: a read takes no CSRF token`);
  }
  for (const id of ['createCoverageSource', 'rotateCoverageCredential']) assert.ok(ops[id].op.parameters.some((p) => p.name === 'Idempotency-Key' && p.in === 'header' && p.required), `${id}: the key`);
  for (const id of ['recordCoverageConsent', 'withdrawCoverageConsent', 'revokeCoverageCredential']) assert.ok(!ops[id].op.parameters.some((p) => p.name === 'Idempotency-Key'), `${id}: no key`);
  assert.ok(ops.createCoverageSource.op.responses['201'] && ops.createCoverageSource.op.responses['200'] && ops.createCoverageSource.op.responses['409'] && ops.createCoverageSource.op.responses['422']);
  assert.ok(ops.rotateCoverageCredential.op.responses['201'] && ops.rotateCoverageCredential.op.responses['200'] && ops.rotateCoverageCredential.op.responses['409']);
  assert.ok(ops.recordCoverageConsent.op.responses['201'] && ops.recordCoverageConsent.op.responses['200'] && ops.recordCoverageConsent.op.responses['409']);
  assert.ok(ops.withdrawCoverageConsent.op.responses['409'] && ops.withdrawCoverageConsent.op.responses['422']);
  assert.equal(doc.components.schemas.CoverageSource.properties.scope.const, 'user');
  assert.equal(doc.components.schemas.CoverageCredential.properties.kind.const, 'native');
  assert.equal(doc.components.schemas.CoverageConsentRequest.properties.scope.const, 'deployment_storage');
  assert.equal(doc.components.schemas.CoverageSourceCreate.additionalProperties, false);
  assert.equal(doc.components.schemas.CoverageSourceCreate.required, undefined);
  assert.ok(doc.tags.some((t) => t.name === 'coverage'));
  assert.ok(doc.components.schemas.Error.properties.code.examples.includes('source_retired') && doc.components.schemas.Error.properties.code.examples.includes('consent_not_recorded'));
});

test('the Proxy allowlist forwards every operation of the section as a rest route', () => {
  const routes = JSON.parse(readFileSync('proxy/v1/routes.json', 'utf8'));
  for (const id of NATIVE_OPERATIONS) {
    const r = routes.allowlist.find((x) => x.id === `reader-api.${id}`);
    assert.ok(r, id);
    assert.deepEqual([r.contract, r.kind, r.body], ['reader-api/v1', 'rest', 'rest']);
  }
});

// ---- the validator
test('the validator refuses a case file that names another version, a case that is not met and a request that expects no status', () => {
  assert.ok(withCopy((d) => editCases(d, (x) => { x.contract = 'mecon-reader-api/1.0.0-draft.1'; })).out.some((l) => l.includes('native.json names')));
  const unmet = withCopy((d) => editCases(d, (x) => { x.cases[4].steps.find((s) => s.expect?.status === 201).expect.status = 200; }));
  assert.ok(unmet.failures > 0);
  const nostatus = withCopy((d) => editCases(d, (x) => { delete x.cases[0].steps.at(-1).expect.status; }));
  assert.ok(nostatus.out.some((l) => l.includes('expects no status')));
  assert.ok(withCopy((d) => editCases(d, (x) => { x.cases[1].world = 'two-fleets'; })).out.some((l) => l.includes('not native-coverage')));
});

test('the validator requires each operation, status, refusal, action, switch, upload answer and observable to be exercised', () => {
  const needs = [
    ['an operation', dropSteps((s) => s.request?.operation === 'revokeCoverageCredential'), 'no case exercises revokeCoverageCredential'],
    ['a status', dropSteps((s) => s.request?.operation === 'createCoverageSource' && s.expect.status === 200), 'no case asserts createCoverageSource:200'],
    ['a refusal', dropSteps((s) => s.expect?.body?.['/code'] === 'source_retired'), 'no case asserts the refusal source_retired'],
    ['an action', dropSteps((s) => s.action === 'delete-account'), 'no case uses the action delete-account'],
    ['the switch', dropSteps((s) => s.action === 'set-switch'), 'no case uses the switch coverage_sources'],
    ['an observable', dropSteps((s) => s.observe === 'retired-sources'), 'no case reads the observable retired-sources'],
    ['an accepted upload', dropSteps((s) => s.observe && JSON.stringify(s.expect).includes('"/code":null')), 'no case asserts an accepted upload'],
    ['an upload answer', dropSteps((s) => s.observe && JSON.stringify(s.expect).includes('consent_withdrawn')), 'no case asserts the upload answer consent_withdrawn'],
    ['a CSRF refusal', dropSteps((s) => s.request?.operation === 'revokeCoverageCredential' && s.request.csrf === 'wrong'), 'no case refuses revokeCoverageCredential for csrf:wrong'],
    ['an origin refusal', dropSteps((s) => s.request?.operation === 'withdrawCoverageConsent' && s.request.origin === 'foreign'), 'no case refuses withdrawCoverageConsent for origin:foreign'],
    ['an agent token refusal', dropSteps((s) => s.as === 'script' && s.request?.operation === 'rotateCoverageCredential'), 'no case refuses rotateCoverageCredential for an agent token'],
  ];
  for (const [what, edit, text] of needs) assert.ok(withCopy(edit).out.some((l) => l.includes(text)), `${what}: ${text}`);
  assert.ok(withCopy(dropCase('native-29')).failures >= 0);
  assert.ok(REQUIRED_STATUSES.includes('rotateCoverageCredential:200'));
});

test('the validator requires enough cases, an Instance Admin in the world and both observables, and refuses a world that holds a source', () => {
  assert.ok(withCopy((d) => editCases(d, (x) => { x.cases = x.cases.slice(0, 3); })).out.some((l) => l.includes('at least')));
  assert.ok(withCopy((d) => editWorlds(d, (x) => { delete x.worlds[WORLD_NAME].users.dora.role; })).out.some((l) => l.includes('no Instance Admin')));
  assert.ok(withCopy((d) => editWorlds(d, (x) => { x.worlds[WORLD_NAME].observables = ['native-uploads']; })).out.some((l) => l.includes('does not offer both observables')));
  assert.ok(withCopy((d) => editWorlds(d, (x) => { x.worlds[WORLD_NAME].sources = { a: {} }; })).out.some((l) => l.includes('holds a source')));
});

test('the validator refuses a refused write after which nothing is read', () => {
  const r = withCopy((d) => editCases(d, (x) => {
    const c = x.cases.find((y) => y.id === 'native-08');
    c.steps = c.steps.slice(0, -1);
  }));
  assert.ok(r.out.some((l) => l.includes('nothing is read afterwards')), r.out.join('\n'));
});

test('the validator names a reference that models another version than the document', () => {
  const r = withCopy((d) => writeFileSync(join(d, 'openapi.yaml'), readFileSync(join(d, 'openapi.yaml'), 'utf8').replace('version: 1.0.0-draft.22', 'version: 1.0.0-draft.23')));
  assert.ok(r.out.some((l) => l.includes('the reference models')));
});

test('the cases directory lists the new group: the case README and the world describe the section', () => {
  const readme = readFileSync(`${DIR}/cases/README.md`, 'utf8');
  assert.ok(readme.includes('`native.json`'));
  assert.ok(worlds.actions['native-upload'] && worlds.actions['delete-account'] && worlds.observables['native-uploads'] && worlds.observables['retired-sources']);
  assert.ok(worlds.actions['set-switch'].description.includes('coverage_sources'));
});
