// Tests of the Reader API device assignment offer checks (draft 16): that the shipped cases pass against the
// reference, that each rule of the section holds when the reference is asked directly (offer-own, offer-authority,
// offer-idempotent, offer-effect, offer-closed, offer-capability), that the published schemas say what the rules need,
// that the extension is compatible (a draft 15 Backend omits it), that the invariants catch what they must, and that
// the validator refuses broken inputs (a case that is not met, a missing refusal, action or switch, an accept that
// never reads the devices, a world offer to nobody). The mutation script (scripts/mutation-reader-offers.mjs) breaks the
// reference, the validator and the published files one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { OffersBackend, CONTRACT_VERSION, OFFER_OPERATIONS, OFFER_WRITE_OPERATIONS, OFFER_STATES, OFFER_REFUSALS, NEUTRAL_OFFERER } from './reader-offers-reference.mjs';
import { validateReaderOffers, MIN_CASES, WORLD as WORLD_NAME } from './validate-reader-offers.mjs';

const DIR = 'reader-api/v1';
const doc = parse(readFileSync(`${DIR}/openapi.yaml`, 'utf8'));
const worlds = JSON.parse(readFileSync(`${DIR}/cases/worlds.json`, 'utf8'));
const WORLD = worlds.worlds[WORLD_NAME];
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'openapi', components: doc.components });
const schemaValidator = (name) => ajv.compile({ $ref: `openapi#/components/schemas/${name}` });
const valid = (name, body) => { const v = schemaValidator(name); return v(body) || v.errors; };
const ONE = 'North companion one (synthetic)';
const TWO = 'North companion two (synthetic)';
const THREE = 'North companion three (synthetic)';
const FOUR = 'North companion four (synthetic)';
const FIVE = 'North companion five (synthetic)';

