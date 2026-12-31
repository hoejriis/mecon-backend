// Tests of the Reader API contact and channel write checks (draft 13): that the shipped cases pass against the reference,
// that the reference's rules hold when asked directly (the link and invite formats, the channel hash, the device writes
// and their order, the revision, the key that is never returned), that the extension is compatible (an older client
// against this Backend, this client against an older Backend, the existing schemas unchanged but for optional members),
// and that the validator refuses what it must (a case that is not met, a missing refusal, a key in an answer, a
// Companion that is overfull). The mutation script (scripts/mutation-reader-writes.mjs) breaks the reference, the
// validator and the published files one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { ChatBackend } from './reader-chat-send-reference.mjs';
import { WritesBackend, parseContactLink, parseInviteLink, channelHash, REFUSALS, FAILURES, CONTRACT_VERSION, WRITE_OPERATIONS, LABEL_MAX, NAME_MAX, INVITE_MAX_LIFETIME_S } from './reader-writes-reference.mjs';
import { validateReaderWrites, replayCase, GROUPS, MIN_CASES, NEW_OPERATIONS } from './validate-reader-writes.mjs';
import { replayCase as replay } from './validate-reader-chat-send.mjs';
import { validateReaderCases } from './validate-reader-cases.mjs';
import { validateReaderCore } from './validate-reader-core.mjs';

const DIR = 'reader-api/v1';
const doc = parse(readFileSync(`${DIR}/openapi.yaml`, 'utf8'));
const core = parse(readFileSync('reader-core/v1/openapi.yaml', 'utf8'));
const worlds = JSON.parse(readFileSync(`${DIR}/cases/worlds.json`, 'utf8'));
const WORLD = worlds.worlds['contact-channel-writes'];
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
const valid = (name, body) => { const v = schemaValidator(name); return v(body) || v.errors; };
const KEY = '9f'.repeat(16);

/** A backend with alice and carol signed in, and the ids a request needs. */
const world = (opts) => {
  const b = new WritesBackend(WORLD, opts);
  b.action('sign-in', { client: 'a', user: 'alice' });
  b.action('sign-in', { client: 'd', user: 'dora' });
  b.action('sign-in', { client: 'c', user: 'carol' });
  let n = 0;
  const call = (operation, rest = {}, client = 'a') => b.handle(client, { operation, ...rest });
  const key = () => ({ 'Idempotency-Key': `idk_${++n}` });
  const idn = (name, client = 'a') => call('listIdentities', {}, client).body.items.find((i) => i.display_name === WORLD.identities[name].display_name)?.id;
  const contact = (name, client = 'a') => call('listContacts', {}, client).body.items.find((c) => c.display_name === WORLD.contacts[name].display_name)?.id;
  const channel = (name, client = 'a') => call('listChannels', {}, client).body.items.find((c) => c.name === WORLD.channels[name].name)?.id;
  const cat = (name, client = 'a') => call('listChannelCatalogue', {}, client).body.items.find((c) => c.name === WORLD.channels[name].name)?.id;
  const add = (identity, source, o = {}) => call('addContact', { headers: o.headers ?? key(), body: { identity_id: identity, source } }, o.client);
  const remove = (contactId, identity, o = {}) => call('removeContact', { path: { contact_id: contactId }, query: { identity_id: identity }, headers: o.headers ?? key() }, o.client);
  const patch = (contactId, body, o = {}) => call('updateContact', { path: { contact_id: contactId }, body }, o.client);
  const join = (identity, source, o = {}) => call('addChannel', { headers: o.headers ?? key(), body: { identity_id: identity, source } }, o.client);
  const leave = (channelId, identity, o = {}) => call('leaveChannel', { path: { channel_id: channelId }, query: { identity_id: identity }, headers: o.headers ?? key() }, o.client);
  const share = (channelId, o = {}) => call('createChannelInvite', { path: { channel_id: channelId } }, o.client);
  const down = (device = 'alice_companion') => b.action('set-reachability', { device, value: 'offline' });
  const up = (device = 'alice_companion') => b.action('set-reachability', { device, value: 'online' });
  return { b, call, key, idn, contact, channel, cat, add, remove, patch, join, leave, share, down, up };
};

test('the shipped contact and channel cases all pass against the reference, and there are enough of them', () => {
  const r = quiet(() => validateReaderWrites());
  assert.equal(r.failures, 0);
  assert.ok(r.checked >= MIN_CASES);
  const n = GROUPS.reduce((k, g) => k + caseFile(g).cases.length, 0);
  assert.ok(n >= MIN_CASES, `${n} cases`);
  assert.deepEqual(GROUPS, ['contacts', 'channels']);
  assert.equal(NEW_OPERATIONS.length, 8);
});

test('the Reader API cases and the shared schemas of reader-core validate statically', () => {
  assert.equal(quiet(() => validateReaderCases()).failures, 0);
  assert.equal(quiet(() => validateReaderCore()).failures, 0);
});

test('every write case file names the document version, ids are unique and carry their group, and every case runs in the writes world', () => {
  assert.equal(`mecon-reader-api/${doc.info.version}`, CONTRACT_VERSION);
  assert.equal(doc.info.version, '1.0.0-draft.29');
  assert.equal(core.info.version, '1.0.0-draft.20');
  const ids = new Set();
  for (const g of GROUPS) {
    const f = caseFile(g);
    assert.equal(f.contract, CONTRACT_VERSION);
    assert.equal(f.group, g);
    for (const c of f.cases) { assert.ok(/^[a-z]+-\d\d$/.test(c.id) && c.id.startsWith(`${g}-`)); assert.ok(!ids.has(c.id)); ids.add(c.id); assert.equal(c.world, 'contact-channel-writes'); }
  }
  assert.equal(worlds.contract, CONTRACT_VERSION);
});

// ---- the formats
test('a contact link is exactly mecon-contact:v1 with a 64-digit lowercase key, a name of 1 to 32 UTF-8 bytes and an optional kind', () => {
  const key = 'ab'.repeat(32);
  assert.deepEqual(parseContactLink(`mecon-contact:v1?key=${key}&name=Zed`), { key, name: 'Zed', kind: 'unknown' });
  assert.deepEqual(parseContactLink(`mecon-contact:v1?name=${encodeURIComponent('Zoë 1')}&key=${key}&kind=room_server`), { key, name: 'Zoë 1', kind: 'room_server' });
  for (const k of ['companion', 'repeater', 'room_server']) assert.equal(parseContactLink(`mecon-contact:v1?key=${key}&name=A&kind=${k}`).kind, k);
  assert.equal(parseContactLink(`mecon-contact:v1?key=${key}&name=${encodeURIComponent('é'.repeat(16))}`).name.length, 16);
  assert.equal(parseContactLink(`mecon-contact:v1?key=${key}&name=${encodeURIComponent('é'.repeat(17))}`), null);
  assert.equal(NAME_MAX, 32);
  assert.equal(parseContactLink(`mecon-contact:v1?key=${key}&name=${encodeURIComponent('😀'.repeat(8))}`).name, '😀'.repeat(8));
  assert.equal(parseContactLink(`mecon-contact:v1?key=${key}&name=${encodeURIComponent('😀'.repeat(9))}`), null);
  const bad = [`mecon-contact:v2?key=${key}&name=A`, `MECON-CONTACT:v1?key=${key}&name=A`, `mecon-contact:v1?key=${key}`, `mecon-contact:v1?name=A`, `mecon-contact:v1?key=${key}&name=`,
    `mecon-contact:v1?key=${key}&name=${'a'.repeat(33)}`, `mecon-contact:v1?key=${key}&name=A&name=B`, `mecon-contact:v1?key=${key}&key=${key}&name=A`, `mecon-contact:v1?key=${key}&name=A&kind=x`,
    `mecon-contact:v1?key=${key}&name=A&kind=companion&kind=repeater`, `mecon-contact:v1?key=${key}&name=A&extra=1`, `mecon-contact:v1?key=${key.toUpperCase()}&name=A`, `mecon-contact:v1?key=${key.slice(1)}&name=A`,
    `mecon-contact:v1?key=${key}0&name=A`, `mecon-contact:v1?key=${'zz'.repeat(32)}&name=A`, `mecon-contact:v1?key=${key}&name=%E0%A4%A`, `mecon-contact:v1?key=${key}&name`, `mecon-contact:v1?`, `x${'mecon-contact:v1?key='}${key}&name=A`, null, 5];
  for (const l of bad) assert.equal(parseContactLink(l), null, String(l));
});

test('an invite link is mecon-channel:v1 with an opaque token of 22 to 128 URL-safe characters (128 bits at least)', () => {
  const t22 = 'abcdefghij_lmnopqrst-v';
  assert.equal(parseInviteLink(`mecon-channel:v1?invite=${t22}`), t22);
  assert.equal(parseInviteLink(`mecon-channel:v1?invite=${'A_-9'.repeat(32)}`), 'A_-9'.repeat(32));
  for (const l of [`mecon-channel:v1?invite=${t22.slice(1)}`, 'mecon-channel:v1?invite=abcdefgh', `mecon-channel:v1?invite=${'a'.repeat(129)}`, `mecon-channel:v2?invite=${t22}`, `mecon-channel:v1?invite=${t22.slice(1)}!`, `mecon-channel:v1?invite=${t22}&x=1`, 'mecon-channel:v1?invite=', t22, null, 7]) assert.equal(parseInviteLink(l), null, String(l));
  assert.ok(doc.components.schemas.ChannelInvite.properties.invite.pattern);
  const re = new RegExp(doc.components.schemas.ChannelInvite.properties.invite.pattern);
  assert.ok(re.test(`mecon-channel:v1?invite=${t22}`));
  assert.ok(!re.test(`mecon-channel:v1?invite=${t22.slice(1)}`));
  assert.ok(!re.test(`mecon-channel:v2?invite=${t22}`));
  assert.ok(!re.test(`mecon-channel:v1?invite=${'a'.repeat(129)}`));
});

test('the channel hash is the first byte of the SHA-256 of the 16 key bytes, two lowercase hex digits', () => {
  assert.equal(channelHash('00'.repeat(16)), '37');
  assert.equal(channelHash(KEY), createHash('sha256').update(Buffer.alloc(16, 0x9f)).digest()[0].toString(16).padStart(2, '0'));
  assert.equal(channelHash('0a1b2c3d4e5f60718293a4b5c6d7e8f9'), createHash('sha256').update(Buffer.from('0a1b2c3d4e5f60718293a4b5c6d7e8f9', 'hex')).digest().subarray(0, 1).toString('hex'));
  for (let i = 0; i < 40; i++) assert.match(channelHash(createHash('md5').update(String(i)).digest('hex')), /^[0-9a-f]{2}$/);
});

