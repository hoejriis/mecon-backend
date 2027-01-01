#!/usr/bin/env node
/**
 * Mutation check for the Reader API contact and channel writes: the reference Backend (reader-writes-reference.mjs), the
 * validator that executes the cases (validate-reader-writes.mjs), the published OpenAPI documents (the Reader API's
 * and the reader-core copies of its shared schemas), the world and the cases. A check that nothing catches when broken
 * proves nothing, so each rule is broken once.
 * Run from contracts/:   node scripts/mutation-reader-writes.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-writes-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
 * test; a crash, a syntax error or a timeout is "inconclusive", never a kill. Several copies run at once
 * (MUTATION_WORKERS, default 4). Any survivor, inconclusive mutant or failing control makes the exit code non-zero.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';
import { makeTestRunner } from './lib/run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'reader-writes-reference.mjs';
const V = 'validate-reader-writes.mjs';
const API = 'reader-api/v1/openapi.yaml';
const CORE = 'reader-core/v1/openapi.yaml';
const WORLDS = 'reader-api/v1/cases/worlds.json';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the link and invite formats, the channel hash
  m('l1', 'a contact link with another prefix is read as a link', R, ["if (typeof link !== 'string' || !link.startsWith(CONTACT_LINK_PREFIX)) return null;", "if (typeof link !== 'string') return null;"]),
  m('l2', 'a contact link may carry a parameter it does not define', R, ["if (!['key', 'name', 'kind'].includes(k) || k in seen) return null;", "if (k in seen) return null;"]),
  m('l3', 'a contact link may repeat a parameter', R, ["if (!['key', 'name', 'kind'].includes(k) || k in seen) return null;", "if (!['key', 'name', 'kind'].includes(k)) return null;"]),
  m('l4', 'a contact link key may be upper case', R, ["const HEX64 = /^[0-9a-f]{64}$/;", "const HEX64 = /^[0-9a-fA-F]{64}$/;"]),
  m('l5', 'a channel key may be upper case', R, ["const HEX32 = /^[0-9a-f]{32}$/;", "const HEX32 = /^[0-9a-fA-F]{32}$/;"]),
  m('l6', 'the name of a link is not percent-decoded', R, ["name = decodeURIComponent(seen.name ?? '');", "name = seen.name ?? '';"]),
  m('l7', 'a link may have an empty name', R, ["if (bytes(name) < 1 || bytes(name) > NAME_MAX) return null;", "if (bytes(name) > NAME_MAX) return null;"]),
  m('l8', 'a link name may be one character too long', R, ["if (bytes(name) < 1 || bytes(name) > NAME_MAX) return null;", "if (bytes(name) < 1 || bytes(name) > NAME_MAX + 1) return null;"]),
  m('l9', 'names are counted in UTF-16 units, not UTF-8 bytes', R, ["const bytes = (s) => new TextEncoder().encode(s).length;", "const bytes = (s) => s.length;"]),
  m('l10', 'a link without a kind is a companion', R, ["return { key: seen.key, name, kind: seen.kind ?? 'unknown' };", "return { key: seen.key, name, kind: seen.kind ?? 'companion' };"]),
  m('l11', 'a link may name any kind', R, ["if ('kind' in seen && !KINDS.includes(seen.kind)) return null;", ""]),
  m('l12', 'a link may be without a key', R, ["if (!HEX64.test(seen.key ?? '')) return null;", ""]),
  m('l13', 'an invite token may be shorter than 22 characters', R, ["const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;", "const TOKEN = /^[A-Za-z0-9_-]{8,128}$/;"]),
  m('l14', 'an invite token may be longer than 128 characters', R, ["const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;", "const TOKEN = /^[A-Za-z0-9_-]{22,300}$/;"]),
  m('l15', 'an invite token may hold any character', R, ["const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;", "const TOKEN = /^.{22,128}$/;"]),
  m('l16', 'the invite prefix is another string', R, ["export const CHANNEL_LINK_PREFIX = 'mecon-channel:v1?invite=';", "export const CHANNEL_LINK_PREFIX = 'mecon-channel:v1?inv=';"]),
  m('l17', 'the contact link prefix is another string', R, ["export const CONTACT_LINK_PREFIX = 'mecon-contact:v1?';", "export const CONTACT_LINK_PREFIX = 'mecon-contact:v2?';"]),
  m('l18', 'the channel hash is of the key text, not its bytes', R, ["update(Buffer.from(secretHex, 'hex'))", "update(secretHex)"]),
  m('l19', 'the channel hash is the last byte', R, [".digest()[0].toString(16)", ".digest()[31].toString(16)"]),
  m('l20', 'the channel hash is not padded', R, ["[0].toString(16).padStart(2, '0');", "[0].toString(16);"]),
  m('l21', 'the channel hash is of MD5', R, ["createHash('sha256').update(Buffer.from(secretHex, 'hex'))", "createHash('md5').update(Buffer.from(secretHex, 'hex'))"]),
  // gating, session, csrf and origin
  m('g1', 'a Backend with the writes off still serves them', R, ["    else if (!this.writesOn()) res = err(404, 'not_found');\n", ""]),
  m('g2', 'the session always says the writes are available', R, ["this.writesOn() ? 'available' : 'unavailable'", "'available'"]),
  m('g3', 'an older Backend advertises the capability', R, ["if (this.writes) res.body.capabilities.contact_channel_writes", "if (true) res.body.capabilities.contact_channel_writes"]),
  m('g4', 'a wrong or absent CSRF token is not refused', R, ["['wrong', 'absent'].includes(req.csrf)", "['nothing'].includes(req.csrf)"]),
  m('g5', 'an absent CSRF token is accepted', R, ["['wrong', 'absent'].includes(req.csrf)", "['wrong'].includes(req.csrf)"]),
  m('g6', 'a foreign origin is accepted', R, ["req.origin === 'foreign') res = err(403, 'origin_rejected');", "req.origin === 'nothing') res = err(403, 'origin_rejected');"]),
  m('g7', 'a read is refused for its CSRF token', R, ["export const WRITE_OPERATIONS = ['addContact', 'updateContact', 'removeContact', 'addChannel', 'leaveChannel', 'createChannelInvite'];", "export const WRITE_OPERATIONS = ['addContact', 'updateContact', 'removeContact', 'addChannel', 'leaveChannel', 'createChannelInvite', 'getDeviceWrite'];"]),
  m('g8', 'the invite operation is not a write', R, ["'addChannel', 'leaveChannel', 'createChannelInvite'];", "'addChannel', 'leaveChannel'];"]),
  m('g9', 'the log keeps the whole source of a request', R, ["source: req.body?.source?.kind ?? null }", "source: req.body?.source ?? null }"]),
  m('g10', 'answers are not recorded', R, ["    this.sent.push(JSON.stringify(res.body));\n", ""]),
  m('g11', 'a submitted key is not remembered as a secret', R, ["if (b.source.kind === 'key') this.secrets.add(b.source.key);", ""]),
  m('g12', 'a Backend with the writes off hides the contacts the observers heard', R, ["return held || c.heard_by_fleets?.includes(f) || this.isPeer(user, name) ? c : null;", "return held || (this.writesOn() && c.heard_by_fleets?.includes(f)) || this.isPeer(user, name) ? c : null;"]),
  m('g13', 'the fleet is not asked for what a Companion holds', R, ["const held = Object.values(this.world.users).some((u) => u.fleet === f && this.holders(name).some((d) => u.devices.includes(d)));", "const held = this.holders(name).length > 0;"]),
  m('g14', 'a contact the observers of another fleet heard is visible', R, ["c.heard_by_fleets?.includes(f) || this.isPeer", "c.heard_by_fleets?.length > 0 || this.isPeer"]),
  m('g16', 'the peer of the caller\'s own conversation is not listed once no Companion holds it', R, ["return held || c.heard_by_fleets?.includes(f) || this.isPeer(user, name) ? c : null;", "return held || c.heard_by_fleets?.includes(f) ? c : null;"]),
  m('g17', 'the peer of another user\'s conversation is listed', R, ["(v) => v.user === user && v.kind === 'contact' && v.targetName === name", "(v) => v.kind === 'contact' && v.targetName === name"]),
  m('g18', 'heard contacts are not listed at all', R, ["return held || c.heard_by_fleets?.includes(f) || this.isPeer(user, name) ? c : null;", "return held || this.isPeer(user, name) ? c : null;"]),
  m('g15', 'a Companion whose contacts were not read holds them', R, ["this.world.devices[d]?.inventory_read !== false && this.desiredContacts(d).has(name))", "this.desiredContacts(d).has(name))"]),
  // idempotency
  m('k1', 'the same key with another request is accepted as a repeat', R, ["return held.digest === digest(fingerprint) ? { repeat: held } : { fail: err(409, 'conflict') };", "return { repeat: held };"]),
  m('k2', 'a key is shared by every user', R, ["const held = this.keys.get(`${user}|${op}|${req.headers['Idempotency-Key']}`);", "const held = this.keys.get(`${op}|${req.headers['Idempotency-Key']}`);"], ),
  m('k3', 'a key is shared by every operation', R, ["const held = this.keys.get(`${user}|${op}|${req.headers['Idempotency-Key']}`);", "const held = this.keys.get(`${user}|${req.headers['Idempotency-Key']}`);"]),
  m('k4', 'a repeat is answered 201', R, ["if (again) return this.answer(200, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);", "if (again) return this.answer(201, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);"]),
  m('k5', 'a repeat of a removal is answered 201', R, ["if (again) return this.answer(200, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, id);", "if (again) return this.answer(201, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, id);"]),
  m('k6', 'a repeat of a channel add is answered 201', R, ["if (again) return this.answer(200, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);", "if (again) return this.answer(201, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);"]),
  m('k7', 'a repeat of a leave is answered 201', R, ["if (again) return this.answer(200, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, id);", "if (again) return this.answer(201, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, id);"]),
  m('k8', 'a repeat creates a second device write', R, ["if (again) return this.answer(200, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);", "if (again) return this.answer(200, user, 'contact', again.repeat.name, this.newWrite(user, 'contact_add', this.ident(user, b.identity_id), again.repeat.name));\n    const ident = this.ident(user, b.identity_id);"]),
  m('k9', 'a write is not remembered under its key', R, ["    this.keys.set(`${user}|${op}|${req.headers['Idempotency-Key']}`, { digest: digest(fingerprint), writeId: w.id, name });", ""]),
  m('k10', 'a key is remembered under the wrong user', R, ["this.keys.set(`${user}|${op}|${req.headers['Idempotency-Key']}`", "this.keys.set(`x|${op}|${req.headers['Idempotency-Key']}`"]),
  m('k11', 'the request digest follows the order of the keys', R, ["isObj(v) ? `{${Object.keys(v).sort().map(", "isObj(v) ? `{${Object.keys(v).map("]),
  m('k12', 'the request digest ignores nested members', R, ["${JSON.stringify(k)}:${canon(v[k])}", "${JSON.stringify(k)}:${isObj(v[k]) ? '{}' : canon(v[k])}"]),
  m('k13', 'a removal under one key is the same for any identity', R, ["const fp = { contact_id: req.path.contact_id, identity_id: id };", "const fp = { contact_id: req.path.contact_id };"]),
  m('k14', 'a leave under one key is the same for any identity', R, ["const fp = { channel_id: req.path.channel_id, identity_id: id };", "const fp = { channel_id: req.path.channel_id };"]),
  m('k15', 'a contact add needs no idempotency key', R, ["|| !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');\n    let link = null;", ") return err(422, 'invalid');\n    let link = null;"]),
  m('k16', 'a channel add needs no idempotency key', R, ["|| !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');\n    if (b.source.kind === 'key')", ") return err(422, 'invalid');\n    if (b.source.kind === 'key')"]),
  m('k17', 'a removal needs no idempotency key', R, ["|| !id128(req.path?.contact_id) || !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');", "|| !id128(req.path?.contact_id)) return err(422, 'invalid');"]),
  m('k18', 'a leave needs no idempotency key', R, ["|| !id128(req.path?.channel_id) || !id128(req.headers?.['Idempotency-Key'])) return err(422, 'invalid');", "|| !id128(req.path?.channel_id)) return err(422, 'invalid');"]),
  m('k19', 'a removal needs no identity', R, ["if (!id128(id) || !id128(req.path?.contact_id)", "if (!id128(req.path?.contact_id)"]),
  m('k20', 'a leave needs no identity', R, ["if (!id128(id) || !id128(req.path?.channel_id)", "if (!id128(req.path?.channel_id)"]),
  // adding a contact
  m('a1', 'a public key of any form is accepted', R, ["typeof s.public_key === 'string' && HEX64.test(s.public_key) &&", "typeof s.public_key === 'string' &&"]),
  m('a2', 'a key may be added with an empty name', R, ["&& typeof s.name === 'string' && bytes(s.name) >= 1 && bytes(s.name) <= NAME_MAX;\n    if (s.kind === 'link')", "&& typeof s.name === 'string' && bytes(s.name) <= NAME_MAX;\n    if (s.kind === 'link')"]),
  m('a3', 'a key may be added with a long name', R, ["&& typeof s.name === 'string' && bytes(s.name) >= 1 && bytes(s.name) <= NAME_MAX;\n    if (s.kind === 'link')", "&& typeof s.name === 'string' && bytes(s.name) >= 1;\n    if (s.kind === 'link')"]),
  m('a4', 'a link may be longer than 512', R, ["s.link.length >= 1 && s.link.length <= 512;", "s.link.length >= 1;"]),
  m('a5', 'a link may be empty', R, ["s.link.length >= 1 && s.link.length <= 512;", "s.link.length <= 512;"]),
  m('a6', 'an unknown member of a request is accepted', R, ["const sameKeys = (o, allowed) => isObj(o) && Object.keys(o).every((k) => allowed.includes(k));", "const sameKeys = (o, allowed) => isObj(o);"]),
  m('a8', 'a malformed link is a 404', R, ["if (!link) return err(422, 'invalid_link'); }", "if (!link) return err(404, 'not_found'); }"]),
  m('a9', 'a malformed link is an ordinary invalid request', R, ["if (!link) return err(422, 'invalid_link'); }", "if (!link) return err(422, 'invalid'); }"]),
  m('a10', 'a contact the caller cannot see is added', R, ["name = this.nameOf(b.source.contact_id);\n      if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');", "name = this.nameOf(b.source.contact_id);\n      if (!name) return err(404, 'not_found');"]),
  m('a11', 'a key is resolved to a contact the caller cannot see', R, ["this.world.contacts[n].public_key === key && this.visibleContact(user, n));", "this.world.contacts[n].public_key === key);"]),
  m('a12', 'a key of a contact the caller can see is added as a new record', R, ["name = Object.keys(this.world.contacts).find((n) => this.world.contacts[n].public_key === key && this.visibleContact(user, n));\n      if (!name) {", "name = undefined;\n      if (!name) {"]),
  m('a13', 'a contact made from a key takes the advertised name of the contact it matches', R, ["fresh = { display_name: shown,", "fresh = { display_name: Object.values(this.world.contacts).find((c) => c.public_key === key)?.display_name ?? shown,"]),
  m('a14', 'a contact made from a link has no kind', R, ["const kind = link ? link.kind : 'unknown';", "const kind = 'unknown';"]),
  m('a15', 'a made contact has a prefix of seven digits', R, ["public_key_prefix: key.slice(0, 8)", "public_key_prefix: key.slice(0, 7)"]),
  m('a16', 'an identity that may not use its Companion adds a contact', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');", "    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');"]),
  m('a17', 'a contact already held is added again', R, ["    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');", ""]),
  m('a18', 'a contact waiting to be added is not counted as held', R, ["    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');", "    if (this.held.get(name)?.has(ident.device)) return err(409, 'already_held');"]),
  m('a19', 'a record made for a refused add is kept', R, ["    if (fresh) { this.world.contacts[name] ??= fresh; this.held.set(name, this.held.get(name) ?? new Set()); }\n    const w = this.newWrite(user, 'contact_add', ident, name);", "    const w = this.newWrite(user, 'contact_add', ident, name);"]),
  m('a20', 'an identity of another user is resolved', R, ["ident(user, id) { return this.identitiesOf(user).find(", "ident(user, id) { return Object.keys(this.world.identities).map((n) => ({ name: n, ...this.world.identities[n] })).find("]),
  m('a21', 'a device-absent identity is refused as receive-only', R, ["return a === 'authorized' ? null : err(403, a === 'receive_only' ? 'identity_receive_only' : 'identity_device_absent');", "return a === 'authorized' ? null : err(403, 'identity_receive_only');"]),
  m('a22', 'a receive-only identity is refused as device-absent', R, ["return a === 'authorized' ? null : err(403, a === 'receive_only' ? 'identity_receive_only' : 'identity_device_absent');", "return a === 'authorized' ? null : err(403, 'identity_device_absent');"]),
  m('a23', 'a refusal for an identity is a 404', R, ["return a === 'authorized' ? null : err(403,", "return a === 'authorized' ? null : err(404,"]),
  // the Companion and its device writes
  m('d1', 'a write is sent to the first Companion of the user', R, ["const w = { id: this.mint('dwr'), user, kind, identity: ident.name, device: ident.device,", "const w = { id: this.mint('dwr'), user, kind, identity: ident.name, device: this.devicesOf(user)[0],"]),
  m('d2', 'a write is never dispatched', R, ["    this.deviceWrites.set(w.id, w);\n    this.dispatch(w);", "    this.deviceWrites.set(w.id, w);"]),
  m('d3', 'a write is applied whether or not the Companion is online', R, ["if (this.online.get(w.device) && this.inventoryRead(w.device)) this.apply(w); else {", "if (this.inventoryRead(w.device)) this.apply(w); else {"]),
  m('d4', 'a write always waits', R, ["if (this.online.get(w.device) && this.inventoryRead(w.device)) this.apply(w); else {", "if (false) this.apply(w); else {"]),
  m('d5', 'a Companion has room for any number of contacts', R, ["if (held >= d.contact_capacity) {", "if (false) {"]),
  m('d6', 'a Companion refuses a contact one too early', R, ["if (held >= d.contact_capacity) {", "if (held >= d.contact_capacity - 1) {"]),
  m('d7', 'a Companion refuses a contact one too late', R, ["if (held >= d.contact_capacity) {", "if (held > d.contact_capacity) {"]),
  m('d8', 'the device_full detail names no contact', R, ["w.detail = `device_full: ${this.world.contacts[w.name].display_name}`;", "w.detail = 'device_full';"]),
  m('d9', 'an applied add does not hold the contact', R, ["      this.held.get(w.name).add(w.device);\n", ""]),
  m('d10', 'an applied removal does not remove the contact', R, ["      this.held.get(w.name).delete(w.device);\n", ""]),
  m('d11', 'a removal leaves the label of a contact that is gone', R, ["        if (n === w.name && !this.visibleContact(u, n)) this.overlay.delete(key);", ""]),
  m('d12', 'a removal drops the label of a contact that is still listed', R, ["        if (n === w.name && !this.visibleContact(u, n)) this.overlay.delete(key);", "        if (n === w.name) this.overlay.delete(key);"]),
  m('d13', 'a free slot is never reused', R, ["let slot = slots.findIndex((s, i) => i > 0 && s === null);", "let slot = -1;"]),
  m('d14', 'a Companion has one slot too many', R, ["if (slot < 0 && slots.length < d.channel_capacity) slot = slots.length;", "if (slot < 0 && slots.length <= d.channel_capacity) slot = slots.length;"]),
  m('d15', 'a Companion has one slot too few', R, ["if (slot < 0 && slots.length < d.channel_capacity) slot = slots.length;", "if (slot < 0 && slots.length < d.channel_capacity - 1) slot = slots.length;"]),
  m('d16', 'a Companion with no free slot takes the channel anyway', R, ["if (slot < 0) { w.status = 'failed'; w.detail = `no_free_slot:", "if (false) { w.status = 'failed'; w.detail = `no_free_slot:"]),
  m('d17', 'the no_free_slot detail names no channel', R, ["w.detail = `no_free_slot: ${this.world.channels[w.name].name}`;", "w.detail = 'no_free_slot';"]),
  m('d18', 'a leave does not free the slot', R, ["      slots[slots.indexOf(w.name)] = null;\n", ""]),
  m('d19', 'a slot left behind is never trimmed', R, ["      while (slots.length && slots.at(-1) === null) slots.pop();\n", ""]),
  m('d20', 'an applied channel write does not say its slot', R, ["      slots[slot] = w.name;\n      w.slot = slot;", "      slots[slot] = w.name;"]),
  m('d21', 'an applied channel write says slot 0', R, ["      w.slot = slot;", "      w.slot = 0;"]),
  m('d22', 'waiting writes are applied in reverse', R, ["for (const w of mine) this.apply(w);", "for (const w of mine.reverse()) this.apply(w);"]),
  m('d23', 'waiting writes stay queued once applied', R, ["    this.queue = this.queue.filter((w) => w.device !== device);\n", ""]),
  m('d24', 'a Companion that returns applies another Companion\'s writes', R, ["const mine = this.queue.filter((w) => w.device === device);", "const mine = this.queue.slice();"]),
  m('d25', 'an expired write stays queued', R, ["    this.queue = [];\n  }\n  deviceWriteBody(w) {", "  }\n  deviceWriteBody(w) {"]),
  m('d26', 'an expired write is applied', R, ["for (const w of this.queue) { w.status = 'failed'; w.detail = `queue_expired:", "for (const w of this.queue) { w.status = 'applied'; w.detail = `queue_expired:"]),
  m('d27', 'the queue_expired detail names nothing', R, ["w.detail = `queue_expired: ${w.kind.startsWith('contact') ? this.world.contacts[w.name].display_name : this.world.channels[w.name].name}`;", "w.detail = 'queue_expired';"]),
  m('d29', 'the target of a device write always says contact', R, ["target: { kind: w.kind.startsWith('contact') ? 'contact' : 'channel', id:", "target: { kind: 'contact', id:"]),
  m('d30', 'a device write has an empty detail instead of null', R, ["detail: w.detail ?? null, slot: w.slot ?? null,", "detail: w.detail ?? '', slot: w.slot ?? null,"]),
  m('d31', 'a device write says slot 0 instead of null', R, ["detail: w.detail ?? null, slot: w.slot ?? null,", "detail: w.detail ?? null, slot: w.slot ?? 0,"]),
  m('d32', 'a device write names no identity', R, ["return { id: w.id, kind: w.kind, identity_id: this.idOf(w.identity, 'idn'),", "return { id: w.id, kind: w.kind, identity_id: this.idOf('alice_id', 'idn'),"]),
  m('d33', 'a queued add is not counted when the Companion holds', R, ["if (w.kind === 'contact_add') set.add(w.name); if (w.kind === 'contact_remove') set.delete(w.name);", "if (w.kind === 'contact_remove') set.delete(w.name);"]),
  m('d34', 'a queued removal is not counted when the Companion holds', R, ["if (w.kind === 'contact_add') set.add(w.name); if (w.kind === 'contact_remove') set.delete(w.name);", "if (w.kind === 'contact_add') set.add(w.name);"]),
  m('d35', 'a queued channel add is not counted when the Companion carries', R, ["      if (w.kind === 'channel_add') slots.push(w.name);\n", ""]),
  m('d36', 'a queued leave is not counted when the Companion carries', R, ["      if (w.kind === 'channel_leave') { const i = slots.indexOf(w.name); if (i > 0) slots[i] = null; }\n", ""]),
  m('d37', 'a queued leave may free slot 0', R, ["if (i > 0) slots[i] = null; }", "if (i >= 0) slots[i] = null; }"]),
  // updating a contact
  m('u1', 'a request that changes neither label nor favourite is accepted', R, ["|| !('label' in b || 'favourite' in b)) return false;", ") return false;"]),
  m('u2', 'a label may be one character too long', R, ["bytes(b.label) <= LABEL_MAX)", "bytes(b.label) <= LABEL_MAX + 1)"]),
  m('u3', 'a favourite may be any value', R, ["if ('favourite' in b && typeof b.favourite !== 'boolean') return false;", ""]),
  m('u4', 'an expected revision may be negative', R, ["Number.isInteger(b.expected_revision) && b.expected_revision >= 0", "Number.isInteger(b.expected_revision)"]),
  m('u5', 'an expected revision may be fractional', R, ["Number.isInteger(b.expected_revision) && b.expected_revision >= 0", "typeof b.expected_revision === 'number' && b.expected_revision >= 0"]),
  m('u6', 'a label is not trimmed', R, ["const label = typeof b.label === 'string' ? b.label.trim() : b.label;", "const label = b.label;"]),
  m('u7', 'a label of spaces is accepted', R, ["    if (label === '') return err(422, 'invalid');\n", ""]),
  m('u8', 'a contact the caller cannot see can be labelled', R, ["const name = this.nameOf(req.path.contact_id);\n    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');\n    const label", "const name = this.nameOf(req.path.contact_id);\n    if (!name) return err(404, 'not_found');\n    const label"]),
  m('u9', 'a stale revision is compared with less than', R, ["b.expected_revision !== was.revision) return err(409, 'revision_conflict');", "b.expected_revision < was.revision) return err(409, 'revision_conflict');"]),
  m('u10', 'a revision is never raised', R, ["next.revision += 1; this.overlay.set(key, next);", "this.overlay.set(key, next);"]),
  m('u11', 'a no-op raises the revision', R, ["if (next.label !== was.label || next.favourite !== was.favourite) {", "if (true) {"]),
  m('u12', 'a change of the label alone is not a change', R, ["if (next.label !== was.label || next.favourite !== was.favourite) {", "if (next.favourite !== was.favourite) {"]),
  m('u13', 'a change of the favourite alone is not a change', R, ["if (next.label !== was.label || next.favourite !== was.favourite) {", "if (next.label !== was.label) {"]),
  m('u14', 'labels are shared by every user', R, ["    const key = `${user}|${name}`;\n    const was", "    const key = `x|${name}`;\n    const was"]),
  m('u15', 'a null label does not clear the label', R, ["label: 'label' in b ? label : was.label,", "label: label ?? was.label,"]),
  m('u16', 'a request without a favourite clears it', R, ["favourite: 'favourite' in b ? b.favourite : was.favourite,", "favourite: b.favourite ?? false,"]),
  m('u17', 'a label replaces the advertised name', R, ["const out = { id: this.idOf(name, 'cnt'), display_name: c.display_name,", "const out = { id: this.idOf(name, 'cnt'), display_name: this.overlay.get(`${user}|${name}`)?.label ?? c.display_name,"]),
  m('u18', 'a contact carries no revision', R, ["      out.revision = o?.revision ?? 0;\n", ""]),
  m('u19', 'a contact carries no label', R, ["      out.label = o?.label ?? null;\n", ""]),
  m('u20', 'a contact is a favourite by default', R, ["out.favourite = o?.favourite ?? false;", "out.favourite = o?.favourite ?? true;"]),
  m('u21', 'a contact starts at revision 1', R, ["out.revision = o?.revision ?? 0;", "out.revision = o?.revision ?? 1;"]),
  m('u22', 'a contact the caller cannot see is a 403', R, ["const name = this.nameOf(req.path.contact_id);\n    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');\n    const label", "const name = this.nameOf(req.path.contact_id);\n    if (!name || !this.visibleContact(user, name)) return err(403, 'forbidden');\n    const label"]),
  // removing a contact
  m('r1', 'a contact the Companion does not hold is removed', R, ["    if (!this.desiredContacts(ident.device).has(name)) return err(409, 'not_held');\n", ""]),
  m('r2', 'an identity that may not use its Companion removes a contact', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (!this.desiredContacts(ident.device).has(name)) return err(409, 'not_held');", "    if (!this.desiredContacts(ident.device).has(name)) return err(409, 'not_held');"]),
  m('r3', 'a contact the caller cannot see is removed', R, ["    const name = this.nameOf(req.path.contact_id);\n    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');\n    const denied", "    const name = this.nameOf(req.path.contact_id);\n    if (!name) return err(404, 'not_found');\n    const denied"]),
  m('r4', 'a removal of a contact not held answers 404', R, ["return err(409, 'not_held');", "return err(404, 'not_found');"]),
  // channels
  m('h1', 'a channel key may have any form', R, ["typeof s.key === 'string' && HEX32.test(s.key);", "typeof s.key === 'string';"]),
  m('h2', 'a channel may be added with an empty name', R, ["bytes(s.name) >= 1 && bytes(s.name) <= NAME_MAX && typeof s.key", "bytes(s.name) <= NAME_MAX && typeof s.key"]),
  m('h3', 'a channel may be added with a long name', R, ["bytes(s.name) >= 1 && bytes(s.name) <= NAME_MAX && typeof s.key", "bytes(s.name) >= 1 && typeof s.key"]),
  m('h4', 'an invite of any length is accepted', R, ["s.invite.length >= 1 && s.invite.length <= 512;", "s.invite.length >= 1;"]),
  m('h5', 'the whole catalogue is every channel', R, ["inCatalogue(user, name) { return !!this.world.channels[name]?.fleets.includes(this.fleetOf(user)); }", "inCatalogue(user, name) { return !!this.world.channels[name]; }"]),
  m('h6', 'the catalogue says nothing is joined', R, ["joined: !!this.visibleChannel(user, n),", "joined: false,"]),
  m('h7', 'the catalogue says everything is joined', R, ["joined: !!this.visibleChannel(user, n),", "joined: true,"]),
  m('h8', 'the catalogue carries no hash', R, ["hash: c.secret ? channelHash(c.secret) : null };", "hash: null };"]),
  m('h9', 'the catalogue carries the key', R, ["hash: c.secret ? channelHash(c.secret) : null };", "hash: c.secret ? channelHash(c.secret) : null, key: c.secret };"]),
  m('h10', 'a channel outside the catalogue is joined', R, ["      if (!name || !this.inCatalogue(user, name)) return err(404, 'not_found');", "      if (!name) return err(404, 'not_found');"]),
  m('h11', 'an expired invite is redeemed', R, ["if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');", "if (!inv || inv.uses >= inv.max_uses) return err(404, 'not_found');"]),
  m('h12', 'an invite that was never issued is redeemed', R, ["      if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');\n      name = inv.channel;", "      name = inv?.channel ?? 'north_ops';"]),
  m('h13', 'a malformed invite is a 404', R, ["if (!token) return err(422, 'invalid_link'); }", "if (!token) return err(404, 'not_found'); }"]),
  m('h14', 'a key of a channel the caller cannot see is resolved to it', R, ["(this.world.channels[n].made_by === user || this.visibleChannel(user, n)));", "true);"]),
  m('h15', 'a key of a channel the caller carries is a new channel', R, ["name = Object.keys(this.world.channels).find((n) => this.world.channels[n].secret === b.source.key &&", "name = Object.keys(this.world.channels).find((n) => this.world.channels[n].secret === null &&"]),
  m('h17', 'a channel the Companion carries is joined again', R, ["    if (this.desiredSlots(ident.device).includes(name)) return err(409, 'already_member');", ""]),
  m('h18', 'an identity that may not use its Companion joins a channel', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (this.desiredSlots(ident.device).includes(name))", "    if (this.desiredSlots(ident.device).includes(name))"]),
  m('h19', 'the one who adds a channel by key may not share it', R, ["secret: b.source.key, sharers: [user], made_by: user };", "secret: b.source.key, sharers: [], made_by: user };"]),
  m('h20', 'a channel made from a key lists its adder in the catalogue of the fleet', R, ["fresh = { name: b.source.name, visibility: 'private', fleets: [],", "fresh = { name: b.source.name, visibility: 'private', fleets: [this.fleetOf(user)],"]),
  m('h21', 'a record made for a refused channel add is kept', R, ["    if (fresh) this.world.channels[name] = fresh;\n    const w = this.newWrite(user, 'channel_add', ident, name);", "    const w = this.newWrite(user, 'channel_add', ident, name);"]),
  m('h23', 'a channel the caller cannot see is left', R, ["    if (!name || !this.visibleChannel(user, name)) return err(404, 'not_found');\n    const denied = this.usable(ident);\n    if (denied) return denied;\n    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)", "    if (!name) return err(404, 'not_found');\n    const denied = this.usable(ident);\n    if (denied) return denied;\n    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)"]),
  m('h24', 'an identity that may not use its Companion leaves a channel', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)", "    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)"]),
  m('h25', 'the public channel can be left', R, ["    if (slots.indexOf(name) === 0) return err(403, 'public_channel_fixed');\n", ""]),
  m('h26', 'a channel the Companion does not carry is left', R, ["    if (!slots.includes(name)) return err(409, 'not_member');\n", ""]),
  m('h27', 'the public channel is refused as not shareable', R, ["return err(403, 'public_channel_fixed');", "return err(403, 'channel_not_shareable');"]),
  m('h28', 'a leave of a channel not carried is a 404', R, ["return err(409, 'not_member');", "return err(404, 'not_found');"]),
  m('h29', 'a channel can be shared by any reader', R, ["    if (!this.world.channels[name].sharers.includes(user)) return err(403, 'channel_not_shareable');\n", ""]),
  m('h30', 'a channel can be shared by someone who cannot see it', R, ["    if (!name || !this.visibleChannel(user, name)) return err(404, 'not_found');\n    if (!this.world.channels[name].sharers", "    if (!name) return err(404, 'not_found');\n    if (!this.world.channels[name].sharers"]),
  m('h31', 'an invite carries the key', R, ["invite: `${CHANNEL_LINK_PREFIX}${token}`,", "invite: `${CHANNEL_LINK_PREFIX}${token}${this.world.channels[name].secret ?? ''}`,"]),
  m('h32', 'every invite has the same token', R, ["const token = createHash('sha256').update(`invite ${this.mint('inv')}`).digest('base64url');", "const token = 'inv_constant_token_of_22_or_more';"]),
  m('h33', 'an invite has no end', R, ["new Date(Date.parse(NOW) + lifetime * 1000).toISOString().replace('.000Z', 'Z'), max_uses: maxUses", "'never', max_uses: maxUses"]),
  m('h34', 'an invite is minted for the wrong channel', R, ["this.invites.set(token, { channel: name, creator: user, expired: false, uses: 0, max_uses: maxUses });", "this.invites.set(token, { channel: 'north_social', creator: user, expired: false, uses: 0, max_uses: maxUses });"]),
  m('h35', 'an invite is not recorded', R, ["    this.invites.set(token, { channel: name, creator: user, expired: false, uses: 0, max_uses: maxUses });\n", ""]),
  m('h36', 'the invite operation needs no channel id', R, ["createChannelInvite(user, req) {\n    if (!id128(req.path?.channel_id)) return err(422, 'invalid');", "createChannelInvite(user, req) {"]),
  m('h37', 'a device write of another user is readable', R, ["if (!w || w.user !== user) return err(404, 'not_found');", "if (!w) return err(404, 'not_found');"]),
  m('h38', 'a channel is visible to the whole fleet that may join it', R, ["return c && this.devicesOf(user).some((d) => this.carries(d, name)) ? c : null;", "return c && (c.fleets.includes(this.fleetOf(user)) || this.devicesOf(user).some((d) => this.carries(d, name))) ? c : null;"]),
  m('h39', 'the channel list says every channel can be shared', R, ["out.can_share = c.sharers.includes(user); }", "out.can_share = true; }"]),
  m('h40', 'the channel list says no channel can be shared', R, ["out.can_share = c.sharers.includes(user); }", "out.can_share = false; }"]),
  m('h41', 'a channel carries no hash', R, ["out.hash = c.secret ? channelHash(c.secret) : null;", "out.hash = null;"]),
  m('h42', 'a channel carries the same hash whatever its key', R, ["out.hash = c.secret ? channelHash(c.secret) : null;", "out.hash = c.secret ? '00' : null;"]),
  m('h43', 'a channel whose key the Backend does not know has a hash', R, ["out.hash = c.secret ? channelHash(c.secret) : null;", "out.hash = channelHash(c.secret ?? '00'.repeat(16));"]),
  m('h44', 'a channel made from a key is listed under the name of the first fleet channel', R, ["fresh = { name: b.source.name,", "fresh = { name: 'Public (synthetic)',"]),
  // the invariants
  m('i1', 'the replay does not look for a key in an answer or the log', R, ["...this.leaks(), ...this.deviceInvariants()", "...this.deviceInvariants()"]),
  m('i2', 'the replay does not check the Companions', R, ["...this.leaks(), ...this.deviceInvariants(), ...this.routingErrors()", "...this.leaks(), ...this.routingErrors()"]),
  m('i3', 'the replay does not check where a write was sent', R, ["...this.leaks(), ...this.deviceInvariants(), ...this.routingErrors()", "...this.leaks(), ...this.deviceInvariants()"]),
  m('i4', 'slot 0 may be anything', R, ["if (slots[0] !== 'public') out.push(", "if (false) out.push("]),
  m('i5', 'a Companion may have one slot too many', R, ["if (slots.length > cap) out.push(", "if (slots.length > cap + 1) out.push("]),
  m('i6', 'a channel may be in two slots', R, ["if (new Set(named).size !== named.length) out.push(", "if (false) out.push("]),
  m('i7', 'a Companion may hold one contact too many', R, ["if (n > dev.contact_capacity) out.push(", "if (n > dev.contact_capacity + 1) out.push("]),
  m('i8', 'a write may wait for an online Companion it has read', R, ["    for (const w of this.queue) if (this.online.get(w.device) && this.inventoryRead(w.device)) out.push(", "    for (const w of []) if (this.online.get(w.device) && this.inventoryRead(w.device)) out.push("]),
  m('i9', 'a write may be queued and not waiting', R, ["if (w.status === 'queued' && !this.queue.includes(w)) out.push(", "if (false) out.push("]),
  m('i10', 'a write may go to another Companion than its identity\'s', R, ["if (w.device !== ident.device) out.push(", "if (false) out.push("]),
  m('i11', 'a write may be made as an identity of another user', R, ["if (!this.user(w.user).identities.includes(w.identity)) out.push(", "if (false) out.push("]),
  m('i12', 'a key in the log is not a leak', R, ["    if (logs.includes(s)) out.push('a key appears in the log');\n", ""]),
  m('i13', 'a key in an answer is not a leak', R, ["      if (this.sent.some((t) => t.includes(s))) out.push(`a key appears in an answer`);\n", ""]),
  m('i14', 'the keys of the world are not watched', R, ["this.secrets = new Set(Object.values(this.world.channels).map((c) => c.secret).filter(Boolean));", "this.secrets = new Set();"]),
  // invite limits, uses, throttle, bytes
  m('n1', 'an invite token may be 21 characters in the schema', API, ["[A-Za-z0-9_-]{22,128}$' }", "[A-Za-z0-9_-]{21,128}$' }"]),
  m('n2', 'an invite is not limited in the number of uses', R, ["if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');", "if (!inv || inv.expired) return err(404, 'not_found');"]),
  m('n3', 'an invite is exhausted one use too late', R, ["inv.uses >= inv.max_uses)", "inv.uses > inv.max_uses)"]),
  m('n4', 'an invite is exhausted one use too early', R, ["inv.uses >= inv.max_uses)", "inv.uses + 1 >= inv.max_uses)"]),
  m('n5', 'a redemption never uses the invite', R, ["    if (inv) inv.uses += 1;\n", ""]),
  m('n6', 'a redemption uses the invite before it is refused', R, ["      inv = this.invites.get(token);\n      if (!inv ||", "      inv = this.invites.get(token);\n      if (inv) inv.uses += 1;\n      if (!inv ||"]),
  m('n7', 'a redemption uses the invite twice', R, ["    if (inv) inv.uses += 1;\n", "    if (inv) inv.uses += 2;\n"]),
  m('n8', 'an invite is used by a refused redemption of an identity that may not use its Companion', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (this.desiredSlots(ident.device).includes(name))", "    if (inv) inv.uses += 1;\n    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (this.desiredSlots(ident.device).includes(name))"]),
  m('n9', 'a repeat of an accepted redemption uses the invite again', R, ["    if (again) return this.answer(200, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);", "    if (again) { const i2 = b.source.kind === 'invite' ? this.invites.get(token) : null; if (i2) i2.uses += 1; return this.answer(200, user, 'channel', again.repeat.name, this.deviceWrites.get(again.repeat.writeId)); }\n    const ident = this.ident(user, b.identity_id);"]),
  m('n10', 'the invite says more uses than it was given', R, ["expires_at: new Date(Date.parse(NOW) + lifetime * 1000).toISOString().replace('.000Z', 'Z'), max_uses: maxUses }", "expires_at: new Date(Date.parse(NOW) + lifetime * 1000).toISOString().replace('.000Z', 'Z'), max_uses: maxUses + 1 }"]),
  m('n11', 'the invite is recorded with more uses than it says', R, ["expired: false, uses: 0, max_uses: maxUses }", "expired: false, uses: 0, max_uses: maxUses + 1 }"]),
  m('n12', 'a request may ask for more uses than the Backend allows', R, ["const maxUses = Math.min(ask.max_uses ?? cap, cap);", "const maxUses = ask.max_uses ?? cap;"]),
  m('n13', 'a request that asks for fewer uses is not heard', R, ["const maxUses = Math.min(ask.max_uses ?? cap, cap);", "const maxUses = cap;"]),
  m('n14', 'a request may ask for a longer life than the Backend allows', R, ["const lifetime = Math.min(ask.expires_in_s ?? limits.max_lifetime_s, limits.max_lifetime_s);", "const lifetime = ask.expires_in_s ?? limits.max_lifetime_s;"]),
  m('n15', 'a request that asks for a shorter life is not heard', R, ["const lifetime = Math.min(ask.expires_in_s ?? limits.max_lifetime_s, limits.max_lifetime_s);", "const lifetime = limits.max_lifetime_s;"]),
  m('n16', 'the Backend does not use its switch for the number of uses', R, ["const cap = Number(this.switches.invite_max_uses ?? limits.max_uses);", "const cap = Number(limits.max_uses);"]),
  m('n17', 'an invite is by default for more than one use', R, ["const cap = Number(this.switches.invite_max_uses ?? limits.max_uses);", "const cap = Number(this.switches.invite_max_uses ?? limits.max_uses + 1);"]),
  m('n18', 'a request for no uses is accepted', R, ["Number.isInteger(ask[k]) && ask[k] >= 1))) return err(422, 'invalid');", "Number.isInteger(ask[k]) && ask[k] >= 0))) return err(422, 'invalid');"]),
  m('n19', 'a fractional request is accepted', R, ["!(Number.isInteger(ask[k]) && ask[k] >= 1)", "!(typeof ask[k] === 'number' && ask[k] >= 1)"]),
  m('n20', 'a request with another member is accepted', R, ["if (!sameKeys(ask, ['expires_in_s', 'max_uses']) ||", "if ("]),
  m('n21', 'a request for more than 7 days is accepted', R, ["    if (ask.expires_in_s > INVITE_MAX_LIFETIME_S) return err(422, 'invalid');\n", ""]),
  m('n22', 'a request for 7 days less a second is refused', R, ["if (ask.expires_in_s > INVITE_MAX_LIFETIME_S)", "if (ask.expires_in_s >= INVITE_MAX_LIFETIME_S)"]),
  m('n23', 'the longest invite is another time than 7 days', R, ["export const INVITE_MAX_LIFETIME_S = 604800;", "export const INVITE_MAX_LIFETIME_S = 86400;"]),
  m('n24', 'a throttled session is not refused', R, ["    if (this.switches.invite_throttle === 'on') return throttled();\n", ""]),
  m('n25', 'a throttled answer carries no Retry-After', R, ["status: 429, headers: { 'retry-after': '30' },", "status: 429,"]),
  m('n26', 'a throttled answer is not retryable', R, ["request_id: 'req_synthetic_ref', retryable: true } });", "request_id: 'req_synthetic_ref', retryable: false } });"]),
  m('n27', 'a throttled answer is another code', R, ["body: { code: 'throttled', message: 'throttled (synthetic)'", "body: { code: 'rate_limited', message: 'throttled (synthetic)'"]),
  m('n28', 'a throttled session still mints the invite', R, ["    if (this.switches.invite_throttle === 'on') return throttled();\n", "    if (this.switches.invite_throttle === 'on') { this.invites.set('x', { channel: name, creator: user, expired: false, uses: 0, max_uses: 1 }); return throttled(); }\n"]),
  m('n30', 'the replay does not check a header an answer must carry', 'validate-reader-chat-send.mjs', ["want === 'present' ? got === undefined :", "want === 'present' ? false :"]),
  m('n31', 'the replay does not check a header an answer must not carry', 'validate-reader-chat-send.mjs', ["want === 'absent' ? got !== undefined :", "want === 'absent' ? false :"]),
  m('n32', 'the replay does not compare the value of a header', 'validate-reader-chat-send.mjs', [": got !== want) errors.push(", ": false) errors.push("]),
  m('n33', 'the validator does not ask for Retry-After', V, ["  if (!headersSeen.has('retry-after')) fail(", "  if (false) fail("]),
  m('n34', 'the validator does not ask for the switches', V, ["for (const sw of ['contact_channel_writes', 'invite_max_uses', 'invite_throttle']) if (!switchesUsed.has(sw))", "for (const sw of []) if (!switchesUsed.has(sw))"]),
  m('n35', 'the world gives an invite a different life', WORLDS, ['"max_lifetime_s": 86400,', '"max_lifetime_s": 3600,']),
  m('n36', 'the world gives an invite two uses', WORLDS, ['"max_uses": 1,\n        "note"', '"max_uses": 2,\n        "note"']),
  m('n37', 'the throttle is on from the start', WORLDS, ['"invite_throttle": "off"', '"invite_throttle": "on"']),
  m('n38', 'a request may ask for more than 7 days in the schema', API, ["expires_in_s: { type: integer, minimum: 1, maximum: 604800 }", "expires_in_s: { type: integer, minimum: 1 }"]),
  m('n39', 'a request may ask for no uses in the schema', API, ["maximum: 604800 }\n        max_uses: { type: integer, minimum: 1 }", "maximum: 604800 }\n        max_uses: { type: integer, minimum: 0 }"]),
  m('n40', 'an invite may say it has no use', API, ["        max_uses: { type: integer, minimum: 1 }\n\n    ChannelInviteRequest:", "        max_uses: { type: integer, minimum: 0 }\n\n    ChannelInviteRequest:"]),
  m('n41', 'the invite request may carry another member', API, ["      type: object\n      additionalProperties: false\n      properties:\n        expires_in_s:", "      type: object\n      properties:\n        expires_in_s:"]),
  m('n42', 'minting an invite does not declare 429', API, ["        '429': { $ref: '#/components/responses/Throttled' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /device-writes/{write_id}:", "        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /device-writes/{write_id}:"]),
  m('n43', 'minting an invite does not declare 422', API, ["        '422': { $ref: '#/components/responses/Invalid' }\n        '429': { $ref: '#/components/responses/Throttled' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /device-writes/{write_id}:", "        '429': { $ref: '#/components/responses/Throttled' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /device-writes/{write_id}:"]),
  m('n44', 'a contact name may be 33 bytes', R, ["const NAME_MAX = 32; // UTF-8 bytes", "const NAME_MAX = 33; // UTF-8 bytes"].map((x) => x.replace('const NAME','export const NAME')) ),
  m('n45', 'a label may be 65 bytes', R, ["export const LABEL_MAX = 64; // UTF-8 bytes", "export const LABEL_MAX = 65; // UTF-8 bytes"]),
  // the validator
  m('v1', 'the validator needs only one case', V, ["export const MIN_CASES = 40;", "export const MIN_CASES = 1;"]),
  m('v2', 'the validator does not ask for every refusal', V, ["for (const code of Object.keys(REFUSALS)) if (!codes.has(code))", "for (const code of []) if (!codes.has(code))"]),
  m('v3', 'the validator does not ask for the transport refusals', V, ["for (const code of ['csrf_failed', 'origin_rejected', 'unauthenticated', 'not_found', 'conflict', 'invalid', 'throttled']) if", "for (const code of []) if"]),
  m('v4', 'the validator does not ask for every operation', V, ["for (const op of NEW_OPERATIONS) if (!ops.has(op))", "for (const op of []) if (!ops.has(op))"]),
  m('v5', 'the validator does not ask that each write is refused for its token and origin', V, ["for (const op of WRITE_OPERATIONS) for (const mode of ['csrf:wrong', 'origin:foreign']) if", "for (const op of []) for (const mode of ['csrf:wrong', 'origin:foreign']) if"]),
  m('v6', 'the validator does not ask for every CSRF and origin mode', V, ["for (const mode of ['csrf:wrong', 'csrf:absent', 'origin:foreign']) if (!modes.has(mode))", "for (const mode of []) if (!modes.has(mode))"]),
  m('v7', 'the validator does not ask for every source', V, ["for (const k of ['contact', 'public_key', 'link', 'catalogue', 'key', 'invite']) if (!sources.has(k))", "for (const k of []) if (!sources.has(k))"]),
  m('v8', 'the validator does not ask for every way a device write stands', V, ["for (const st of ['queued', 'applied', 'failed']) if (!values.has(st))", "for (const st of []) if (!values.has(st))"]),
  m('v9', 'the validator does not ask for every failure', V, ["for (const f of FAILURES) if (!details.some(", "for (const f of []) if (!details.some("]),
  m('v10', 'the validator does not ask for every kind of device write', V, ["for (const k of ['contact_add', 'contact_remove', 'channel_add', 'channel_leave']) if (!values.has(k))", "for (const k of []) if (!values.has(k))"]),
  m('v11', 'the validator does not ask for every new member', V, ["for (const m of ['label', 'revision', 'favourite', 'can_share', 'hash', 'joined', 'slot', 'device_write', 'contact', 'channel', 'invite', 'channel_id', 'request:expected_revision', 'request:key', 'request:link', 'request:public_key', 'request:identity_id', 'request:source', 'max_uses', 'request:max_uses', 'request:expires_in_s']) {", "for (const m of []) {"]),
  m('v12', 'the validator does not ask for every action', V, ["for (const a of ['set-reachability', 'read-inventory', 'expire-device-writes', 'expire-invites', 'set-switch']) if (!actions.has(a))", "for (const a of []) if (!actions.has(a))"]),
  m('v13', 'the validator lets a case run in another world', V, ["if (c.world !== 'contact-channel-writes') { fail(`${c.id}: runs in ${c.world}, not contact-channel-writes`); continue; }", ""]),
  m('v14', 'the validator lets a request expect no status', V, ["if (s.request && !s.expect?.status) fail(", "if (false) fail("]),
  m('v15', 'the validator does not compare the version', V, ["if (`mecon-reader-api/${String(doc.info.version).split('.')[0]}` !== CONTRACT_VERSION) fail(", "if (false) fail("]),
  m('v16', 'the validator runs without the world', V, ["if (!world) { fail('worlds.json has no contact-channel-writes world'); return { checked, failures }; }", ""]),
  m('v17', 'the validator does not count the cases', V, ["  if (total < MIN_CASES) fail(", "  if (false) fail("]),
  m('v18', 'the validator drops what the replay found', V, ["      for (const e of errors) fail(e);", ""]),
  m('v19', 'the validator does not read the contact cases', V, ["export const GROUPS = ['contacts', 'channels'];", "export const GROUPS = ['channels'];"]),
  m('v20', 'the validator does not read the channel cases', V, ["export const GROUPS = ['contacts', 'channels'];", "export const GROUPS = ['contacts'];"]),
  m('v21', 'the validator does not use the writes reference', V, ["(w) => new WritesBackend(w), 'invariant');", "(w) => new ChatBackend(w), 'invariant');"]),
  // the published documents
  m('o1', 'a label may be longer than 64', API, ["          minLength: 1\n          maxLength: 64\n          description: |\n            Contact and channel writes. The caller's own label", "          minLength: 1\n          maxLength: 65\n          description: |\n            Contact and channel writes. The caller's own label"]),
  m('o2', 'a revision may be negative', API, ["        revision:\n          type: integer\n          minimum: 0", "        revision:\n          type: integer"]),
  m('o3', 'an update may change nothing', API, ["      additionalProperties: false\n      anyOf:\n        - required: [label]\n        - required: [favourite]\n", "      additionalProperties: false\n"]),
  m('o4', 'a public key may be any hex length', API, ["public_key: { type: string, pattern: '^[0-9a-f]{64}$' }", "public_key: { type: string, pattern: '^[0-9a-f]+$' }"]),
  m('o5', 'a channel key may be any length', API, ["              pattern: '^[0-9a-f]{32}$'\n              writeOnly: true", "              pattern: '^[0-9a-f]+$'\n              writeOnly: true"]),
  m('o6', 'a channel key is not write-only', API, ["              writeOnly: true\n", ""]),
  m('o7', 'a device write may be in any state', API, ["status: { type: string, enum: [queued, applied, failed] }", "status: { type: string }"]),
  m('o8', 'a slot may be 0', API, ["slot: { type: [integer, 'null'], minimum: 1 }", "slot: { type: [integer, 'null'], minimum: 0 }"]),
  m('o9', 'an expected revision may be negative', API, ["        expected_revision:\n          type: integer\n          minimum: 0", "        expected_revision:\n          type: integer"]),
  m('o10', 'an invite link may be anything', API, ["invite: { type: string, pattern: '^mecon-channel:v1\\?invite=[A-Za-z0-9_-]{22,128}$' }", "invite: { type: string }"]),
  m('o11', 'an invite may carry a key member', API, ["      required: [channel_id, invite, expires_at, max_uses]\n      additionalProperties: false", "      required: [channel_id, invite, expires_at, max_uses]"]),
  m('o12', 'removing a contact does not declare 409', API, ["        '404': { $ref: '#/components/responses/NotFound' }\n        '409': { $ref: '#/components/responses/Conflict' }\n        '422': { $ref: '#/components/responses/BadQuery' }\n        '429': { $ref: '#/components/responses/Throttled' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /channels:", "        '404': { $ref: '#/components/responses/NotFound' }\n        '422': { $ref: '#/components/responses/BadQuery' }\n        '429': { $ref: '#/components/responses/Throttled' }\n        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /channels:"]),
  m('o13', 'the capability is not in the session', API, ["            contact_channel_writes:\n              allOf:", "            contact_channel_writes_removed:\n              allOf:"]),
  m('o14', 'a contact add may omit its source', API, ["    ContactAdd:\n      type: object\n      required: [identity_id, source]", "    ContactAdd:\n      type: object\n      required: [identity_id]"]),
  m('o15', 'a device write may omit its detail', API, ["      required: [id, kind, identity_id, target, status, detail, slot, created_at, updated_at]", "      required: [id, kind, identity_id, target, status, slot, created_at, updated_at]"]),
  m('o16', 'the contact write may omit its device write', API, ["    ContactWrite:\n      type: object\n      required: [contact, device_write]", "    ContactWrite:\n      type: object\n      required: [contact]"]),
  m('o17', 'a channel catalogue entry may omit joined', API, ["      required: [id, name, visibility, joined]", "      required: [id, name, visibility]"]),
  m('o18', 'a channel catalogue entry may carry a key', API, ["    ChannelCatalogueEntry:\n      type: object\n      required: [id, name, visibility, joined]\n      additionalProperties: false", "    ChannelCatalogueEntry:\n      type: object\n      required: [id, name, visibility, joined]"]),
  m('o19', 'the new contact members are required', API, ["      required: [id, display_name, public_key_prefix, last_heard_at]\n      properties:\n        id: { $ref: '#/components/schemas/OpaqueId' }\n        display_name: { type: string }\n        public_key_prefix: { type: string, pattern: '^[0-9a-f]{2,16}$' }\n        kind: { type: string, enum: [companion, repeater, room_server, unknown] }", "      required: [id, display_name, public_key_prefix, last_heard_at, label]\n      properties:\n        id: { $ref: '#/components/schemas/OpaqueId' }\n        display_name: { type: string }\n        public_key_prefix: { type: string, pattern: '^[0-9a-f]{2,16}$' }\n        kind: { type: string, enum: [companion, repeater, room_server, unknown] }"]),
  m('o20', 'the capability becomes required', API, ["          required: [devices, messaging, send, events, observations]\n          additionalProperties: { $ref: '#/components/schemas/CapabilityState' }\n          properties:\n            devices: { $ref: '#/components/schemas/CapabilityState' }", "          required: [devices, messaging, send, events, observations, contact_channel_writes]\n          additionalProperties: { $ref: '#/components/schemas/CapabilityState' }\n          properties:\n            devices: { $ref: '#/components/schemas/CapabilityState' }"]),
  m('o21', 'the document names another major version', API, ["  version: 1.0.0-", "  version: 0.9.0-"]),
  m('o22', 'the reader-core copy of a contact lacks the label', CORE, ["        label:\n          type: [string, 'null']\n          minLength: 1\n          maxLength: 64\n          description: |", "        label_removed:\n          type: [string, 'null']\n          minLength: 1\n          maxLength: 64\n          description: |"]),
  m('o23', 'the reader-core copy of a channel lacks can_share', CORE, ["        can_share:\n          type: boolean", "        can_share_removed:\n          type: boolean"]),
  m('o24', 'the reader-core copy keeps the old version', CORE, ["  version: 1.0.0-draft.20", "  version: 1.0.0-draft.19"]),
  m('o25', 'the error codes do not list the new refusals', API, ["invalid_link, already_held, already_member, not_held, not_member, revision_conflict, channel_not_shareable, public_channel_fixed, push_endpoint_rejected,", "invalid_link, push_endpoint_rejected,"]),
  m('o26', 'the leave query may omit the identity', API, ["        - name: channel_id\n          in: path\n          required: true\n          schema: { $ref: '#/components/schemas/OpaqueId' }\n        - name: identity_id\n          in: query\n          required: true", "        - name: channel_id\n          in: path\n          required: true\n          schema: { $ref: '#/components/schemas/OpaqueId' }\n        - name: identity_id\n          in: query\n          required: false"]),
  m('d38', 'a write to a Companion whose inventory was never read is applied (draft 21)', R, ["if (this.online.get(w.device) && this.inventoryRead(w.device)) this.apply(w); else {", "if (this.online.get(w.device)) this.apply(w); else {"]),
  m('d39', 'a Companion coming online applies its writes though its inventory was never read', R, ["    if (!this.online.get(device) || !this.inventoryRead(device)) return;\n", "    if (!this.online.get(device)) return;\n"]),
  m('d40', 'reading an offline Companion applies its writes', R, ["    if (!this.online.get(device) || !this.inventoryRead(device)) return;\n", "    if (!this.inventoryRead(device)) return;\n"]),
  m('d41', 'reading the inventory does not apply the waiting writes', R, ["      this.world.devices[args.device].inventory_read = true;\n      this.drain(args.device);\n", "      this.world.devices[args.device].inventory_read = true;\n"]),
  m('d42', 'reading the inventory does not mark it read', R, ["      this.world.devices[args.device].inventory_read = true;\n", ""]),
  m('v30', 'the replayer does not check a prefix_of expectation', 'validate-reader-chat-send.mjs', ["for (const [p, whole] of Object.entries(e.prefix_of ?? {}))", "for (const [p, whole] of Object.entries({}))"]),
  m('v31', 'the replayer takes any string as a prefix', 'validate-reader-chat-send.mjs', ["got.length === 0 || !whole.startsWith(got)", "got.length === 0"]),
  // the world
  // the title of a contact conversation (draft 23)
  m('t1', 'the title of a contact conversation ignores the caller\'s label', R, ["return this.overlay.get(`${user}|${c.targetName}`)?.label ?? contact.display_name;", "return contact.display_name;"]),
  m('t2', 'the title of a contact conversation stays the Backend\'s fallback, the key prefix', R, ["if (!this.visibleContact(user, c.targetName)) return contact.public_key_prefix;", "if (true) return contact.public_key_prefix;"]),
  m('t3', 'the title takes the label of another user', R, ["return this.overlay.get(`${user}|${c.targetName}`)?.label ?? contact.display_name;", "return (this.overlay.get(`${user}|${c.targetName}`) ?? this.overlay.get(`alice|${c.targetName}`))?.label ?? contact.display_name;"]),
  m('t4', 'a conversation read by id keeps the contact\'s display_name as its title', R, ["return ok(200, this.listConversations(user).body.items.find((i) => i.id === c.id));", "return ok(200, { ...this.listConversations(user).body.items.find((i) => i.id === c.id), title: this.world.contacts[c.targetName]?.display_name ?? c.targetName });"]),
  m('t5', 'the world gives Carol no conversation with Bob', WORLDS, ['"peer": "bob",\n          "direction": "inbound",\n          "text": "hello carol from bob (synthetic)",', '"peer": "erin",\n          "direction": "inbound",\n          "text": "hello carol from bob (synthetic)",']),
  m('w1', 'the second Companion has room for three contacts', WORLDS, ['"contact_capacity": 2,', '"contact_capacity": 3,']),
  m('w2', 'the second Companion has room for three channels', WORLDS, ['"channel_capacity": 2,', '"channel_capacity": 3,']),
  m('w3', 'Fay is not heard by the north fleet', WORLDS, ['"heard_by_fleets": [\n            "north"\n          ]', '"heard_by_fleets": [\n            "south"\n          ]']),
  m('w4', 'Alice may share Desk', WORLDS, ['"secret": "1b2c3d4e5f60718293a4b5c6d7e8f90a",\n          "sharers": []', '"secret": "1b2c3d4e5f60718293a4b5c6d7e8f90a",\n          "sharers": ["alice"]']),
  m('w5', 'Alice may not share Ops', WORLDS, ['"secret": "0a1b2c3d4e5f60718293a4b5c6d7e8f9",\n          "sharers": [\n            "alice"\n          ]', '"secret": "0a1b2c3d4e5f60718293a4b5c6d7e8f9",\n          "sharers": []']),
  m('w6', 'the first Companion has room for one contact', WORLDS, ['"contact_capacity": 8,\n          "channel_capacity": 8,\n          "slots": [\n            "public",\n            "north_ops",', '"contact_capacity": 1,\n          "channel_capacity": 8,\n          "slots": [\n            "public",\n            "north_ops",']),
  m('w7', 'Social is in the south catalogue, not the north one', WORLDS, ['"fleets": [\n            "north"\n          ],\n          "secret": "2c3d4e5f60718293a4b5c6d7e8f90a1b",', '"fleets": [\n            "south"\n          ],\n          "secret": "2c3d4e5f60718293a4b5c6d7e8f90a1b",']),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-writes.mjs', 'reader-writes-check.test.mjs', 'reader-chat-send-reference.mjs', 'validate-reader-chat-send.mjs', 'validate-reader-cases.mjs', 'validate-reader-core.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-writes-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rw-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
for (const mu of MUTANTS) {
  let text = readFileSync(join(ROOT, mu.file), 'utf8');
  for (const [from, to] of mu.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${mu.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(0); }

console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  for (const d of copies) rmSync(d, { recursive: true, force: true });
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(SELECTED.length);
const queue = SELECTED.map((mu, k) => [mu, k]);
const worker = async (dir) => {
  while (queue.length) {
    const [mu, k] = queue.shift();
    const path = join(dir, mu.file);
    const backup = readFileSync(join(ROOT, mu.file), 'utf8');
    let text = backup;
    for (const [from, to] of mu.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${mu.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${mu.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests.mutant(dir);
    writeFileSync(path, backup);
    let line = `${mu.id}: ${mu.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(mu.id); line += '  SURVIVED'; }
    else { inconclusive.push(mu.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
    lines[k] = line;
  }
};
try {
  await Promise.all(copies.map(worker));
} finally {
  for (const d of copies) rmSync(d, { recursive: true, force: true });
}
console.log(lines.join('\n'));
const after = await runTests(ROOT);
console.log(`${killed} of ${SELECTED.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === SELECTED.length && after.status === 0 ? 0 : 1);