/** A backend with pia, quinn and olga signed in, and the calls a test needs. */
const world = (opts, w = WORLD) => {
  const b = new OffersBackend(w, opts);
  for (const u of ['pia', 'quinn', 'olga', 'rosa']) b.action('sign-in', { client: u, user: u });
  const call = (operation, rest = {}, client = 'pia') => b.handle(client, { operation, ...rest });
  const offers = (client = 'pia') => call('listAssignmentOffers', {}, client).body.items;
  const idOf = (label, client = 'pia') => offers(client).find((o) => o.device.label === label)?.id;
  const answer = (operation, offer_id, key, client = 'pia', extra = {}) => call(operation, { path: { offer_id }, headers: { 'Idempotency-Key': key }, ...extra }, client);
  const accept = (id, key, client, extra) => answer('acceptAssignmentOffer', id, key, client, extra);
  const decline = (id, key, client, extra) => answer('declineAssignmentOffer', id, key, client, extra);
  const devices = (client = 'pia') => call('listDevices', {}, client).body.items;
  const identities = (client = 'pia') => call('listIdentities', {}, client).body.items;
  return { b, call, offers, idOf, accept, decline, devices, identities };
};
const quiet = (fn) => {
  const e = console.error; const l = console.log; const out = [];
  console.error = (...a) => out.push(a.join(' ')); console.log = () => {};
  try { return { ...fn(), out }; } finally { console.error = e; console.log = l; }
};
/** Runs the validator on a private copy of the Reader API directory, after `edit(dir)` changed it. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'offers-check-'));
  try {
    cpSync(DIR, dir, { recursive: true });
    edit(dir);
    return quiet(() => validateReaderOffers(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const editCases = (dir, fn) => {
  const p = join(dir, 'cases', 'offers.json');
  const data = JSON.parse(readFileSync(p, 'utf8'));
  fn(data);
  writeFileSync(p, JSON.stringify(data));
};
const dropCase = (id) => (dir) => editCases(dir, (d) => { d.cases = d.cases.filter((c) => c.id !== id); });

test('the shipped offer cases pass against the reference and name the document version', () => {
  assert.equal(`mecon-reader-api/${String(doc.info.version).split('.')[0]}`, CONTRACT_VERSION);
  const cases = JSON.parse(readFileSync(`${DIR}/cases/offers.json`, 'utf8'));
  assert.equal(cases.contract, CONTRACT_VERSION);
  assert.equal(cases.group, 'offers');
  assert.ok(cases.cases.length >= MIN_CASES);
  for (const c of cases.cases) assert.equal(c.world, WORLD_NAME);
  const r = quiet(() => validateReaderOffers());
  assert.equal(r.failures, 0, r.out.join('\n'));
});

// ---- offer-own
test('offer-own: an account lists only the open offers made to it, newest first, and the offerer lists none of them', () => {
  const w = world();
  assert.deepEqual(w.offers().map((o) => o.device.label), [TWO, ONE, FOUR]);
  assert.deepEqual(w.offers('quinn').map((o) => o.device.label), [THREE]);
  assert.deepEqual(w.offers('olga'), []);
  for (const o of w.offers()) assert.equal(o.state, 'pending');
});

test("offer-own: another account's offer, and an unknown one, is 404 on an accept and a decline, never 403, and stays open", () => {
  const w = world();
  const q = w.idOf(THREE, 'quinn');
  for (const r of [w.accept(q, 'k1'), w.decline(q, 'k2'), w.accept(q, 'k3', 'olga'), w.accept('aoff_unknown', 'k4'), w.accept('x'.repeat(129), 'k5')]) assert.deepEqual([r.status, r.body.code], [404, 'not_found']);
  assert.deepEqual(w.devices(), []);
  assert.deepEqual(w.devices('olga'), []);
  assert.equal(w.offers('quinn')[0].state, 'pending');
  assert.equal(w.accept(q, 'k6', 'quinn').status, 200);
});

// ---- offer-authority
test("offer-authority: an accept after the offerer lost device.assign is 409 offer_authority_lost and changes nothing; a decline still works", () => {
  const w = world();
  const one = w.idOf(ONE);
  w.b.action('lose-assign-right', { user: 'olga', fleet: 'north' });
  const r = w.accept(one, 'k1');
  assert.deepEqual([r.status, r.body.code, r.body.retryable], [409, 'offer_authority_lost', false]);
  assert.deepEqual(w.devices(), []);
  assert.deepEqual(w.identities(), []);
  assert.equal(w.offers().find((o) => o.id === one).state, 'pending');
  assert.deepEqual(w.b.invariantErrors(), []);
  assert.equal(w.decline(one, 'k2').body.state, 'declined');
});

test("offer-authority: the authority checked is the offerer's, not the caller's, and losing another fleet changes nothing", () => {
  const w = world();
  w.b.action('lose-assign-right', { user: 'olga', fleet: 'south' });
  assert.equal(w.accept(w.idOf(ONE), 'k1').status, 200); // pia owns no fleet; the offerer still owns north
});

// ---- offer-idempotent
test('offer-idempotent: the same key replays the same answer; the key with another request is 409 conflict', () => {
  const w = world();
  const one = w.idOf(ONE);
  const two = w.idOf(TWO);
  const first = w.accept(one, 'k1');
  assert.equal(first.status, 200);
  assert.deepEqual(w.accept(one, 'k1'), first);
  for (const r of [w.decline(one, 'k1'), w.accept(two, 'k1'), w.decline(two, 'k1')]) assert.deepEqual([r.status, r.body.code], [409, 'conflict']);
  assert.equal(w.offers().find((o) => o.id === two).state, 'pending');
  assert.equal(w.devices().length, 1);
  // a replay answers as the first time even after the offer ended otherwise
  w.b.action('expire-offers', {});
  assert.deepEqual(w.accept(one, 'k1'), first);
});

test('offer-idempotent: keys are scoped to the caller, a refusal records nothing (its key included), and a missing key is 422', () => {
  const w = world();
  assert.equal(w.accept(w.idOf(ONE), 'shared').status, 200);
  assert.equal(w.accept(w.idOf(THREE, 'quinn'), 'shared', 'quinn').status, 200);
  const w2 = world();
  const one = w2.idOf(ONE);
  w2.b.action('lose-assign-right', { user: 'olga', fleet: 'north' });
  assert.equal(w2.accept(one, 'k1').status, 409);
  assert.equal(w2.decline(one, 'k1').status, 200);
  const w3 = world();
  for (const headers of [{}, { 'Idempotency-Key': '' }, { 'Idempotency-Key': 'k'.repeat(129) }]) {
    const r = w3.call('acceptAssignmentOffer', { path: { offer_id: w3.idOf(ONE) }, headers });
    assert.deepEqual([r.status, r.body.code], [422, 'invalid']);
  }
  assert.deepEqual(w3.devices(), []);
});

// ---- offer-effect
test('offer-effect: after an accept the device is in GET /devices and its linked identity in GET /identities, by the ids the offer named', () => {
  const w = world();
  assert.deepEqual(w.devices(), []);
  assert.deepEqual(w.identities(), []);
  const o = w.offers().find((x) => x.device.label === ONE);
  const r = w.accept(o.id, 'k1');
  assert.deepEqual([r.status, r.body.state, r.body.device.id], [200, 'accepted', o.device.id]);
  assert.deepEqual(w.devices().map((d) => [d.id, d.label]), [[o.device.id, ONE]]);
  assert.deepEqual(w.identities().map((i) => [i.device_id, i.display_name]), [[o.device.id, 'Pia radio (synthetic)']]);
  assert.ok(valid('DeviceList', w.call('listDevices').body) === true);
  assert.ok(valid('IdentityList', w.call('listIdentities').body) === true);
  // a device with no linked identity: listed, and no identity appears
  const t = w.offers().find((x) => x.device.label === TWO);
  w.accept(t.id, 'k2');
  assert.equal(w.devices().length, 2);
  assert.equal(w.identities().length, 1);
  assert.deepEqual(w.b.invariantErrors(), []);
});

test('a device has at most one pending offer: the validator refuses a world with two, and the invariant catches two', () => {
  const r = withCopy((dir) => {
    const p = join(dir, 'cases', 'worlds.json');
    const d = JSON.parse(readFileSync(p, 'utf8'));
    d.worlds[WORLD_NAME].offers.quinn_offer_one = { device: 'north_companion_1', to: 'quinn', by: 'olga', created_at: '2030-01-01T00:02:00Z', expires_at: '2030-01-08T00:00:00Z' };
    writeFileSync(p, JSON.stringify(d));
  });
  assert.ok(r.out.some((l) => l.includes('worlds.json: a device has two pending offers')), r.out.join('\n'));
  const w = world();
  w.b.offers.set('extra', { name: 'extra', device: 'north_companion_1', to: 'quinn', by: 'olga', created_at: '2030-01-01T00:00:00Z', expires_at: '2030-01-08T00:00:00Z', state: 'pending' });
  w.b.history.set('extra', ['pending']);
  assert.ok(w.b.invariantErrors().some((e) => e.includes('two pending offers')));
});

// ---- offer-held
test('offer-held: an accept of a device another account holds is 409 device_assigned and changes nothing; a decline still works', () => {
  const w = world();
  const held = w.idOf(FOUR);
  const r = w.accept(held, 'k1');
  assert.deepEqual([r.status, r.body.code, r.body.retryable], [409, 'device_assigned', false]);
  assert.deepEqual(w.devices(), []);
  assert.deepEqual(w.devices('quinn').map((d) => d.label), [FOUR]);
  assert.equal(w.offers().find((o) => o.id === held).state, 'pending');
  assert.equal(w.decline(held, 'k1').status, 200); // the refusal recorded no key
  assert.deepEqual(w.devices('quinn').map((d) => d.label), [FOUR]);
  assert.deepEqual(w.b.invariantErrors(), []);
});

// ---- offer-recheck
test('offer-recheck: an accept checks the fleet, the five devices and an open update again, changes nothing when refused, and a decline still works', () => {
  for (const [code, client, label, action, args] of [
    ['user_not_in_fleet', 'pia', ONE, 'leave-fleet', { user: 'pia', fleet: 'north' }],
    ['assignment_limit', 'rosa', FIVE, null, null],
    ['device_busy', 'pia', ONE, 'set-update', { device: 'north_companion_1', state: 'open' }],
  ]) {
    const w = world();
    const id = w.idOf(label, client);
    const before = w.devices(client).length;
    if (action) w.b.action(action, args);
    const r = w.accept(id, 'k1', client);
    assert.deepEqual([r.status, r.body.code, r.body.retryable], [409, code, false]);
    assert.equal(valid('Error', r.body), true);
    assert.equal(w.devices(client).length, before);
    assert.equal(w.offers(client).find((o) => o.id === id).state, 'pending');
    assert.equal(w.decline(id, 'k1', client).body.state, 'declined'); // the refusal recorded no key
    assert.deepEqual(w.b.invariantErrors(), []);
  }
});

test('offer-recheck: it is the device\'s fleet, the caller\'s own count and the offered device that count', () => {
  const w = world();
  w.b.action('leave-fleet', { user: 'pia', fleet: 'south' });
  w.b.action('leave-fleet', { user: 'quinn', fleet: 'north' });
  w.b.action('set-update', { device: 'north_companion_2', state: 'open' });
  assert.equal(w.accept(w.idOf(ONE), 'k1').status, 200);
  assert.equal(w.accept(w.idOf(TWO), 'k2').body.code, 'device_busy');
  w.b.action('set-update', { device: 'north_companion_2', state: 'ended' });
  assert.equal(w.accept(w.idOf(TWO), 'k2').status, 200);
  assert.throws(() => w.b.action('set-update', { device: 'north_companion_2', state: 'over' }));
  // a fifth device is still accepted, and an offer of a device the caller already holds counts nothing twice
  const r = world();
  r.b.assignee.set('rosa_companion_5', null); r.b.initial.set('rosa_companion_5', null);
  assert.equal(r.accept(r.idOf(FIVE, 'rosa'), 'k1', 'rosa').status, 200);
  assert.equal(r.devices('rosa').length, 5);
  const h = world();
  h.b.assignee.set('north_companion_5', 'rosa'); h.b.initial.set('north_companion_5', 'rosa'); h.b.assignee.set('rosa_companion_5', null); h.b.initial.set('rosa_companion_5', null);
  assert.equal(h.accept(h.idOf(FIVE, 'rosa'), 'k1', 'rosa').status, 200);
});

test('offer-recheck: another holder, then the fleet, then the five devices, then the open update', () => {
  const w = world();
  for (const device of ['north_companion_4', 'north_companion_5']) w.b.action('set-update', { device, state: 'open' });
  const six = w.idOf(FIVE, 'rosa');
  assert.equal(w.accept(six, 'k1', 'rosa').body.code, 'assignment_limit');
  w.b.action('leave-fleet', { user: 'rosa', fleet: 'north' });
  assert.equal(w.accept(six, 'k1', 'rosa').body.code, 'user_not_in_fleet');
  w.b.action('leave-fleet', { user: 'pia', fleet: 'north' });
  assert.equal(w.accept(w.idOf(FOUR), 'k1').body.code, 'device_assigned');
});

test('the invariants catch an accept outside the fleet, over the limit and during an update', () => {
  const accepted = { name: 'pia_offer', right: true, holder: null, member: true, updating: false };
  for (const [change, text] of [[{ member: false }, 'outside the fleet'], [{ updating: true }, 'an update was open']]) {
    const w = world();
    w.b.accepted.push({ ...accepted, ...change });
    assert.ok(w.b.invariantErrors().some((e) => e.includes(text)), text);
  }
  const w = world();
  w.b.assignee.set('north_companion_1', 'rosa');
  assert.ok(w.b.invariantErrors().some((e) => e.includes('holds more than 5 devices')));
});

// ---- expiry by the clock
test('expiry by the clock: an offer is open until the second before expires_at and expired at it, with no sweep', () => {
  const w = world();
  const one = w.idOf(ONE);
  const two = w.idOf(TWO);
  w.b.action('advance-clock', { to: '2030-01-07T23:59:59Z' });
  assert.equal(w.offers().length, 3);
  assert.equal(w.accept(one, 'k1').status, 200);
  w.b.action('advance-clock', { to: '2030-01-08T00:00:00Z' });
  assert.deepEqual(w.offers(), []);
  for (const r of [w.accept(two, 'k2'), w.decline(two, 'k3')]) assert.deepEqual([r.status, r.body.code], [409, 'offer_expired']);
  assert.equal(w.devices().length, 1);
  assert.throws(() => w.b.action('advance-clock', { to: '2030-01-01T00:00:00Z' }));
});

// ---- offer-order
test('offer-order: not found before the key, expired before the authority, the authority before device_assigned', () => {
  const w = world();
  const q = w.idOf(THREE, 'quinn');
  const one = w.idOf(ONE);
  const two = w.idOf(TWO);
  const held = w.idOf(FOUR);
  assert.equal(w.accept(one, 'k1').status, 200);
  assert.equal(w.accept(q, 'k1').body.code, 'not_found');
  w.b.action('lose-assign-right', { user: 'olga', fleet: 'north' });
  assert.equal(w.accept(held, 'k2').body.code, 'offer_authority_lost');
  w.b.action('advance-clock', { to: '2030-01-08T00:00:00Z' });
  assert.equal(w.accept(two, 'k3').body.code, 'offer_expired');
  assert.equal(w.accept(one, 'k4').body.code, 'offer_answered');
});

// ---- the offerer's name
test('the offerer is named by the display name of the account, or neutrally, and never by anything of the email address', () => {
  const w2 = structuredClone(WORLD);
  delete w2.users.olga.display_name;
  const w = world({}, w2);
  for (const o of w.offers()) assert.equal(o.offered_by.display_name, NEUTRAL_OFFERER);
  assert.equal(NEUTRAL_OFFERER, 'a fleet owner');
  assert.deepEqual(w.b.invariantErrors(), []);
  const x = world();
  x.b.sent.push(JSON.stringify({ items: [{ offered_by: { display_name: 'Olga' } }] }));
  assert.ok(x.b.invariantErrors().some((e) => e.includes('named by their email address')));
  const y = world();
  y.b.sent.push(JSON.stringify({ offered_by: { display_name: 'someone@mail' } }));
  assert.ok(y.b.invariantErrors().some((e) => e.includes('named by their email address')));
});

// ---- offer-closed
test('offer-closed: expired, withdrawn and answered offers are refused with their own codes and are not listed', () => {
  const w = world();
  const one = w.idOf(ONE);
  const two = w.idOf(TWO);
  assert.equal(w.accept(one, 'k1').status, 200);
  for (const [r, code] of [[w.accept(one, 'k2'), 'offer_answered'], [w.decline(one, 'k3'), 'offer_answered']]) assert.deepEqual([r.status, r.body.code], [409, code]);
  w.b.action('expire-offers', {});
  assert.deepEqual(w.offers(), []);
  for (const r of [w.accept(two, 'k4'), w.decline(two, 'k5')]) assert.deepEqual([r.status, r.body.code], [409, 'offer_expired']);
  // the accepted offer stays accepted and keeps its device when the others expire
  assert.equal(w.b.offers.get('pia_offer').state, 'accepted');
  assert.equal(w.devices().length, 1);
  assert.deepEqual(w.b.invariantErrors(), []);
  const v = world();
  const q = v.idOf(THREE, 'quinn');
  v.b.action('withdraw-offer', { offer: 'quinn_offer' });
  assert.deepEqual(v.offers('quinn'), []);
  for (const r of [v.accept(q, 'k1', 'quinn'), v.decline(q, 'k2', 'quinn')]) assert.deepEqual([r.status, r.body.code], [409, 'offer_withdrawn']);
  // a declined offer is not withdrawn afterwards: a final state stays final
  const d = world();
  assert.equal(d.decline(d.idOf(ONE), 'k1').status, 200);
  d.b.action('withdraw-offer', { offer: 'pia_offer' });
  assert.equal(d.b.offers.get('pia_offer').state, 'declined');
  assert.deepEqual(d.b.invariantErrors(), []);
});

// ---- offer-capability, CSRF and origin
test('offer-capability: with the switch off the session says unavailable and every operation is 404; a draft 15 Backend omits the member', () => {
  const w = world();
  assert.equal(w.call('getSession').body.capabilities.assignment_offers, 'available');
  w.b.action('set-switch', { switch: 'assignment_offers', value: 'off' });
  assert.equal(w.call('getSession').body.capabilities.assignment_offers, 'unavailable');
  for (const r of [w.call('listAssignmentOffers'), w.accept('aoff_1', 'k1'), w.decline('aoff_1', 'k2')]) assert.deepEqual([r.status, r.body.code], [404, 'not_found']);
  const old = world({ offers: false });
  const s = old.call('getSession').body;
  assert.equal('assignment_offers' in s.capabilities, false);
  assert.ok(valid('Session', s) === true);
  assert.equal(old.call('listAssignmentOffers').status, 404);
});

test('an accept and a decline need a session, a valid CSRF token and the Reader origin; the list is a read and takes no token', () => {
  const w = world();
  const one = w.idOf(ONE);
  assert.equal(w.call('listAssignmentOffers', {}, 'nobody').status, 401);
  for (const op of OFFER_WRITE_OPERATIONS) {
    assert.equal(w.call(op, { path: { offer_id: one }, headers: { 'Idempotency-Key': 'k0' } }, 'nobody').status, 401);
    for (const csrf of ['wrong', 'absent']) assert.deepEqual(w.call(op, { path: { offer_id: one }, headers: { 'Idempotency-Key': `k-${csrf}` }, csrf }).body.code, 'csrf_failed');
    assert.deepEqual(w.call(op, { path: { offer_id: one }, headers: { 'Idempotency-Key': 'k-o' }, origin: 'foreign' }).body.code, 'origin_rejected');
  }
  assert.equal(w.call('listAssignmentOffers', { csrf: 'absent', origin: 'foreign' }).status, 200);
  assert.deepEqual(w.devices(), []);
  assert.equal(w.offers().find((o) => o.id === one).state, 'pending');
});

// ---- the published document
test('the offer schema is strict, names the offerer by display name only, and its states are the shared ones', () => {
  const s = doc.components.schemas;
  const o = JSON.parse(readFileSync(`${DIR}/fixtures/assignment-offers.json`, 'utf8')).items[0];
  assert.equal(valid('AssignmentOffer', o), true);
  assert.deepEqual(s.AssignmentOfferState.enum, OFFER_STATES);
  for (const bad of [{ ...o, extra: 1 }, { ...o, offered_by: { display_name: 'Olga', email: 'olga@example.test' } }, { ...o, offered_by: { id: 'usr_1', display_name: 'Olga' } },
    { ...o, state: 'unknown' }, (({ expires_at, ...r }) => r)(o), (({ offered_by, ...r }) => r)(o), { ...o, device: { ...o.device, fleet: 'north' } }, { ...o, offered_by: { display_name: '' } }]) {
    assert.notEqual(valid('AssignmentOffer', bad), true, JSON.stringify(bad));
  }
  for (const st of OFFER_STATES) assert.equal(valid('AssignmentOffer', { ...o, state: st }), true);
  // every answer the reference gives is an offer of the schema
  const w = world();
  for (const x of w.offers()) assert.equal(valid('AssignmentOffer', x), true);
  assert.equal(valid('AssignmentOffer', w.accept(w.idOf(ONE), 'k1').body), true);
});

test('the operations: the writes take the CSRF token and a required key, and each declares the refusals it answers; the capability is optional', () => {
  const ops = {};
  for (const [path, item] of Object.entries(doc.paths)) for (const [method, op] of Object.entries(item)) ops[op.operationId] = { path, method, op };
  assert.deepEqual(OFFER_OPERATIONS.map((o) => [ops[o].method, ops[o].path]), [['get', '/assignment-offers'], ['post', '/assignment-offers/{offer_id}/accept'], ['post', '/assignment-offers/{offer_id}/decline']]);
  const names = (op) => (op.parameters ?? []).map((p) => p.$ref?.split('/').pop() ?? p.name);
  assert.deepEqual(names(ops.listAssignmentOffers.op), ['RequestId']); // draft 29: every operation takes X-Request-Id
  for (const o of OFFER_WRITE_OPERATIONS) {
    assert.ok(names(ops[o].op).includes('Csrf'), `${o} takes the CSRF token`);
    assert.equal(ops[o].op.parameters.find((p) => p.name === 'Idempotency-Key')?.required, true, `${o} needs a key`);
    assert.deepEqual(Object.keys(ops[o].op.responses).sort(), ['200', '401', '403', '404', '409', '422', '429', '503']); // 429: an agent token over its rate (draft 20)
  }
  assert.deepEqual(Object.keys(ops.listAssignmentOffers.op.responses).sort(), ['200', '401', '404', '429', '503']);
  const caps = doc.components.schemas.Session.properties.capabilities;
  assert.ok(caps.properties.assignment_offers);
  assert.ok(!caps.required.includes('assignment_offers'));
  const examples = doc.components.schemas.Error.properties.code.examples;
  for (const code of Object.keys(OFFER_REFUSALS)) assert.ok(examples.includes(code), code);
  assert.deepEqual(Object.keys(OFFER_REFUSALS).sort(), ['assignment_limit', 'device_assigned', 'device_busy', 'offer_answered', 'offer_authority_lost', 'offer_expired', 'offer_withdrawn', 'user_not_in_fleet']);
});

// ---- the invariants
test('the invariants catch an assignment without an accepted offer, an accept without authority or of a held device, a final state left and an email in an answer', () => {
  const a = world();
  a.b.assignee.set('north_companion_1', 'pia');
  assert.ok(a.b.invariantErrors().some((e) => e.includes('without an accepted offer')));
  const b = world();
  b.b.accepted.push({ name: 'pia_offer', right: false });
  b.b.offers.get('pia_offer').state = 'accepted';
  b.b.assignee.set('north_companion_1', 'pia');
  assert.ok(b.b.invariantErrors().some((e) => e.includes('after its offerer lost device.assign')));
  const h = world();
  h.b.accepted.push({ name: 'pia_offer_held', right: true, holder: 'quinn' });
  h.b.offers.get('pia_offer_held').state = 'accepted';
  h.b.assignee.set('north_companion_4', 'pia');
  assert.ok(h.b.invariantErrors().some((e) => e.includes('took a device another account held')));
  const c = world();
  c.b.record(c.b.offers.get('pia_offer'), 'accepted');
  c.b.record(c.b.offers.get('pia_offer'), 'declined');
  assert.ok(c.b.invariantErrors().some((e) => e.includes('left its final state')));
  const d = world();
  d.b.sent.push(JSON.stringify({ offered_by: { display_name: 'Olga', email: 'olga@example.test' } }));
  assert.ok(d.b.invariantErrors().some((e) => e.includes('email')));
  assert.deepEqual(world().b.invariantErrors(), []);
});

// ---- the validator refuses broken inputs
test('the validator fails a case the reference does not meet, and a case file of another version', () => {
  const r = withCopy((dir) => editCases(dir, (d) => { d.cases.find((c) => c.id === 'offers-08').steps.find((s) => s.expect?.body?.['/code'] === 'offer_expired').expect.body['/code'] = 'offer_answered'; }));
  assert.ok(r.failures > 0);
  assert.ok(r.out.some((l) => l.includes('offers-08')), r.out.join('\n'));
  const v = withCopy((dir) => editCases(dir, (d) => { d.contract = 'mecon-reader-api/2'; }));
  assert.ok(v.out.some((l) => l.includes('offers.json names mecon-reader-api/2')), v.out.join('\n'));
});

test('the validator requires each refusal, the write refusals, each action and the switch to be exercised', () => {
  const w = withCopy(dropCase('offers-10'));
  assert.ok(w.out.some((l) => l.includes('no case asserts the refusal offer_withdrawn')), w.out.join('\n'));
  assert.ok(w.out.some((l) => l.includes('no case uses the action withdraw-offer')), w.out.join('\n'));
  const c = withCopy(dropCase('offers-12'));
  assert.ok(c.out.some((l) => l.includes('no case refuses acceptAssignmentOffer for csrf:wrong')), c.out.join('\n'));
  assert.ok(c.out.some((l) => l.includes('no case refuses declineAssignmentOffer for origin:foreign')), c.out.join('\n'));
  const s = withCopy(dropCase('offers-11'));
  assert.ok(s.out.some((l) => l.includes('no case uses the switch assignment_offers')), s.out.join('\n'));
  const k = withCopy((dir) => editCases(dir, (d) => { d.cases = d.cases.filter((c) => !['offers-13', 'offers-15'].includes(c.id)); }));
  assert.ok(k.out.some((l) => l.includes('no case uses the action advance-clock')), k.out.join('\n'));
  const h = withCopy((dir) => editCases(dir, (d) => { d.cases = d.cases.filter((c) => !['offers-14', 'offers-19'].includes(c.id)); }));
  assert.ok(h.out.some((l) => l.includes('no case asserts the refusal device_assigned')), h.out.join('\n'));
  const q = withCopy((dir) => editCases(dir, (d) => { d.cases = d.cases.filter((c) => !['offers-16', 'offers-17', 'offers-18', 'offers-19'].includes(c.id)); }));
  for (const text of ['refusal user_not_in_fleet', 'refusal assignment_limit', 'refusal device_busy', 'action leave-fleet', 'action set-update']) assert.ok(q.out.some((l) => l.startsWith('FAIL no case') && l.endsWith(text)), text);
});

test('the validator refuses an accept that never reads the devices afterwards, and a world offer to an account it does not have', () => {
  const lastDevices = (id) => (dir) => editCases(dir, (d) => {
    const c = d.cases.find((x) => x.id === id);
    c.steps = c.steps.filter((s, i) => !(s.request?.operation === 'listDevices' && i > c.steps.findIndex((t) => t.request?.operation === 'acceptAssignmentOffer')));
  });
  const a = withCopy(lastDevices('offers-03'));
  assert.ok(a.out.some((l) => l.includes('offers-03: accepts an offer and never reads GET /devices afterwards')), a.out.join('\n'));
  const r = withCopy(lastDevices('offers-08'));
  assert.ok(r.out.some((l) => l.includes('offers-08: refuses an accept and never reads GET /devices afterwards')), r.out.join('\n'));
  const n = withCopy((dir) => {
    const p = join(dir, 'cases', 'worlds.json');
    const d = JSON.parse(readFileSync(p, 'utf8'));
    d.worlds[WORLD_NAME].offers.quinn_offer.to = 'nobody';
    writeFileSync(p, JSON.stringify(d));
  });
  assert.ok(n.out.some((l) => l.includes('the offer quinn_offer names an account or device the world does not have')), n.out.join('\n'));
});