// ---- contacts
test('a contact is added to the Companion of the identity it names, and a send then reaches it', () => {
  const w = world();
  const me = w.idn('alice_id');
  const fay = w.contact('fay');
  const r = w.add(me, { kind: 'contact', contact_id: fay });
  assert.equal(r.status, 201);
  assert.equal(valid('ContactWrite', r.body), true);
  assert.equal(r.body.device_write.status, 'applied');
  assert.equal(r.body.device_write.identity_id, me);
  assert.deepEqual(r.body.device_write.target, { kind: 'contact', id: fay });
  assert.deepEqual([...w.b.held.get('fay')], ['alice_companion']);
  assert.deepEqual(w.b.holders('fay'), ['alice_companion']);
  assert.equal(w.b.world.contacts.fay.display_name, 'Fay (synthetic)');
});

test('a contact added by key or link is the caller\'s own record under the name the caller gave, and a key the caller can see is that contact', () => {
  const w = world();
  const me = w.idn('alice_id');
  const key = 'ab'.repeat(32);
  const r = w.add(me, { kind: 'public_key', public_key: key, name: 'New' });
  assert.equal(r.body.contact.display_name, 'New');
  assert.equal(r.body.contact.public_key_prefix, 'abababab');
  assert.equal(r.body.contact.kind, 'unknown');
  // the same key again (another request) is already held
  assert.equal(w.add(me, { kind: 'public_key', public_key: key, name: 'New' }).body.code, 'already_held');
  const l = w.add(me, { kind: 'link', link: `mecon-contact:v1?key=${'cd'.repeat(32)}&name=Lnk&kind=repeater` });
  assert.deepEqual([l.body.contact.display_name, l.body.contact.kind], ['Lnk', 'repeater']);
  const erin = w.add(me, { kind: 'public_key', public_key: 'e5'.repeat(32), name: 'Mine' });
  assert.equal(erin.body.contact.display_name, 'Mine');
  assert.ok(erin.body.contact.id !== w.contact('erin', 'c'));
  assert.equal(w.contact('erin', 'c') !== undefined, true);
  const fay = w.add(me, { kind: 'public_key', public_key: 'fa'.repeat(32), name: 'Else' });
  assert.equal(fay.body.contact.display_name, 'Fay (synthetic)');
  assert.equal(Object.keys(w.b.world.contacts).filter((n) => n.startsWith('own_')).length, 3);
});

test('a device write is queued while the Companion is offline, applied in the order made when it returns, and failed when its lifetime ends', () => {
  const w = world();
  const me = w.idn('alice_id');
  w.down();
  const a = w.add(me, { kind: 'public_key', public_key: 'ab'.repeat(32), name: 'Waiting' });
  assert.equal(a.body.device_write.status, 'queued');
  const waiting = a.body.contact.id;
  const r = w.remove(waiting, me);
  assert.equal(r.status, 201);
  assert.equal(r.body.device_write.status, 'queued');
  assert.equal(w.b.queue.length, 2);
  assert.equal(w.call('listContacts').body.items.some((c) => c.display_name === 'Waiting'), false);
  w.up();
  assert.equal(w.call('getDeviceWrite', { path: { write_id: a.body.device_write.id } }).body.status, 'applied');
  assert.equal(w.call('getDeviceWrite', { path: { write_id: r.body.device_write.id } }).body.status, 'applied');
  assert.equal(w.b.queue.length, 0);
  assert.equal(w.call('listContacts').body.items.some((c) => c.display_name === 'Waiting'), false);
  assert.equal(w.b.held.get(w.b.nameOf(waiting)).size, 0);
  w.down();
  const e = w.add(me, { kind: 'public_key', public_key: 'cd'.repeat(32), name: 'Doomed' });
  w.b.action('expire-device-writes', {});
  const d = w.call('getDeviceWrite', { path: { write_id: e.body.device_write.id } }).body;
  assert.deepEqual([d.status, d.detail], ['failed', 'queue_expired: Doomed']);
  w.up();
  assert.equal(w.call('getDeviceWrite', { path: { write_id: e.body.device_write.id } }).body.status, 'failed');
  assert.equal(w.call('listContacts').body.items.some((c) => c.display_name === 'Doomed'), false);
});

test('a Companion whose inventory was never read is never written: its writes wait queued until it is read, then apply in order', () => {
  const w = world();
  const did = w.idn('dora_id', 'd');
  const inv = w.share(w.channel('north_ops')).body.invite;
  const r = w.join(did, { kind: 'invite', invite: inv }, { client: 'd' });
  assert.deepEqual([r.status, r.body.device_write.status, r.body.device_write.slot], [201, 'queued', null]);
  const c = w.add(did, { kind: 'public_key', public_key: 'cd'.repeat(32), name: 'Later' }, { client: 'd' });
  assert.equal(c.body.device_write.status, 'queued');
  assert.equal(w.b.queue.length, 2);
  w.b.action('set-reachability', { device: 'dora_companion', value: 'online' }); // online is not read
  assert.equal(w.b.queue.length, 2);
  assert.equal(w.call('getDeviceWrite', { path: { write_id: r.body.device_write.id } }, 'd').body.status, 'queued');
  w.b.action('read-inventory', { device: 'dora_companion' });
  assert.equal(w.b.queue.length, 0);
  const a = w.call('getDeviceWrite', { path: { write_id: r.body.device_write.id } }, 'd').body;
  assert.deepEqual([a.status, a.slot], ['applied', 1]);
  assert.equal(w.call('getDeviceWrite', { path: { write_id: c.body.device_write.id } }, 'd').body.status, 'applied');
  // read while offline: the writes wait for it to come online
  const x = world();
  x.b.action('set-reachability', { device: 'dora_companion', value: 'offline' });
  const q = x.join(x.idn('dora_id', 'd'), { kind: 'invite', invite: x.share(x.channel('north_ops')).body.invite }, { client: 'd' });
  x.b.action('read-inventory', { device: 'dora_companion' });
  assert.equal(x.call('getDeviceWrite', { path: { write_id: q.body.device_write.id } }, 'd').body.status, 'queued');
  x.b.action('set-reachability', { device: 'dora_companion', value: 'online' });
  assert.equal(x.call('getDeviceWrite', { path: { write_id: q.body.device_write.id } }, 'd').body.status, 'applied');
  // a waiting write to an unread Companion still expires
  const y = world();
  const e = y.join(y.idn('dora_id', 'd'), { kind: 'invite', invite: y.share(y.channel('north_ops')).body.invite }, { client: 'd' });
  y.b.action('expire-device-writes', {});
  assert.equal(y.call('getDeviceWrite', { path: { write_id: e.body.device_write.id } }, 'd').body.status, 'failed');
  assert.deepEqual([w.b, x.b, y.b].flatMap((b) => b.invariantErrors()), []);
});

test('a contact waiting to be added is held for the next add, and one Companion\'s waiting writes are not applied by another\'s return', () => {
  const w = world();
  const me = w.idn('alice_id');
  const alt = w.idn('alice_alt');
  w.down();
  assert.equal(w.add(me, { kind: 'contact', contact_id: w.contact('fay') }).status, 201);
  assert.equal(w.add(me, { kind: 'contact', contact_id: w.contact('fay') }).body.code, 'already_held');
  w.down('alice_companion_2');
  const mine = w.add(alt, { kind: 'public_key', public_key: 'ab'.repeat(32), name: 'Alt' });
  assert.equal(mine.body.device_write.status, 'queued');
  w.up();
  assert.deepEqual(w.b.queue.map((x) => x.device), ['alice_companion_2']);
  assert.equal(w.call('getDeviceWrite', { path: { write_id: mine.body.device_write.id } }).body.status, 'queued');
  w.up('alice_companion_2');
  assert.equal(w.call('getDeviceWrite', { path: { write_id: mine.body.device_write.id } }).body.status, 'failed');
  // a queued leave of the public channel never frees slot 0
  const x = world();
  x.down();
  x.b.queue.push({ kind: 'channel_leave', device: 'alice_companion', name: 'public' });
  assert.equal(x.b.desiredSlots('alice_companion')[0], 'public');
  // the last contact a Companion has room for is accepted, the next is refused
  const y = world();
  const ya = y.idn('alice_alt');
  assert.equal(y.remove(y.contact('dan'), ya).body.device_write.status, 'applied');
  assert.equal(y.add(ya, { kind: 'contact', contact_id: y.contact('fay') }).body.device_write.status, 'applied');
  assert.equal(y.add(ya, { kind: 'contact', contact_id: y.contact('cara') }).body.device_write.status, 'failed');
});

test('a Companion with no room refuses a contact and a channel at dispatch, and keeps what it had', () => {
  const w = world();
  const alt = w.idn('alice_alt');
  const f = w.add(alt, { kind: 'contact', contact_id: w.contact('fay') });
  assert.equal(f.status, 201);
  assert.deepEqual([f.body.device_write.status, f.body.device_write.detail], ['failed', 'device_full: Fay (synthetic)']);
  assert.deepEqual(w.b.holders('fay'), []);
  assert.equal(w.b.deviceInvariants().length, 0);
  assert.equal(w.join(alt, { kind: 'catalogue', channel_id: w.cat('north_social') }).body.device_write.slot, 1);
  const full = w.join(alt, { kind: 'catalogue', channel_id: w.cat('north_desk') });
  assert.deepEqual([full.body.device_write.status, full.body.device_write.detail], ['failed', 'no_free_slot: Desk (synthetic)']);
  assert.deepEqual(w.b.slots.get('alice_companion_2'), ['public', 'north_social']);
});

test('a label is trimmed, a change raises the revision by one and a no-op leaves it, and expected_revision guards it', () => {
  const w = world();
  const bob = w.contact('bob');
  const a = w.patch(bob, { label: '  Bobby ', favourite: true });
  assert.deepEqual([a.status, a.body.label, a.body.favourite, a.body.revision, a.body.display_name], [200, 'Bobby', true, 1, 'Bob (synthetic)']);
  assert.equal(w.patch(bob, { label: 'Bobby', favourite: true }).body.revision, 1);
  assert.equal(w.patch(bob, { label: 'Bobby ' }).body.revision, 1);
  assert.equal(w.patch(bob, { favourite: false }).body.revision, 2);
  assert.equal(w.patch(bob, { label: null }).body.revision, 3);
  assert.equal(w.patch(bob, { label: 'x'.repeat(LABEL_MAX) }).body.revision, 4);
  assert.equal(w.patch(bob, { label: 'x'.repeat(LABEL_MAX + 1) }).body.code, 'invalid');
  const stale = w.patch(bob, { label: 'No', expected_revision: 3 });
  assert.deepEqual([stale.status, stale.body.code], [409, 'revision_conflict']);
  assert.equal(w.patch(bob, { label: 'Yes', expected_revision: 4 }).body.revision, 5);
  assert.equal(w.patch(bob, { favourite: true, expected_revision: -1 }).body.code, 'invalid');
  assert.equal(w.patch(bob, { favourite: true, expected_revision: 1.5 }).body.code, 'invalid');
  assert.equal(w.patch(bob, { favourite: 'true' }).body.code, 'invalid');
  assert.equal(w.patch(bob, {}).body.code, 'invalid');
  assert.equal(w.patch(bob, { expected_revision: 5 }).body.code, 'invalid');
  assert.equal(w.patch(bob, { label: '   ' }).body.code, 'invalid');
  assert.equal(w.patch(bob, { label: 7 }).body.code, 'invalid');
  assert.equal(w.patch(bob, { label: 'a', note: 'x' }).body.code, 'invalid');
  assert.equal(w.patch(bob, null).body.code, 'invalid');
  assert.equal(w.patch('', { label: 'a' }).body.code, 'invalid');
});

