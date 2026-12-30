#!/usr/bin/env node
/**
 * Mutation check for the safety rules of the Reader API contact and channel writes, in the reference Backend
 * (reader-writes-reference.mjs): the CSRF and origin checks, one device write per key and only to the caller's own
 * Companion, no contact or channel the caller cannot see, the limits of an invite, and no key in an answer or a log.
 * The other rules have no mutant here: contract mutation runs only for what is guarded.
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
const API = 'reader-api/v1/openapi.yaml';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the link and invite formats, the channel hash
  m('l5', 'a channel key may be upper case', R, ["const HEX32 = /^[0-9a-f]{32}$/;", "const HEX32 = /^[0-9a-fA-F]{32}$/;"]),
  // gating, session, csrf and origin
  m('g4', 'a wrong or absent CSRF token is not refused', R, ["['wrong', 'absent'].includes(req.csrf)", "['nothing'].includes(req.csrf)"]),
  m('g5', 'an absent CSRF token is accepted', R, ["['wrong', 'absent'].includes(req.csrf)", "['wrong'].includes(req.csrf)"]),
  m('g6', 'a foreign origin is accepted', R, ["req.origin === 'foreign') res = err(403, 'origin_rejected');", "req.origin === 'nothing') res = err(403, 'origin_rejected');"]),
  m('g8', 'the invite operation is not a write', R, ["'addChannel', 'leaveChannel', 'createChannelInvite'];", "'addChannel', 'leaveChannel'];"]),
  m('g11', 'a submitted key is not remembered as a secret', R, ["if (b.source.kind === 'key') this.secrets.add(b.source.key);", ""]),
  m('g14', 'a contact the observers of another fleet heard is visible', R, ["c.heard_by_fleets?.includes(f) || this.isPeer", "c.heard_by_fleets?.length > 0 || this.isPeer"]),
  m('g17', 'the peer of another user\'s conversation is listed', R, ["(v) => v.user === user && v.kind === 'contact' && v.targetName === name", "(v) => v.kind === 'contact' && v.targetName === name"]),
  // idempotency
  m('k1', 'the same key with another request is accepted as a repeat', R, ["return held.digest === digest(fingerprint) ? { repeat: held } : { fail: err(409, 'conflict') };", "return { repeat: held };"]),
  m('k2', 'a key is shared by every user', R, ["const held = this.keys.get(`${user}|${op}|${req.headers['Idempotency-Key']}`);", "const held = this.keys.get(`${op}|${req.headers['Idempotency-Key']}`);"], ),
  m('k8', 'a repeat creates a second device write', R, ["if (again) return this.answer(200, user, 'contact', again.repeat.name, this.deviceWrites.get(again.repeat.writeId));\n    const ident = this.ident(user, b.identity_id);", "if (again) return this.answer(200, user, 'contact', again.repeat.name, this.newWrite(user, 'contact_add', this.ident(user, b.identity_id), again.repeat.name));\n    const ident = this.ident(user, b.identity_id);"]),
  // adding a contact
  m('a10', 'a contact the caller cannot see is added', R, ["name = this.nameOf(b.source.contact_id);\n      if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');", "name = this.nameOf(b.source.contact_id);\n      if (!name) return err(404, 'not_found');"]),
  m('a11', 'a key is resolved to a contact the caller cannot see', R, ["this.world.contacts[n].public_key === key && this.visibleContact(user, n));", "this.world.contacts[n].public_key === key);"]),
  m('a16', 'an identity that may not use its Companion adds a contact', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');", "    if (this.desiredContacts(ident.device).has(name)) return err(409, 'already_held');"]),
  m('a20', 'an identity of another user is resolved', R, ["ident(user, id) { return this.identitiesOf(user).find(", "ident(user, id) { return Object.keys(this.world.identities).map((n) => ({ name: n, ...this.world.identities[n] })).find("]),
  // the Companion and its device writes
  m('d1', 'a write is sent to the first Companion of the user', R, ["const w = { id: this.mint('dwr'), user, kind, identity: ident.name, device: ident.device,", "const w = { id: this.mint('dwr'), user, kind, identity: ident.name, device: this.devicesOf(user)[0],"]),
  m('d24', 'a Companion that returns applies another Companion\'s writes', R, ["const mine = this.queue.filter((w) => w.device === device);", "const mine = this.queue.slice();"]),
  m('d26', 'an expired write is applied', R, ["for (const w of this.queue) { w.status = 'failed'; w.detail = `queue_expired:", "for (const w of this.queue) { w.status = 'applied'; w.detail = `queue_expired:"]),
  // updating a contact
  m('u8', 'a contact the caller cannot see can be labelled', R, ["const name = this.nameOf(req.path.contact_id);\n    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');\n    const label", "const name = this.nameOf(req.path.contact_id);\n    if (!name) return err(404, 'not_found');\n    const label"]),
  m('u14', 'labels are shared by every user', R, ["    const key = `${user}|${name}`;\n    const was", "    const key = `x|${name}`;\n    const was"]),
  // removing a contact
  m('r2', 'an identity that may not use its Companion removes a contact', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (!this.desiredContacts(ident.device).has(name)) return err(409, 'not_held');", "    if (!this.desiredContacts(ident.device).has(name)) return err(409, 'not_held');"]),
  m('r3', 'a contact the caller cannot see is removed', R, ["    const name = this.nameOf(req.path.contact_id);\n    if (!name || !this.visibleContact(user, name)) return err(404, 'not_found');\n    const denied", "    const name = this.nameOf(req.path.contact_id);\n    if (!name) return err(404, 'not_found');\n    const denied"]),
  // channels
  m('h9', 'the catalogue carries the key', R, ["hash: c.secret ? channelHash(c.secret) : null };", "hash: c.secret ? channelHash(c.secret) : null, key: c.secret };"]),
  m('h10', 'a channel outside the catalogue is joined', R, ["      if (!name || !this.inCatalogue(user, name)) return err(404, 'not_found');", "      if (!name) return err(404, 'not_found');"]),
  m('h11', 'an expired invite is redeemed', R, ["if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');", "if (!inv || inv.uses >= inv.max_uses) return err(404, 'not_found');"]),
  m('h12', 'an invite that was never issued is redeemed', R, ["      if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');\n      name = inv.channel;", "      name = inv?.channel ?? 'north_ops';"]),
  m('h14', 'a key of a channel the caller cannot see is resolved to it', R, ["(this.world.channels[n].made_by === user || this.visibleChannel(user, n)));", "true);"]),
  m('h18', 'an identity that may not use its Companion joins a channel', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    if (this.desiredSlots(ident.device).includes(name))", "    if (this.desiredSlots(ident.device).includes(name))"]),
  m('h23', 'a channel the caller cannot see is left', R, ["    if (!name || !this.visibleChannel(user, name)) return err(404, 'not_found');\n    const denied = this.usable(ident);\n    if (denied) return denied;\n    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)", "    if (!name) return err(404, 'not_found');\n    const denied = this.usable(ident);\n    if (denied) return denied;\n    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)"]),
  m('h24', 'an identity that may not use its Companion leaves a channel', R, ["    const denied = this.usable(ident);\n    if (denied) return denied;\n    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)", "    const slots = this.desiredSlots(ident.device);\n    if (slots.indexOf(name) === 0)"]),
  m('h29', 'a channel can be shared by any reader', R, ["    if (!this.world.channels[name].sharers.includes(user)) return err(403, 'channel_not_shareable');\n", ""]),
  m('h30', 'a channel can be shared by someone who cannot see it', R, ["    if (!name || !this.visibleChannel(user, name)) return err(404, 'not_found');\n    if (!this.world.channels[name].sharers", "    if (!name) return err(404, 'not_found');\n    if (!this.world.channels[name].sharers"]),
  m('h31', 'an invite carries the key', R, ["invite: `${CHANNEL_LINK_PREFIX}${token}`,", "invite: `${CHANNEL_LINK_PREFIX}${token}${this.world.channels[name].secret ?? ''}`,"]),
  m('h32', 'every invite has the same token', R, ["const token = createHash('sha256').update(`invite ${this.mint('inv')}`).digest('base64url');", "const token = 'inv_constant_token_of_22_or_more';"]),
  m('h37', 'a device write of another user is readable', R, ["if (!w || w.user !== user) return err(404, 'not_found');", "if (!w) return err(404, 'not_found');"]),
  m('h38', 'a channel is visible to the whole fleet that may join it', R, ["return c && this.devicesOf(user).some((d) => this.carries(d, name)) ? c : null;", "return c && (c.fleets.includes(this.fleetOf(user)) || this.devicesOf(user).some((d) => this.carries(d, name))) ? c : null;"]),
  // the invariants
  m('i1', 'the replay does not look for a key in an answer or the log', R, ["...this.leaks(), ...this.deviceInvariants()", "...this.deviceInvariants()"]),
  m('i2', 'the replay does not check the Companions', R, ["...this.leaks(), ...this.deviceInvariants(), ...this.routingErrors()", "...this.leaks(), ...this.routingErrors()"]),
  m('i3', 'the replay does not check where a write was sent', R, ["...this.leaks(), ...this.deviceInvariants(), ...this.routingErrors()", "...this.leaks(), ...this.deviceInvariants()"]),
  m('i10', 'a write may go to another Companion than its identity\'s', R, ["if (w.device !== ident.device) out.push(", "if (false) out.push("]),
  m('i11', 'a write may be made as an identity of another user', R, ["if (!this.user(w.user).identities.includes(w.identity)) out.push(", "if (false) out.push("]),
  m('i12', 'a key in the log is not a leak', R, ["    if (logs.includes(s)) out.push('a key appears in the log');\n", ""]),
  m('i13', 'a key in an answer is not a leak', R, ["      if (this.sent.some((t) => t.includes(s))) out.push(`a key appears in an answer`);\n", ""]),
  m('i14', 'the keys of the world are not watched', R, ["this.secrets = new Set(Object.values(this.world.channels).map((c) => c.secret).filter(Boolean));", "this.secrets = new Set();"]),
  // invite limits, uses, throttle, bytes
  m('n2', 'an invite is not limited in the number of uses', R, ["if (!inv || inv.expired || inv.uses >= inv.max_uses) return err(404, 'not_found');", "if (!inv || inv.expired) return err(404, 'not_found');"]),
  m('n3', 'an invite is exhausted one use too late', R, ["inv.uses >= inv.max_uses)", "inv.uses > inv.max_uses)"]),
  m('n5', 'a redemption never uses the invite', R, ["    if (inv) inv.uses += 1;\n", ""]),
  m('n12', 'a request may ask for more uses than the Backend allows', R, ["const maxUses = Math.min(ask.max_uses ?? cap, cap);", "const maxUses = ask.max_uses ?? cap;"]),
  m('n14', 'a request may ask for a longer life than the Backend allows', R, ["const lifetime = Math.min(ask.expires_in_s ?? limits.max_lifetime_s, limits.max_lifetime_s);", "const lifetime = ask.expires_in_s ?? limits.max_lifetime_s;"]),
  m('n24', 'a throttled session is not refused', R, ["    if (this.switches.invite_throttle === 'on') return throttled();\n", ""]),
  m('n28', 'a throttled session still mints the invite', R, ["    if (this.switches.invite_throttle === 'on') return throttled();\n", "    if (this.switches.invite_throttle === 'on') { this.invites.set('x', { channel: name, creator: user, expired: false, uses: 0, max_uses: 1 }); return throttled(); }\n"]),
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