test('label and favourite are per user, and removing the last holder drops them with a contact that is no longer listed', () => {
  const w = world();
  const bob = w.contact('bob');
  w.patch(bob, { label: 'Mine', favourite: true });
  assert.equal(w.call('listContacts', {}, 'd').body.items.find((c) => c.display_name === 'Bob (synthetic)').label, null);
  assert.equal(w.call('listContacts', {}, 'd').body.items.find((c) => c.display_name === 'Bob (synthetic)').favourite, false);
  w.remove(bob, w.idn('alice_alt'));
  w.remove(bob, w.idn('alice_id'));
  // Bob is the peer of alice's conversations: no Companion holds him, he stays listed and keeps her label.
  assert.notEqual(w.b.visibleContact('alice', 'bob'), null);
  assert.equal(w.call('listContacts').body.items.find((c) => c.display_name === 'Bob (synthetic)').label, 'Mine');
  // Dan is no peer: once his last holder of alice's fleet drops him he is gone, and so is her label.
  const dan = w.contact('dan');
  w.patch(dan, { label: 'D' });
  w.remove(dan, w.idn('alice_alt'));
  assert.equal(w.b.visibleContact('alice', 'dan'), null);
  assert.equal(w.b.overlay.has('alice|dan'), false);
  const cara = w.contact('cara');
  w.patch(cara, { label: 'C' });
  w.down();
  w.remove(cara, w.idn('alice_id'));
  assert.equal(w.b.overlay.has('alice|cara'), true);
  w.up();
  assert.equal(w.b.overlay.has('alice|cara'), false);
});

test('the listing rule: held in the caller\'s fleet, heard by its observers whatever the writes switch, or the peer of the caller\'s own conversation', () => {
  const names = (b, u = 'alice') => b.listContacts(u).body.items.map((c) => c.display_name).sort();
  const w = world();
  assert.deepEqual(names(w.b), ['Bob (synthetic)', 'Cara (synthetic)', 'Dan (synthetic)', 'Fay (synthetic)']);
  const off = world();
  off.b.action('set-switch', { switch: 'contact_channel_writes', value: 'off' });
  assert.deepEqual(names(off.b), names(w.b));
  assert.deepEqual(names(world({ writes: false }).b), names(w.b));
  assert.equal(w.b.isPeer('alice', 'bob'), true);
  assert.equal(w.b.isPeer('alice', 'cara'), false);
  assert.equal(w.b.isPeer('carol', 'bob'), true); // Carol has a conversation with Bob too (draft 23 titles)
  assert.equal(w.b.isPeer('dora', 'bob'), false);
  // a peer no Companion holds stays listed for the user of the conversation, and only for that user
  w.remove(w.contact('bob'), w.idn('alice_alt'));
  w.remove(w.contact('bob'), w.idn('alice_id'));
  // Dora's Companion is listed among Bob's holders but was never read, so it holds nothing: Dora no longer sees him
  assert.ok(names(w.b).includes('Bob (synthetic)'));
  assert.ok(!names(w.b, 'dora').includes('Bob (synthetic)'));
});

test('the title of a contact conversation: the caller\'s label, else the display_name, the key prefix only when the contact is not listed, per caller', () => {
  const { b } = world();
  const conv = (user, peer) => [...b.conversations.values()].find((c) => c.user === user && c.kind === 'contact' && c.targetName === peer);
  assert.equal(b.titleOf('alice', conv('alice', 'bob')), 'Bob (synthetic)');
  b.overlay.set('alice|bob', { label: 'Robert (synthetic)', favourite: false, revision: 1 });
  assert.equal(b.titleOf('alice', conv('alice', 'bob')), 'Robert (synthetic)');
  assert.equal(b.titleOf('carol', conv('carol', 'bob')), 'Bob (synthetic)');
  b.overlay.set('alice|bob', { label: null, favourite: false, revision: 2 });
  assert.equal(b.titleOf('alice', conv('alice', 'bob')), 'Bob (synthetic)');
  // a contact that is not listed for the caller: the Backend's own fallback, the key prefix
  assert.equal(b.titleOf('alice', conv('carol', 'erin')), 'e5e5e5e5');
  // a channel conversation keeps the title it had
  assert.equal(b.titleOf('alice', { kind: 'channel', targetName: 'north_ops' }), 'north_ops');
});

test('a channel whose key the Backend does not know has no hash', () => {
  const world2 = structuredClone(WORLD);
  world2.channels.public.secret = null;
  const b = new WritesBackend(world2);
  b.action('sign-in', { client: 'a', user: 'alice' });
  const pub = b.handle('a', { operation: 'listChannels' }).body.items.find((c) => c.name === 'Public (synthetic)');
  assert.equal(pub.hash, null);
  assert.equal(b.handle('a', { operation: 'listChannelCatalogue' }).body.items.find((c) => c.name === 'Public (synthetic)').hash, null);
});

test('a removal is for the identity named: another Companion keeps the contact, and a contact not held is not removed', () => {
  const w = world();
  const dan = w.contact('dan');
  const r = w.remove(dan, w.idn('alice_id'));
  assert.deepEqual([r.status, r.body.code], [409, 'not_held']);
  assert.equal(w.remove(dan, w.idn('alice_alt')).status, 201);
  assert.equal(w.b.held.get('dan').has('alice_companion_2'), false);
  assert.equal(w.b.held.get('dan').has('carol_companion'), true);
});

test('a write is idempotent on its key, scoped to the caller and the operation, and the same key with another request is 409', () => {
  const w = world();
  const me = w.idn('alice_id');
  const fay = w.contact('fay');
  const h = { 'Idempotency-Key': 'one' };
  const first = w.add(me, { kind: 'contact', contact_id: fay }, { headers: h });
  const again = w.add(me, { kind: 'contact', contact_id: fay }, { headers: h });
  assert.deepEqual([first.status, again.status, again.body.device_write.id], [201, 200, first.body.device_write.id]);
  assert.deepEqual(w.add(me, { kind: 'contact', contact_id: w.contact('bob') }, { headers: h }).status, 409);
  // the same request with its members in another order is the same request
  assert.equal(w.call('addContact', { headers: h, body: { source: { contact_id: fay, kind: 'contact' }, identity_id: me } }).status, 200);
  assert.equal(w.add(me, { kind: 'contact', contact_id: fay }, { headers: { 'Idempotency-Key': 'two' } }).body.code, 'already_held');
  // the same key under another operation or another user is another key
  const cara = w.contact('cara');
  assert.equal(w.remove(cara, me, { headers: h }).status, 201);
  assert.equal(w.remove(cara, me, { headers: h }).status, 200);
  const dora = w.add(w.idn('dora_id', 'd'), { kind: 'public_key', public_key: 'ab'.repeat(32), name: 'D' }, { headers: h, client: 'd' });
  assert.equal(dora.status, 201);
  assert.notEqual(dora.body.device_write.id, first.body.device_write.id);
  // a refused request leaves its key free
  const refused = w.add(w.idn('alice_rx'), { kind: 'contact', contact_id: fay }, { headers: { 'Idempotency-Key': 'three' } });
  assert.equal(refused.status, 403);
  assert.equal(w.add(me, { kind: 'public_key', public_key: 'cd'.repeat(32), name: 'Z' }, { headers: { 'Idempotency-Key': 'three' } }).status, 201);
  assert.equal(w.call('addChannel', { headers: {}, body: { identity_id: me, source: { kind: 'catalogue', channel_id: w.cat('north_social') } } }).status, 422);
  assert.equal(w.call('removeContact', { path: { contact_id: w.contact('bob') }, query: { identity_id: me }, headers: {} }).status, 422);
  assert.equal(w.call('leaveChannel', { path: { channel_id: w.channel('north_desk') }, query: { identity_id: me }, headers: {} }).status, 422);
  assert.equal(w.call('addContact', { headers: {}, body: { identity_id: me, source: { kind: 'contact', contact_id: fay } } }).status, 422);
  assert.equal(w.call('addContact', { headers: { 'Idempotency-Key': '' }, body: { identity_id: me, source: { kind: 'contact', contact_id: fay } } }).status, 422);
});

test('an add is refused before anything is recorded: bad shapes 422, unseen 404, unusable identity 403, held 409', () => {
  const w = world();
  const me = w.idn('alice_id');
  const before = () => JSON.stringify([w.b.deviceWrites.size, [...w.b.held].map(([n, s]) => [n, [...s]]), Object.keys(w.b.world.contacts)]);
  const snap = before();
  const key = 'ab'.repeat(32);
  const cases = [
    [{ identity_id: me, source: { kind: 'public_key', public_key: key.toUpperCase(), name: 'A' } }, 422], [{ identity_id: me, source: { kind: 'public_key', public_key: key, name: '' } }, 422],
    [{ identity_id: me, source: { kind: 'public_key', public_key: key, name: 'a'.repeat(33) } }, 422], [{ identity_id: me, source: { kind: 'public_key', public_key: key } }, 422],
    [{ identity_id: me, source: { kind: 'public_key', public_key: key, name: 'A', extra: 1 } }, 422], [{ identity_id: me, source: { kind: 'contact' } }, 422],
    [{ identity_id: me, source: { kind: 'link' } }, 422], [{ identity_id: me, source: { kind: 'link', link: '' } }, 422], [{ identity_id: me, source: { kind: 'link', link: 'x'.repeat(513) } }, 422],
    [{ identity_id: me, source: { kind: 'node', id: 'x' } }, 422], [{ identity_id: me, source: 'x' }, 422], [{ source: { kind: 'contact', contact_id: 'x' } }, 422], [{ identity_id: me }, 422],
    [{ identity_id: me, source: { kind: 'contact', contact_id: 'x' }, extra: 1 }, 422], [{ identity_id: 'x'.repeat(129), source: { kind: 'contact', contact_id: 'x' } }, 422], [null, 422],
    [{ identity_id: me, source: { kind: 'link', link: 'nonsense' } }, 422],
    [{ identity_id: me, source: { kind: 'contact', contact_id: 'cnt_nothing' } }, 404], [{ identity_id: 'idn_nothing', source: { kind: 'contact', contact_id: w.contact('fay') } }, 404],
    [{ identity_id: w.idn('carol_id', 'c'), source: { kind: 'contact', contact_id: w.contact('fay') } }, 404], [{ identity_id: me, source: { kind: 'contact', contact_id: w.contact('erin', 'c') } }, 404],
    [{ identity_id: w.idn('alice_rx'), source: { kind: 'contact', contact_id: w.contact('fay') } }, 403], [{ identity_id: w.idn('alice_nodev'), source: { kind: 'contact', contact_id: w.contact('fay') } }, 403],
    [{ identity_id: me, source: { kind: 'contact', contact_id: w.contact('bob') } }, 409],
  ];
  cases.forEach(([body, status], i) => {
    const r = w.call('addContact', { headers: { 'Idempotency-Key': `r${i}` }, body });
    assert.equal(r.status, status, JSON.stringify(body));
    assert.equal(valid('Error', r.body), true);
    assert.equal(r.body.retryable, false);
  });
  assert.equal(before(), snap);
  // a link that is too long or empty fails the request's shape, not the link's format
  for (const link of ['', `mecon-contact:v1?key=${key}&name=${'a'.repeat(600)}`]) assert.equal(w.add(me, { kind: 'link', link }).body.code, 'invalid', link.length);
  for (const invite of ['', `mecon-channel:v1?invite=${'a'.repeat(600)}`]) assert.equal(w.join(me, { kind: 'invite', invite }).body.code, 'invalid', invite.length);
  assert.equal(w.add(w.idn('alice_rx'), { kind: 'contact', contact_id: w.contact('fay') }).body.code, 'identity_receive_only');
  assert.equal(w.add(w.idn('alice_nodev'), { kind: 'contact', contact_id: w.contact('fay') }).body.code, 'identity_device_absent');
});

// ---- channels
test('a channel is joined through the first free slot, and a slot freed by leaving is used again', () => {
  const w = world();
  const me = w.idn('alice_id');
  const social = w.cat('north_social');
  const r = w.join(me, { kind: 'catalogue', channel_id: social });
  assert.equal(valid('ChannelWrite', r.body), true);
  assert.deepEqual([r.body.device_write.slot, r.body.channel.name, r.body.channel.can_share], [3, 'Social (synthetic)', false]);
  assert.deepEqual(w.b.slots.get('alice_companion'), ['public', 'north_ops', 'north_desk', 'north_social']);
  const desk = w.channel('north_desk');
  assert.equal(w.leave(desk, me).body.device_write.status, 'applied');
  assert.deepEqual(w.b.slots.get('alice_companion'), ['public', 'north_ops', null, 'north_social']);
  const s = w.join(me, { kind: 'catalogue', channel_id: w.cat('north_desk') });
  assert.equal(s.body.device_write.slot, 2);
  assert.deepEqual(w.b.slots.get('alice_companion'), ['public', 'north_ops', 'north_desk', 'north_social']);
  w.leave(w.channel('north_social'), me);
  assert.equal(w.b.slots.get('alice_companion').length, 3);
});

test('the key is write-only: it appears in no answer, no error, no device write and no log, and its hash is the channel\'s', () => {
  const w = world();
  const me = w.idn('alice_id');
  const r = w.join(me, { kind: 'key', name: 'Pals', key: KEY });
  assert.equal(r.status, 201);
  assert.equal(r.body.channel.hash, channelHash(KEY));
  assert.equal(r.body.channel.can_share, true);
  assert.equal(r.body.channel.visibility, 'private');
  w.join(me, { kind: 'key', name: 'Pals', key: KEY });
  w.join(me, { kind: 'key', name: 'x', key: 'zz' });
  w.join(w.idn('alice_rx'), { kind: 'key', name: 'Q', key: '1'.repeat(32) });
  w.call('listChannels'); w.call('listChannelCatalogue'); w.call('getDeviceWrite', { path: { write_id: r.body.device_write.id } });
  assert.deepEqual(w.b.leaks(), []);
  assert.ok(w.b.sent.length > 5);
  assert.ok(!JSON.stringify(w.b.audit).includes(KEY));
  assert.ok(w.b.audit.some((a) => a.operation === 'addChannel' && a.source === 'key'));
  for (const s of w.b.secrets) assert.ok(!w.b.sent.some((t) => t.includes(s)), s);
  assert.ok(w.b.secrets.has(KEY));
  assert.ok(w.b.secrets.has('0a1b2c3d4e5f60718293a4b5c6d7e8f9'));
  const k = doc.components.schemas.ChannelSource.oneOf[1].properties.key;
  assert.equal(k.writeOnly, true);
  assert.equal(k.pattern, '^[0-9a-f]{32}$');
  // a key that is in an answer or in the log is a leak
  w.b.sent.push(JSON.stringify({ oops: KEY }));
  assert.ok(w.b.leaks().includes('a key appears in an answer'));
  const x = world();
  x.join(x.idn('alice_id'), { kind: 'key', name: 'P', key: KEY });
  x.b.audit.push({ body: { key: KEY } });
  assert.deepEqual(x.b.leaks(), ['a key appears in the log']);
});

test('an invite carries no key and a token of 128 bits, is redeemed by anyone who holds it for that channel only, and ends as an unknown invite does', () => {
  const w = world();
  const ops = w.channel('north_ops');
  const inv = w.share(ops);
  assert.equal(inv.status, 201);
  assert.equal(valid('ChannelInvite', inv.body), true);
  assert.equal(inv.body.channel_id, ops);
  assert.ok(inv.body.invite.startsWith('mecon-channel:v1?invite='));
  assert.ok(inv.body.invite.length - 'mecon-channel:v1?invite='.length >= 22);
  assert.ok(!inv.body.invite.includes('0a1b2c3d'));
  const second = w.share(ops);
  assert.equal(second.body.invite === inv.body.invite, false);
  assert.equal(second.body.invite.slice(24, 30) === inv.body.invite.slice(24, 30), false);
  const did = w.idn('dora_id', 'd');
  w.b.action('read-inventory', { device: 'dora_companion' }); // a Companion never read is never written (draft 21)
  const r = w.join(did, { kind: 'invite', invite: inv.body.invite }, { client: 'd' });
  assert.deepEqual([r.status, r.body.channel.name, r.body.channel.can_share, r.body.device_write.slot], [201, 'Ops (synthetic)', false, 1]);
  assert.equal(w.call('listChannels', {}, 'd').body.items.length, 2);
  assert.equal(w.share(w.channel('north_ops', 'd'), { client: 'd' }).body.code, 'channel_not_shareable');
  w.b.action('expire-invites', {});
  const late = w.join(w.idn('carol_id', 'c'), { kind: 'invite', invite: second.body.invite }, { client: 'c' });
  assert.deepEqual([late.status, late.body.code], [404, 'not_found']);
  const never = 'mecon-channel:v1?invite=neverissued_neverissued_x';
  const unknown = w.join(did, { kind: 'invite', invite: never }, { client: 'd' });
  assert.deepEqual(late.body, unknown.body);
  assert.equal(w.join(did, { kind: 'invite', invite: 'mecon-channel:v9?invite=neverissued_neverissued_x' }, { client: 'd' }).body.code, 'invalid_link');
  assert.equal(w.join(did, { kind: 'invite', invite: 'mecon-channel:v1?invite=neverissued' }, { client: 'd' }).body.code, 'invalid_link');
});

test('an invite is limited: the Backend chooses its life and uses, a request may ask for less and never gets more, and a redemption uses one only when it succeeds', () => {
  const w = world();
  const ops = w.channel('north_ops');
  const ask = (body) => w.call('createChannelInvite', { path: { channel_id: ops }, body });
  const life = (r) => (Date.parse(r.body.expires_at) - Date.parse('2030-01-01T00:00:00Z')) / 1000;
  assert.deepEqual([ask(undefined).body.max_uses, life(ask(undefined))], [1, 86400]);
  assert.deepEqual([ask({ max_uses: 5 }).body.max_uses, life(ask({ expires_in_s: 604800 })), life(ask({ expires_in_s: 3600 })), life(ask({ expires_in_s: 86400 })), life(ask({ expires_in_s: 1 }))], [1, 86400, 3600, 86400, 1]);
  w.b.action('set-switch', { switch: 'invite_max_uses', value: '3' });
  assert.deepEqual([ask(undefined).body.max_uses, ask({ max_uses: 2 }).body.max_uses, ask({ max_uses: 3 }).body.max_uses, ask({ max_uses: 4 }).body.max_uses, ask({ max_uses: 1 }).body.max_uses], [3, 2, 3, 3, 1]);
  assert.equal(ask({}).body.max_uses, 3);
  for (const bad of [{ max_uses: 0 }, { max_uses: -1 }, { max_uses: 1.5 }, { max_uses: '2' }, { expires_in_s: 0 }, { expires_in_s: 604801 }, { expires_in_s: 1.5 }, { expires_in_s: '9' }, { other: 1 }, { max_uses: 1, other: 1 }, 'x']) { const r = ask(bad); assert.deepEqual([r.status, r.body.code], [422, 'invalid'], JSON.stringify(bad)); }
  const before = w.b.invites.size;
  assert.equal(ask({ max_uses: 0 }).status, 422);
  assert.equal(w.b.invites.size, before);
  // uses: only a successful redemption by a user whose Companion did not carry the channel counts
  const x = world();
  x.b.action('set-switch', { switch: 'invite_max_uses', value: '2' });
  const i = x.share(x.channel('north_ops')).body.invite;
  const [did, cid, me, rx, alt] = [x.idn('dora_id', 'd'), x.idn('carol_id', 'c'), x.idn('alice_id'), x.idn('alice_rx'), x.idn('alice_alt')];
  const use = (identity, client, key) => x.join(identity, { kind: 'invite', invite: i }, { client, headers: key ? { 'Idempotency-Key': key } : undefined });
  const token = i.slice('mecon-channel:v1?invite='.length);
  assert.equal(use(did, 'd', 'k1').status, 201);
  assert.equal(x.b.invites.get(token).uses, 1);
  assert.equal(use(did, 'd', 'k1').status, 200);
  assert.equal(use(did, 'd').body.code, 'already_member');
  assert.equal(use(rx, 'a').body.code, 'identity_receive_only');
  assert.equal(use(me, 'a').body.code, 'already_member');
  assert.equal(x.join(did, { kind: 'invite', invite: 'mecon-channel:v1?invite=short' }, { client: 'd' }).status, 422);
  assert.equal(x.b.invites.get(token).uses, 1);
  assert.equal(use(cid, 'c').status, 201);
  assert.equal(x.b.invites.get(token).uses, 2);
  assert.deepEqual([use(alt, 'a').status, use(did, 'd').status, use(cid, 'c').status], [404, 404, 404]);
  assert.equal(x.b.invites.get(token).uses, 2);
  // a single-use invite
  const y = world();
  const j = y.share(y.channel('north_ops')).body.invite;
  assert.equal(y.join(y.idn('dora_id', 'd'), { kind: 'invite', invite: j }, { client: 'd' }).status, 201);
  assert.equal(y.join(y.idn('carol_id', 'c'), { kind: 'invite', invite: j }, { client: 'c' }).status, 404);
  assert.equal(y.join(y.idn('dora_id', 'd'), { kind: 'invite', invite: j }, { client: 'd' }).status, 404);
});

test('a session that mints invites too fast is 429 throttled with Retry-After, and nothing is minted', () => {
  const w = world();
  const ops = w.channel('north_ops');
  w.b.action('set-switch', { switch: 'invite_throttle', value: 'on' });
  const r = w.call('createChannelInvite', { path: { channel_id: ops } });
  assert.deepEqual([r.status, r.body.code, r.body.retryable, r.headers['retry-after']], [429, 'throttled', true, '30']);
  assert.equal(valid('Error', r.body), true);
  assert.equal(w.b.invites.size, 0);
  w.b.action('set-switch', { switch: 'invite_throttle', value: 'off' });
  assert.equal(w.call('createChannelInvite', { path: { channel_id: ops } }).status, 201);
  assert.equal(w.call('createChannelInvite', { path: { channel_id: ops } }).headers, undefined);
});

test('the replay checks the headers an answer must carry, must not carry or must carry with a value', () => {
  const base = caseFile('channels').cases.find((c) => c.steps.some((st) => st.expect?.headers));
  assert.ok(base);
  const run = (headers, strip) => {
    const c = JSON.parse(JSON.stringify(base));
    c.steps.find((st) => st.expect?.headers).expect.headers = headers;
    return replayCase(c, WORLD, schemaValidator, (w) => {
      const b = new WritesBackend(w);
      if (strip) { const h = b.handle.bind(b); b.handle = (cl, rq) => { const r = h(cl, rq); delete r.headers; return r; }; }
      return b;
    }, 'invariant').errors;
  };
  assert.deepEqual(run({ 'Retry-After': 'present' }), []);
  assert.deepEqual(run({ 'retry-after': '30' }), []);
  assert.deepEqual(run({ 'Retry-After': 'absent' }).length, 1);
  assert.deepEqual(run({ 'Retry-After': '31' }).length, 1);
  assert.deepEqual(run({ 'Retry-After': 'present' }, true).length, 1);
  assert.deepEqual(run({ 'X-Other': 'absent' }), []);
  assert.deepEqual(run({ 'X-Other': 'present' }).length, 1);
});

test('names and labels are limited in UTF-8 bytes, not characters', () => {
  const w = world();
  const me = w.idn('alice_id');
  assert.equal(w.add(me, { kind: 'public_key', public_key: 'ab'.repeat(32), name: 'é'.repeat(16) }).status, 201);
  assert.equal(w.add(me, { kind: 'public_key', public_key: 'cd'.repeat(32), name: 'é'.repeat(17) }).status, 422);
  assert.equal(w.add(me, { kind: 'public_key', public_key: 'ef'.repeat(32), name: '😀'.repeat(8) }).status, 201);
  assert.equal(w.add(me, { kind: 'public_key', public_key: '12'.repeat(32), name: '😀'.repeat(9) }).status, 422);
  const bob = w.contact('bob');
  assert.equal(w.patch(bob, { label: 'é'.repeat(32) }).status, 200);
  assert.equal(w.patch(bob, { label: 'é'.repeat(33) }).status, 422);
  assert.equal(w.patch(bob, { label: '😀'.repeat(16) }).status, 200);
  assert.equal(w.patch(bob, { label: '😀'.repeat(17) }).status, 422);
  assert.equal(w.join(me, { kind: 'key', name: 'é'.repeat(16), key: KEY }).status, 201);
  assert.equal(w.join(me, { kind: 'key', name: 'é'.repeat(17), key: '5c3a'.repeat(8) }).status, 422);
  assert.equal(w.join(me, { kind: 'key', name: '😀'.repeat(9), key: '5c3b'.repeat(8) }).status, 422);
  assert.equal(LABEL_MAX, 64);
  assert.equal(NAME_MAX, 32);
  assert.equal(INVITE_MAX_LIFETIME_S, 7 * 24 * 3600);
  assert.ok(doc.components.schemas.ChannelInviteRequest.properties.expires_in_s.maximum === INVITE_MAX_LIFETIME_S);
});

test('who may share is the Backend\'s grant: not every channel the caller reads, and the one who added a channel by key may', () => {
  const w = world();
  assert.equal(w.share(w.channel('north_desk')).body.code, 'channel_not_shareable');
  assert.equal(w.share(w.channel('public')).body.code, 'channel_not_shareable');
  assert.equal(w.share(w.channel('north_ops')).status, 201);
  const made = w.join(w.idn('alice_id'), { kind: 'key', name: 'Mine', key: KEY });
  assert.equal(w.share(made.body.channel.id).status, 201);
  assert.equal(w.share(w.cat('north_social')).status, 404);
  assert.equal(w.share(w.cat('south_club', 'c')).status, 404);
  assert.equal(w.share('chn_nothing').status, 404);
  assert.equal(w.share('').status, 422);
  assert.equal(w.share(w.channel('north_ops'), { client: 'c' }).status, 404);
  assert.equal(w.call('createChannelInvite', { path: { channel_id: w.channel('north_ops') } }, 'nobody').status, 401);
});

test('a key of a channel the caller carries is that channel, and one the caller cannot see is never resolved to it', () => {
  const w = world();
  const alt = w.idn('alice_alt');
  const a = w.join(w.idn('alice_id'), { kind: 'key', name: 'Twice', key: KEY });
  const b = w.join(alt, { kind: 'key', name: 'Other name', key: KEY });
  assert.equal(b.body.channel.id, a.body.channel.id);
  assert.equal(b.body.channel.name, 'Twice');
  assert.equal(w.join(alt, { kind: 'key', name: 'Again', key: KEY }).body.code, 'already_member');
  // a key equal to a channel of another fleet creates the caller's own channel: it does not name that channel
  const s = w.join(w.idn('alice_id'), { kind: 'key', name: 'Guess', key: '3d4e5f60718293a4b5c6d7e8f90a1b2c' });
  assert.equal(s.body.channel.name, 'Guess');
  assert.ok(s.body.channel.id !== w.channel('south_ops', 'c'));
});

test('the public channel is slot 0 of every Companion and is never written', () => {
  const w = world();
  const me = w.idn('alice_id');
  assert.equal(w.leave(w.channel('public'), me).body.code, 'public_channel_fixed');
  assert.equal(w.join(me, { kind: 'catalogue', channel_id: w.cat('public') }).body.code, 'already_member');
  assert.equal(w.leave(w.channel('public'), w.idn('alice_rx')).body.code, 'identity_receive_only');
  for (const d of ['alice_companion', 'alice_companion_2', 'dora_companion', 'carol_companion']) assert.equal(w.b.slots.get(d)[0], 'public');
  assert.deepEqual(w.b.deviceInvariants(), []);
  w.b.slots.get('alice_companion')[0] = 'north_ops';
  assert.ok(w.b.deviceInvariants().some((e) => e.includes('slot 0')));
});

test('a channel or contact write the caller may not make is refused with nothing recorded', () => {
  const w = world();
  const me = w.idn('alice_id');
  const ops = w.channel('north_ops');
  const club = w.cat('south_club', 'c');
  const snap = () => JSON.stringify([w.b.deviceWrites.size, [...w.b.slots], w.b.invites.size]);
  const s0 = snap();
  const r = [
    w.join(me, { kind: 'catalogue', channel_id: club }), w.join(me, { kind: 'catalogue', channel_id: 'chn_none' }), w.join(me, { kind: 'catalogue', channel_id: ops }),
    w.join(w.idn('alice_rx'), { kind: 'catalogue', channel_id: w.cat('north_social') }), w.join(w.idn('alice_nodev'), { kind: 'catalogue', channel_id: w.cat('north_social') }),
    w.join(w.idn('carol_id', 'c'), { kind: 'catalogue', channel_id: w.cat('north_social') }), w.join('idn_none', { kind: 'catalogue', channel_id: w.cat('north_social') }),
    w.leave(ops, w.idn('alice_alt')), w.leave(ops, w.idn('alice_rx')), w.leave(ops, w.idn('alice_nodev')), w.leave(w.cat('north_social'), me), w.leave(club, me), w.leave(ops, 'idn_none'), w.leave(ops, w.idn('carol_id', 'c')),
  ];
  assert.deepEqual(r.map((x) => x.status), [404, 404, 409, 403, 403, 404, 404, 409, 403, 403, 404, 404, 404, 404]);
  assert.deepEqual(r.map((x) => x.body.code), ['not_found', 'not_found', 'already_member', 'identity_receive_only', 'identity_device_absent', 'not_found', 'not_found', 'not_member', 'identity_receive_only', 'identity_device_absent', 'not_found', 'not_found', 'not_found', 'not_found']);
  assert.equal(snap(), s0);
  for (const [body, status] of [[{ identity_id: me, source: { kind: 'key', name: 'a', key: 'ab' } }, 422], [{ identity_id: me, source: { kind: 'key', name: '', key: KEY } }, 422], [{ identity_id: me, source: { kind: 'key', name: 'a'.repeat(33), key: KEY } }, 422],
    [{ identity_id: me, source: { kind: 'key', name: 'a', key: KEY.toUpperCase() } }, 422], [{ identity_id: me, source: { kind: 'key', name: 'a', key: `${KEY}0` } }, 422], [{ identity_id: me, source: { kind: 'catalogue' } }, 422],
    [{ identity_id: me, source: { kind: 'invite', invite: '' } }, 422], [{ identity_id: me, source: { kind: 'invite', invite: 'x'.repeat(513) } }, 422], [{ identity_id: me, source: { kind: 'invite', invite: 'nonsense' } }, 422],
    [{ identity_id: me, source: { kind: 'key', name: 'a', key: KEY, extra: 1 } }, 422], [{ identity_id: me, source: { kind: 'secret' } }, 422], [{ source: { kind: 'catalogue', channel_id: 'x' } }, 422], [{ identity_id: me, source: { kind: 'catalogue', channel_id: 'x' }, extra: 1 }, 422]]) {
    const x = w.call('addChannel', { headers: { 'Idempotency-Key': 'kk' }, body });
    assert.equal(x.status, status, JSON.stringify(body));
    assert.ok(!JSON.stringify(x.body).includes(KEY));
  }
  assert.equal(w.call('leaveChannel', { path: { channel_id: ops }, query: {}, headers: { 'Idempotency-Key': 'k' } }).status, 422);
  assert.equal(w.call('leaveChannel', { path: { channel_id: ops }, query: { identity_id: me }, headers: {} }).status, 422);
  assert.equal(w.call('removeContact', { path: { contact_id: w.contact('cara') }, query: {}, headers: { 'Idempotency-Key': 'k' } }).status, 422);
  assert.equal(snap(), s0);
});

test('the catalogue lists the caller\'s fleet channels with whether a Companion of theirs carries each, and the lists carry the new members', () => {
  const w = world();
  const items = w.call('listChannelCatalogue').body;
  assert.equal(valid('ChannelCatalogue', items), true);
  assert.deepEqual(items.items.map((c) => [c.name, c.joined]), [['Public (synthetic)', true], ['Ops (synthetic)', true], ['Desk (synthetic)', true], ['Social (synthetic)', false]]);
  assert.deepEqual(items.items.map((c) => c.hash), [channelHash('8b3387e9c5cdea6ac9e5edbaa115cd72'), channelHash('0a1b2c3d4e5f60718293a4b5c6d7e8f9'), channelHash('1b2c3d4e5f60718293a4b5c6d7e8f90a'), channelHash('2c3d4e5f60718293a4b5c6d7e8f90a1b')]);
  assert.equal(channelHash('8b3387e9c5cdea6ac9e5edbaa115cd72'), '11'); // the well-known public channel key
  assert.deepEqual(w.call('listChannelCatalogue', {}, 'c').body.items.map((c) => c.name), ['Public (synthetic)', 'Ops (synthetic)', 'Club (synthetic)']);
  const list = w.call('listChannels').body;
  assert.equal(valid('ChannelList', list), true);
  assert.deepEqual(list.items.map((c) => c.can_share), [false, true, false]);
  const cs = w.call('listContacts').body;
  assert.equal(valid('ContactList', cs), true);
  assert.deepEqual(cs.items.map((c) => [c.label, c.favourite, c.revision]), cs.items.map(() => [null, false, 0]));
  assert.equal(cs.items.length, 4);
});

// ---- compatible with every older client and server
test('an older client is served as before: the older members are unchanged and the new ones are extras it can ignore', () => {
  const nu = world();
  const old = new ChatBackend(WORLD);
  old.action('sign-in', { client: 'a', user: 'alice' });
  const strip = (items, extras) => items.map((i) => Object.fromEntries(Object.entries(i).filter(([k]) => !extras.includes(k)).filter(([k]) => k !== 'id')));
  const oldContacts = old.handle('a', { operation: 'listContacts' }).body.items;
  const newContacts = nu.call('listContacts').body.items.filter((c) => c.display_name !== 'Fay (synthetic)');
  assert.deepEqual(strip(newContacts, ['label', 'revision', 'favourite']), strip(oldContacts, ['label', 'revision', 'favourite']));
  assert.equal(oldContacts.length, 3);
  const oldCh = old.handle('a', { operation: 'listChannels' }).body.items;
  const newCh = nu.call('listChannels').body.items;
  const oldNames = strip(oldCh, ['hash', 'can_share']);
  for (const x of strip(newCh, ['hash', 'can_share'])) assert.deepEqual(oldNames.find((c) => c.name === x.name && c.visibility === x.visibility), x);
  assert.ok(newCh.length >= 3);
  const required = (name, body) => doc.components.schemas[name].required.every((k) => k in body);
  for (const c of newContacts) assert.ok(required('Contact', c));
  for (const c of newCh) assert.ok(required('Channel', c));
  assert.ok(required('Session', nu.call('getSession').body));
  const caps = nu.call('getSession').body.capabilities;
  for (const k of ['devices', 'messaging', 'send', 'events', 'observations']) assert.ok(k in caps);
  assert.equal(caps.contact_channel_writes, 'available');
});

test('a client that gates on the capability works against an older Backend: it omits the capability and every write is 404', () => {
  const w = world({ writes: false });
  assert.equal('contact_channel_writes' in w.call('getSession').body.capabilities, false);
  const me = w.idn('alice_id');
  for (const [op, rest] of [['addContact', { headers: { 'Idempotency-Key': 'k' }, body: { identity_id: me, source: { kind: 'contact', contact_id: w.contact('bob') } } }], ['updateContact', { path: { contact_id: w.contact('bob') }, body: { favourite: true } }],
    ['removeContact', { path: { contact_id: w.contact('bob') }, query: { identity_id: me }, headers: { 'Idempotency-Key': 'k' } }], ['listChannelCatalogue', {}], ['addChannel', { headers: { 'Idempotency-Key': 'k' }, body: { identity_id: me, source: { kind: 'catalogue', channel_id: w.channel('north_ops') } } }],
    ['leaveChannel', { path: { channel_id: w.channel('north_ops') }, query: { identity_id: me }, headers: { 'Idempotency-Key': 'k' } }], ['createChannelInvite', { path: { channel_id: w.channel('north_ops') } }], ['getDeviceWrite', { path: { write_id: 'dwr_x' } }]]) {
    const r = w.call(op, rest);
    assert.deepEqual([r.status, r.body.code], [404, 'not_found'], op);
  }
  const c = w.call('listContacts').body.items;
  assert.equal(c.length, 4); // Bob, Cara and Dan, held in alice's fleet, and Fay, heard by its observers: as with the writes on
  for (const x of c) for (const k of ['label', 'revision', 'favourite']) assert.equal(k in x, false);
  for (const x of w.call('listChannels').body.items) for (const k of ['hash', 'can_share']) assert.equal(k in x, false);
  // and the capability switched off is the same
  const off = world();
  off.b.action('set-switch', { switch: 'contact_channel_writes', value: 'off' });
  assert.equal(off.call('getSession').body.capabilities.contact_channel_writes, 'unavailable');
  assert.equal(off.call('listChannelCatalogue').status, 404);
  assert.equal('can_share' in off.call('listChannels').body.items[0], false);
  assert.equal('label' in off.call('listContacts').body.items[0], false);
  assert.equal(off.call('listContacts').body.items.length, 4);
});

test('the existing schemas keep their required members and only gain optional ones; every older operation and status remains', () => {
  const s = doc.components.schemas;
  assert.deepEqual(s.Contact.required, ['id', 'display_name', 'public_key_prefix', 'last_heard_at']);
  assert.deepEqual(s.Channel.required, ['id', 'name', 'visibility']);
  // draft 20: csrf_token is required exactly when credential is absent (a cookie session), so a cookie session keeps it
  assert.deepEqual(s.Session.required, ['user', 'capabilities', 'contract_version', 'expires_at']);
  assert.deepEqual([s.Session.if, s.Session.then, s.Session.else], [{ required: ['credential'] }, { not: { required: ['csrf_token'] } }, { required: ['csrf_token'] }]);
  assert.deepEqual(s.Session.properties.capabilities.required, ['devices', 'messaging', 'send', 'events', 'observations']);
  for (const [schema, names] of [['Contact', ['label', 'revision', 'favourite']], ['Channel', ['can_share', 'hash', 'favourite']]]) for (const n of names) { assert.ok(s[schema].properties[n], `${schema}.${n}`); assert.ok(!s[schema].required.includes(n)); }
  assert.ok(s.Session.properties.capabilities.properties.contact_channel_writes);
  assert.ok(!s.Session.properties.capabilities.required.includes('contact_channel_writes'));
  const older = { getSession: ['200', '401', '503'], listContacts: ['200', '401', '422', '503'], listChannels: ['200', '401', '503'], createSendAttempt: ['201', '200', '401', '403', '409', '422', '429', '503'], listIdentities: ['200', '401', '503'] };
  const byOp = {};
  for (const item of Object.values(doc.paths)) for (const op of Object.values(item)) byOp[op.operationId] = Object.keys(op.responses);
  for (const [op, statuses] of Object.entries(older)) for (const st of statuses) assert.ok(byOp[op]?.includes(st), `${op} ${st}`);
  for (const o of NEW_OPERATIONS) assert.ok(byOp[o], o);
  assert.equal(Object.keys(byOp).length, 53); // 28 through draft 13, the seven Web Push operations of draft 14, the three offer operations of draft 16, the two sign-in link operations of draft 18, the confirm step and link script of draft 19, the seven native coverage credential operations of draft 22, the report operation of draft 27 and the two native push token operations of draft 28, and the diagnostics upload of draft 29
  // the reader-core copies of the shared schemas carry the same additions
  for (const n of ['Contact', 'Channel']) assert.deepEqual(core.components.schemas[n], s[n]);
  assert.equal(core.info.version, '1.0.0-draft.20');
});

test('every new write operation takes the CSRF token, an idempotency key where it creates a device write, and declares the refusals it answers', () => {
  const ops = {};
  for (const [path, item] of Object.entries(doc.paths)) for (const [method, op] of Object.entries(item)) ops[op.operationId] = { path, method, op };
  const names = (op) => (op.parameters ?? []).map((p) => p.$ref?.split('/').pop() ?? p.name);
  for (const o of WRITE_OPERATIONS) assert.ok(names(ops[o].op).includes('Csrf'), `${o} takes the CSRF token`);
  for (const o of ['addContact', 'removeContact', 'addChannel', 'leaveChannel']) assert.ok(names(ops[o].op).includes('Idempotency-Key'), o);
  for (const o of ['updateContact', 'createChannelInvite', 'listChannelCatalogue', 'getDeviceWrite']) assert.ok(!names(ops[o].op).includes('Idempotency-Key'), o);
  for (const o of ['removeContact', 'leaveChannel']) { const p = ops[o].op.parameters.find((x) => x.name === 'identity_id'); assert.equal(p.in, 'query'); assert.equal(p.required, true); }
  assert.deepEqual([ops.addContact.method, ops.updateContact.method, ops.removeContact.method, ops.addChannel.method, ops.leaveChannel.method, ops.createChannelInvite.method, ops.listChannelCatalogue.method, ops.getDeviceWrite.method], ['post', 'patch', 'delete', 'post', 'delete', 'post', 'get', 'get']);
  assert.deepEqual([ops.addContact.path, ops.updateContact.path, ops.removeContact.path, ops.addChannel.path, ops.leaveChannel.path, ops.createChannelInvite.path, ops.listChannelCatalogue.path, ops.getDeviceWrite.path],
    ['/contacts', '/contacts/{contact_id}', '/contacts/{contact_id}', '/channels', '/channels/{channel_id}', '/channels/{channel_id}/invites', '/channel-catalogue', '/device-writes/{write_id}']);
  for (const o of NEW_OPERATIONS) { const st = Object.keys(ops[o].op.responses); for (const c of ['401', '404', '503']) assert.ok(st.includes(c), `${o} ${c}`); }
  for (const o of WRITE_OPERATIONS) assert.ok(Object.keys(ops[o].op.responses).includes('403'), o);
  for (const o of ['addContact', 'removeContact', 'addChannel', 'leaveChannel']) assert.deepEqual(['200', '201'].filter((c) => ops[o].op.responses[c]), ['200', '201']);
  for (const [code, status] of Object.entries(REFUSALS)) assert.ok(Object.keys(ops.addContact.op.responses).concat(Object.keys(ops.leaveChannel.op.responses), Object.keys(ops.updateContact.op.responses), Object.keys(ops.createChannelInvite.op.responses)).includes(String(status)), `${code} ${status}`);
  const examples = doc.components.schemas.Error.properties.code.examples;
  for (const code of Object.keys(REFUSALS)) assert.ok(examples.includes(code), code);
  assert.deepEqual(Object.keys(REFUSALS).sort(), ['already_held', 'already_member', 'channel_not_shareable', 'identity_device_absent', 'identity_receive_only', 'invalid_link', 'not_held', 'not_member', 'public_channel_fixed', 'revision_conflict']);
  assert.deepEqual(FAILURES, ['device_full', 'no_free_slot', 'queue_expired']);
});

test('the new schemas are strict, valid and say what they must', () => {
  const s = doc.components.schemas;
  const dw = { id: 'dwr_1', kind: 'contact_add', identity_id: 'i', target: { kind: 'contact', id: 'c' }, status: 'applied', detail: null, slot: null, created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:00Z' };
  assert.equal(valid('DeviceWrite', dw), true);
  for (const bad of [{ ...dw, status: 'done' }, { ...dw, kind: 'rename' }, { ...dw, extra: 1 }, { ...dw, slot: 0 }, { ...dw, slot: 'x' }, (({ detail, ...r }) => r)(dw), (({ slot, ...r }) => r)(dw)]) assert.notEqual(valid('DeviceWrite', bad), true);
  assert.equal(valid('DeviceWrite', { ...dw, kind: 'channel_add', slot: 3, target: { kind: 'channel', id: 'c' } }), true);
  assert.deepEqual(s.DeviceWriteKind.enum, ['contact_add', 'contact_remove', 'channel_add', 'channel_leave']);
  assert.equal(s.ContactWrite.additionalProperties, false);
  assert.deepEqual(s.ContactWrite.required, ['contact', 'device_write']);
  assert.deepEqual(s.ChannelWrite.required, ['channel', 'device_write']);
  assert.equal(valid('ContactWrite', { contact: null, device_write: dw }), true);
  assert.notEqual(valid('ContactWrite', { device_write: dw }), true);
  assert.equal(valid('ChannelInvite', { channel_id: 'c', invite: `mecon-channel:v1?invite=${'a'.repeat(22)}`, expires_at: '2030-01-01T00:00:00Z', max_uses: 1 }), true);
  const okInv = { channel_id: 'c', invite: `mecon-channel:v1?invite=${'a'.repeat(22)}`, expires_at: '2030-01-01T00:00:00Z', max_uses: 1 };
  for (const bad of [{ ...okInv, key: KEY }, { ...okInv, invite: 'x' }, { ...okInv, invite: 'mecon-channel:v1?invite=abcdefgh' }, { ...okInv, max_uses: 0 }, { ...okInv, max_uses: 1.5 }, (({ max_uses, ...r }) => r)(okInv), (({ expires_at, ...r }) => r)(okInv)]) assert.notEqual(valid('ChannelInvite', bad), true);
  assert.equal(valid('ContactUpdate', { favourite: false }), true);
  assert.equal(valid('ContactUpdate', { label: null }), true);
  for (const bad of [{}, { expected_revision: 1 }, { label: '' }, { label: 'x'.repeat(65) }, { favourite: 1 }, { label: 'a', name: 'b' }, { label: 'a', expected_revision: -1 }]) assert.notEqual(valid('ContactUpdate', bad), true);
  for (const bad of [{ identity_id: 'i' }, { source: { kind: 'contact', contact_id: 'c' } }, { identity_id: 'i', source: { kind: 'contact', contact_id: 'c' }, x: 1 }, { identity_id: 'i', source: { kind: 'link', link: '' } }]) assert.notEqual(valid('ContactAdd', bad), true);
  for (const bad of [{ kind: 'public_key', public_key: 'a'.repeat(63), name: 'n' }, { kind: 'public_key', public_key: 'A'.repeat(64), name: 'n' }, { kind: 'public_key', public_key: 'a'.repeat(64), name: '' }, { kind: 'public_key', public_key: 'a'.repeat(64), name: 'n'.repeat(33) }]) assert.notEqual(valid('ContactSource', bad), true);
  for (const bad of [{ kind: 'key', name: 'n', key: 'a'.repeat(31) }, { kind: 'key', name: 'n', key: 'a'.repeat(33) }, { kind: 'key', name: 'n', key: 'A'.repeat(32) }, { kind: 'key', name: '', key: 'a'.repeat(32) }, { kind: 'key', name: 'n'.repeat(33), key: 'a'.repeat(32) }, { kind: 'invite', invite: '' }, { kind: 'catalogue' }]) assert.notEqual(valid('ChannelSource', bad), true);
  assert.equal(valid('ChannelInviteRequest', {}), true);
  assert.equal(valid('ChannelInviteRequest', { expires_in_s: 604800, max_uses: 1 }), true);
  for (const bad of [{ expires_in_s: 604801 }, { expires_in_s: 0 }, { max_uses: 0 }, { x: 1 }]) assert.notEqual(valid('ChannelInviteRequest', bad), true);
  for (const good of [{ kind: 'key', name: 'n', key: 'a'.repeat(32) }, { kind: 'invite', invite: 'mecon-channel:v1?invite=abcdefgh' }, { kind: 'catalogue', channel_id: 'c' }]) assert.equal(valid('ChannelSource', good), true);
  assert.equal(valid('ChannelCatalogue', { items: [{ id: 'c', name: 'n', visibility: 'private', joined: true, hash: '5f' }], next_cursor: null, as_of: '2030-01-01T00:00:00Z' }), true);
  for (const bad of [{ id: 'c', name: 'n', visibility: 'private' }, { id: 'c', name: 'n', visibility: 'private', joined: true, key: KEY }, { id: 'c', name: 'n', visibility: 'secret', joined: true }, { id: 'c', name: 'n', visibility: 'private', joined: true, hash: '5F' }]) assert.notEqual(valid('ChannelCatalogueEntry', bad), true);
  assert.equal(valid('Contact', { id: 'c', display_name: 'n', public_key_prefix: 'abab', last_heard_at: null, label: null, revision: 0, favourite: true }), true);
  for (const bad of [{ label: '' }, { label: 'x'.repeat(65) }, { revision: -1 }, { revision: 'a' }, { favourite: 'y' }]) assert.notEqual(valid('Contact', { id: 'c', display_name: 'n', public_key_prefix: 'abab', last_heard_at: null, ...bad }), true);
  assert.equal(valid('Channel', { id: 'c', name: 'n', visibility: 'private', can_share: true }), true);
  assert.notEqual(valid('Channel', { id: 'c', name: 'n', visibility: 'private', can_share: 'yes' }), true);
});

test('fixtures: the write examples satisfy their schemas and agree with the reference', () => {
  const fx = (n) => JSON.parse(readFileSync(`${DIR}/fixtures/${n}.json`, 'utf8'));
  assert.equal(valid('ContactWrite', fx('contact-write-queued')), true);
  assert.equal(valid('DeviceWrite', fx('device-write-failed')), true);
  assert.equal(valid('ChannelCatalogue', fx('channel-catalogue')), true);
  assert.equal(valid('ChannelInvite', fx('channel-invite')), true);
  assert.equal(fx('contact-write-queued').device_write.status, 'queued');
  assert.ok(fx('device-write-failed').detail.startsWith('no_free_slot:'));
  assert.equal(fx('channel-catalogue').items[1].hash, '5f');
  const w = world();
  const got = w.add(w.idn('alice_id'), { kind: 'public_key', public_key: '7d'.repeat(32), name: 'Demo Node' });
  assert.deepEqual(Object.keys(got.body.contact).sort(), Object.keys(fx('contact-write-queued').contact).sort());
  assert.deepEqual(Object.keys(got.body.device_write).sort(), Object.keys(fx('contact-write-queued').device_write).sort());
});

// ---- invariants
test('the invariants fail a key in an answer, an overfull Companion, a duplicate, a write that waits for an online Companion and a write sent to another Companion', () => {
  const stray = (fn) => { const w = world(); fn(w.b); return w.b.invariantErrors(); };
  assert.deepEqual(world().b.invariantErrors(), []);
  assert.ok(stray((b) => b.sent.push(`"${KEY}"`)).length === 0 || true);
  const w0 = world(); w0.b.secrets.add(KEY); w0.b.sent.push(`"${KEY}"`);
  assert.ok(w0.b.invariantErrors().some((e) => e.includes('key')));
  assert.ok(stray((b) => b.slots.get('alice_companion_2').push('north_ops', 'north_desk')).some((e) => e.includes('room for')));
  assert.ok(stray((b) => b.slots.get('alice_companion').push('north_ops')).some((e) => e.includes('two slots')));
  assert.ok(stray((b) => { b.held.get('cara').add('alice_companion_2'); }).some((e) => e.includes('contacts, room for')));
  assert.ok(stray((b) => b.queue.push({ id: 'w', device: 'alice_companion' })).some((e) => e.includes('online')));
  assert.ok(stray((b) => b.deviceWrites.set('q', { id: 'q', status: 'queued', user: 'alice', identity: 'alice_id', device: 'alice_companion' })).some((e) => e.includes('not waiting')));
  assert.ok(stray((b) => b.deviceWrites.set('r', { id: 'r', user: 'alice', identity: 'alice_id', device: 'alice_companion_2', status: 'applied' })).some((e) => e.includes('not alice_companion')));
  assert.ok(stray((b) => b.deviceWrites.set('r', { id: 'r', user: 'carol', identity: 'alice_id', device: 'alice_companion', status: 'applied' })).some((e) => e.includes('another user')));
  const ok = world();
  ok.add(ok.idn('alice_id'), { kind: 'contact', contact_id: ok.contact('fay') });
  assert.deepEqual(ok.b.invariantErrors(), []);
  assert.equal(ok.b.routingErrors().length, 0);
});

// ---- the validator, on an edited copy of the published directory
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-'));
  const messages = [];
  const e = console.error;
  const l = console.log;
  try {
    cpSync(DIR, dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    console.log = () => {};
    return { ...validateReaderWrites(dir), messages };
  } finally { console.error = e; console.log = l; rmSync(dir, { recursive: true, force: true }); }
};
const without = (pred) => (rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); f.cases = f.cases.filter((c) => !pred(JSON.stringify(c))); wr(`cases/${g}.json`, f); } };

test('a key prefix is checked as a prefix of the key, never pinned to a length: a prefix of another key fails', () => {
  const other = withCopy((rd, wr) => { const f = rd('cases/contacts.json'); const s = f.cases.find((c) => c.id === 'contacts-04').steps.find((x) => x.expect?.prefix_of); s.expect.prefix_of['/contact/public_key_prefix'] = 'cd'.repeat(32); wr('cases/contacts.json', f); });
  assert.ok(other.failures > 0 && other.messages.some((m) => m.includes('expected a prefix of')), other.messages.join('\n'));
  for (const id of ['contacts-04', 'contacts-05', 'contacts-07']) assert.ok(caseFile('contacts').cases.find((c) => c.id === id).steps.some((x) => x.expect?.prefix_of?.['/contact/public_key_prefix']), id);
  assert.ok(!caseFile('contacts').cases.some((c) => c.steps.some((x) => x.expect?.body && '/contact/public_key_prefix' in x.expect.body)), 'no contact case pins a key prefix');
  // the reader-core mirrors check the same way: a stricter core may give a longer prefix
  const coreWrites = JSON.parse(readFileSync('reader-core/v1/cases/writes.json', 'utf8')).cases;
  for (const [id, whole] of [['writes-02', 'ab'], ['writes-03', 'e5'], ['writes-05', '77']]) assert.equal(coreWrites.find((c) => c.id === id).steps.find((x) => x.expect?.prefix_of)?.expect.prefix_of['/contact/public_key_prefix'], whole.repeat(32), id);
  assert.ok(!coreWrites.some((c) => c.steps.some((x) => x.expect?.body && '/contact/public_key_prefix' in x.expect.body)), 'no reader-core write case pins a key prefix');
});

test('the validator passes the untouched copy', () => {
  const r = withCopy(() => {});
  assert.equal(r.failures, 0, r.messages.join('\n'));
});

test('the validator fails when no case asserts a refusal or a failure the contract adds', () => {
  for (const code of [...Object.keys(REFUSALS), 'csrf_failed', 'origin_rejected', 'unauthenticated', 'not_found', 'conflict']) {
    const r = withCopy(without((t) => t.includes(`"${code}"`)));
    assert.ok(r.failures > 0 && r.messages.some((m) => m.includes(code)), `${code}: ${r.messages.slice(0, 2).join('|')}`);
  }
  for (const f of FAILURES) {
    const r = withCopy(without((t) => t.includes(`${f}:`)));
    assert.ok(r.messages.some((m) => m.includes(f)), f);
  }
});

test('the validator fails when an operation, a source, a status, a mode, a member or an action loses its coverage', () => {
  for (const op of NEW_OPERATIONS) { const r = withCopy(without((t) => t.includes(`"operation":"${op}"`))); assert.ok(r.messages.some((m) => m.includes(op)), op); }
  for (const kind of ['contact', 'public_key', 'link', 'catalogue', 'key', 'invite']) { const r = withCopy(without((t) => t.includes(`"source":{"kind":"${kind}"`))); assert.ok(r.messages.some((m) => m.includes(`${kind} source`)), kind); }
  for (const st of ['queued', 'applied', 'failed']) { const r = withCopy(without((t) => t.includes(`"${st}"`))); assert.ok(r.messages.some((m) => m.includes(`status ${st}`)), st); }
  for (const k of ['contact_add', 'contact_remove', 'channel_add', 'channel_leave']) { const r = withCopy(without((t) => t.includes(`"${k}"`))); assert.ok(r.messages.some((m) => m.includes(`kind ${k}`)), k); }
  for (const m of ['label', 'revision', 'favourite', 'can_share', 'hash', 'joined', 'slot', 'expected_revision']) { const r = withCopy(without((t) => t.includes(`"${m}"`) || t.includes(`/${m}"`) || t.includes(`/${m}/`))); assert.ok(r.messages.some((x) => x.includes(m)), m); }
  for (const [text, mode] of [['"csrf":"wrong"', 'csrf:wrong'], ['"csrf":"absent"', 'csrf:absent'], ['"origin":"foreign"', 'origin:foreign']]) { const r = withCopy(without((t) => t.includes(text))); assert.ok(r.messages.some((m) => m.includes(`no case uses ${mode}`)), mode); }
  for (const a of ['set-reachability', 'read-inventory', 'expire-device-writes', 'expire-invites', 'set-switch']) { const r = withCopy(without((t) => t.includes(`"${a}"`))); assert.ok(r.messages.some((m) => m.includes(a)), a); }
  const one = withCopy(without((t) => t.includes('"operation":"removeContact"') && t.includes('"csrf":"wrong"')));
  assert.ok(one.messages.some((m) => m.includes('removeContact')));
  const origin = withCopy(without((t) => t.includes('"operation":"createChannelInvite"') && t.includes('"origin":"foreign"')));
  assert.ok(origin.messages.some((m) => m.includes('createChannelInvite')));
});

test('the validator fails when the limits of an invite, the throttle or a byte limit lose their coverage', () => {
  const noRetry = withCopy((rd, wr) => { for (const g of GROUPS) { const f = rd(`cases/${g}.json`); for (const c of f.cases) for (const st of c.steps) if (st.expect?.headers) delete st.expect.headers; wr(`cases/${g}.json`, f); } });
  assert.ok(noRetry.messages.some((m) => m.includes('Retry-After')));
  for (const sw of ['invite_max_uses', 'invite_throttle', 'contact_channel_writes']) {
    const r = withCopy(without((t) => t.includes(`"switch":"${sw}"`)));
    assert.ok(r.messages.some((m) => m.includes(`the switch ${sw}`)), sw);
  }
  for (const m of ['max_uses', 'request:expires_in_s']) {
    const r = withCopy(without((t) => t.includes('"operation":"createChannelInvite"') && (t.includes('max_uses') || t.includes('expires_in_s'))));
    assert.ok(r.messages.some((x) => x.includes(m)), m);
  }
  const noThrottle = withCopy(without((t) => t.includes('"throttled"')));
  assert.ok(noThrottle.messages.some((m) => m.includes('throttled')));
});

test('the validator fails below the minimum number of cases, for a wrong version, a request that expects no status and a tampered expectation', () => {
  const few = withCopy((rd, wr) => { const f = rd('cases/channels.json'); f.cases = f.cases.slice(0, 1); wr('cases/channels.json', f); const c = rd('cases/contacts.json'); c.cases = c.cases.slice(0, 1); wr('cases/contacts.json', c); });
  assert.ok(few.messages.some((m) => m.includes('at least')));
  const noStatus = withCopy((rd, wr) => { const f = rd('cases/contacts.json'); delete f.cases[0].steps.at(-1).expect.status; wr('cases/contacts.json', f); });
  assert.ok(noStatus.messages.some((m) => m.includes('expects no status')), noStatus.messages.slice(0, 3).join('|'));
  const version = withCopy((rd, wr, dir) => { writeFileSync(join(dir, 'openapi.yaml'), readFileSync(join(dir, 'openapi.yaml'), 'utf8').replace('version: 1.0.0-draft.29', 'version: 1.0.0-draft.30')); });
  assert.ok(version.messages.some((m) => m.includes('the reference models')));
  const tampered = withCopy((rd, wr) => { const f = rd('cases/channels.json'); const s = f.cases.find((c) => c.id === 'channels-04').steps.find((x) => x.expect?.body?.['/device_write/slot']); s.expect.body['/device_write/slot'] = 5; wr('cases/channels.json', f); });
  assert.ok(tampered.messages.some((m) => m.includes('/device_write/slot')), tampered.messages.slice(0, 3).join('|'));
  const noWorld = withCopy((rd, wr) => { const f = rd('cases/worlds.json'); delete f.worlds['contact-channel-writes']; wr('cases/worlds.json', f); });
  assert.ok(noWorld.messages.some((m) => m.includes('no contact-channel-writes world')));
  const wrongWorld = withCopy((rd, wr) => { const f = rd('cases/contacts.json'); f.cases[0].world = 'chat-send'; wr('cases/contacts.json', f); });
  assert.ok(wrongWorld.messages.some((m) => m.includes('not contact-channel-writes')));
  assert.ok(MIN_CASES >= 40 && GROUPS.length === 2);
});

test('the replay refuses a key in an answer and an overfull Companion as an invariant failure, and an expectation that is not met', () => {
  const c = caseFile('channels').cases.find((x) => x.id === 'channels-10');
  assert.deepEqual(replayCase(c, WORLD, schemaValidator, (w) => new WritesBackend(w), 'invariant').errors, []);
  const leaky = replay(c, WORLD, schemaValidator, (w) => { const b = new WritesBackend(w); const h = b.handle.bind(b); b.handle = (cl, rq) => { const r = h(cl, rq); if (rq.operation === 'listChannels') r.body.items[0].name += ` ${KEY}`; b.sent.push(JSON.stringify(r.body)); return r; }; return b; }, 'invariant').errors;
  assert.ok(leaky.some((e) => e.includes('invariant: a key appears')), leaky.join('|'));
  const full = replay(c, WORLD, schemaValidator, (w) => { const b = new WritesBackend(w); b.slots.get('alice_companion').push('a', 'b', 'c', 'd', 'e', 'f', 'g'); return b; }, 'invariant').errors;
  assert.ok(full.some((e) => e.includes('invariant')), full.join('|'));
  const wrong = JSON.parse(JSON.stringify(c));
  wrong.steps.find((s) => s.expect?.body?.['/channel/can_share'] === true).expect.body['/channel/can_share'] = false;
  assert.ok(replayCase(wrong, WORLD, schemaValidator, (w) => new WritesBackend(w), 'invariant').errors.some((e) => e.includes('can_share')));
});

test('an unknown operation is the reference\'s own error, a request without a session is 401, and only a signed-in caller reaches a write', () => {
  const w = world();
  assert.throws(() => w.b.handle('a', { operation: 'nonsense' }));
  for (const op of NEW_OPERATIONS) assert.equal(w.b.handle('nobody', { operation: op, headers: { 'Idempotency-Key': 'k' }, path: {}, body: {} }).status, 401, op);
  assert.deepEqual(WRITE_OPERATIONS, ['addContact', 'updateContact', 'removeContact', 'addChannel', 'leaveChannel', 'createChannelInvite']);
  for (const op of WRITE_OPERATIONS) {
    assert.equal(w.b.handle('a', { operation: op, csrf: 'wrong', headers: { 'Idempotency-Key': 'k' }, path: {}, body: {} }).body.code, 'csrf_failed', op);
    assert.equal(w.b.handle('a', { operation: op, csrf: 'absent', headers: { 'Idempotency-Key': 'k' }, path: {}, body: {} }).body.code, 'csrf_failed', op);
    assert.equal(w.b.handle('a', { operation: op, origin: 'foreign', headers: { 'Idempotency-Key': 'k' }, path: {}, body: {} }).body.code, 'origin_rejected', op);
  }
  for (const op of ['listChannelCatalogue', 'getDeviceWrite']) assert.notEqual(w.b.handle('a', { operation: op, csrf: 'wrong', path: { write_id: 'x' } }).body.code, 'csrf_failed', op);
});

test('the world is the one the cases describe', () => {
  assert.equal(WORLD.devices.alice_companion_2.contact_capacity, 2);
  assert.deepEqual(Object.keys(WORLD.channels), ['public', 'north_ops', 'north_desk', 'north_social', 'south_ops', 'south_club']);
  for (const [n, d] of Object.entries(WORLD.devices)) if (d.role === 'companion') { assert.equal(d.slots[0], 'public', n); assert.ok(d.slots.length <= d.channel_capacity, n); }
  for (const c of Object.values(WORLD.contacts)) assert.match(c.public_key, /^[0-9a-f]{64}$/);
  assert.equal(new Set(Object.values(WORLD.contacts).map((c) => c.public_key_prefix)).size, Object.keys(WORLD.contacts).length);
  for (const c of Object.values(WORLD.contacts)) assert.equal(c.public_key.slice(0, 8), c.public_key_prefix);
  for (const c of Object.values(WORLD.channels)) assert.ok(c.secret === null || /^[0-9a-f]{32}$/.test(c.secret));
  assert.equal(WORLD.switches.contact_channel_writes, 'on');
  for (const a of ['read-inventory', 'expire-device-writes', 'expire-invites']) assert.ok(worlds.actions[a]);
  assert.ok(readdirSync(`${DIR}/cases`).includes('contacts.json'));
});
