#!/usr/bin/env node
/**
 * Mutation check for the Reader API device assignment offers: the reference Backend (reader-offers-reference.mjs), the
 * validator that executes the cases (validate-reader-offers.mjs), the published OpenAPI document, the world and the
 * cases. A check that nothing catches when broken proves nothing, so each rule is broken once.
 * Run from contracts/:   node scripts/mutation-reader-offers.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-offers-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'reader-offers-reference.mjs';
const V = 'validate-reader-offers.mjs';
const API = 'reader-api/v1/openapi.yaml';
const WORLDS = 'reader-api/v1/cases/worlds.json';
const CASES = 'reader-api/v1/cases/offers.json';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // offer-own
  m('a1', "another account's offer can be accepted", R, ["find((o) => o.to === user && this.idOf(o.name, 'aoff') === id)", "find((o) => this.idOf(o.name, 'aoff') === id)"]),
  m('a2', "another account's offers are listed", R, ["filter((o) => o.to === user && o.state === 'pending')", "filter((o) => o.state === 'pending')"]),
  m('a3', 'an answered or ended offer is listed', R, ["filter((o) => o.to === user && o.state === 'pending')", 'filter((o) => o.to === user)']),
  m('a4', 'the list is oldest first', R, ['.sort((x, y) => y.created_at.localeCompare(x.created_at))', '']),
  m('a5', "another account's offer is 403, not 404", R, ["    if (!o) return err(404, 'not_found');", "    if (!o) return [...this.offers.values()].some((x) => this.idOf(x.name, 'aoff') === offerId) ? err(403, 'forbidden') : err(404, 'not_found');"]),
  // offer-authority
  m('b1', "the offerer's authority is not checked at the accept", R, ["      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');\n", '']),
  m('b2', 'a lost authority is answered 403 forbidden', R, ["return err(409, 'offer_authority_lost');", "return err(403, 'forbidden');"]),
  m('b3', "the authority checked is the caller's", R, ["if (!this.holdsAssign(o.by, o.device)) return", 'if (!this.holdsAssign(user, o.device)) return']),
  m('b4', 'a refused accept still assigns the device', R, ["      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');", "      if (!this.holdsAssign(o.by, o.device)) { this.assignee.set(o.device, user); return err(409, 'offer_authority_lost'); }"]),
  m('b5', 'a refused accept ends the offer', R, ["      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');", "      if (!this.holdsAssign(o.by, o.device)) { this.record(o, 'withdrawn'); return err(409, 'offer_authority_lost'); }"]),
  m('b6', "a decline needs the offerer's authority", R, ['    this.record(o, outcome);\n', "    if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');\n    this.record(o, outcome);\n"]),
  m('b7', 'losing the right changes nothing', R, ["if (name === 'lose-assign-right') { this.owns.get(args.user)?.delete(args.fleet); return; }", "if (name === 'lose-assign-right') return;"]),
  m('b8', 'losing any fleet loses every right', R, ["this.owns.get(args.user)?.delete(args.fleet); return; }", 'this.owns.get(args.user)?.clear(); return; }']),
  // offer-idempotent
  m('i1', 'a replay is answered anew', R, ["    if (held) return held.operation === req.operation && held.offerId === offerId ? structuredClone(held.res) : err(409, 'conflict');\n", '']),
  m('i2', 'the key with another operation replays the first answer', R, ['held.operation === req.operation && held.offerId === offerId ?', 'held.offerId === offerId ?']),
  m('i3', 'the key with another offer replays the first answer', R, ['held.operation === req.operation && held.offerId === offerId ?', 'held.operation === req.operation ?']),
  m('i4', 'keys are not scoped to the caller', R, ['this.keys.get(`${user}|${key}`)', 'this.keys.get(key)'], ['this.keys.set(`${user}|${key}`,', 'this.keys.set(key,']),
  m('i5', 'a refusal records its key', R, ["      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');", "      if (!this.holdsAssign(o.by, o.device)) { this.keys.set(`${user}|${key}`, { operation: req.operation, offerId, res: err(409, 'offer_authority_lost') }); return err(409, 'offer_authority_lost'); }"]),
  m('i6', 'a missing key is accepted', R, ["    if (!id128(key)) return err(422, 'invalid');\n", '']),
  m('i7', 'a key conflict is answered offer_answered', R, [": err(409, 'conflict');", ": err(409, 'offer_answered');"]),
  // offer-effect
  m('e1', 'an accept does not assign the device', R, ['      this.assignee.set(o.device, user);\n', '']),
  m('e2', 'every device is listed', R, ['Object.keys(this.world.devices).filter((d) => this.assignee.get(d) === user)', 'Object.keys(this.world.devices)']),
  m('e3', 'an identity follows the starting assignment, not the accept', R, ['filter(([, i]) => i.device && this.assignee.get(i.device) === user)', 'filter(([, i]) => i.device && this.initial.get(i.device) === user)']),
  m('e5', 'the offer names the device by another id than GET /devices', R, ["device: { id: this.idOf(o.device, 'dev'),", "device: { id: this.idOf(`${o.device}-offer`, 'dev'),"]),
  m('e6', 'a decline assigns the device', R, ["    if (outcome === 'accepted') {", "    if (outcome === 'declined') this.assignee.set(o.device, user);\n    if (outcome === 'accepted') {"]),
  // offer-closed
  m('c1', 'an expired offer is answered offer_answered', R, ["    if (o.state === 'expired') return err(409, 'offer_expired');\n", '']),
  m('c2', 'a withdrawn offer is answered offer_answered', R, ["    if (o.state === 'withdrawn') return err(409, 'offer_withdrawn');\n", '']),
  m('c3', 'an answered offer can be answered again', R, ["    if (o.state === 'accepted' || o.state === 'declined') return err(409, 'offer_answered');\n", '']),
  m('c4', 'an expiry also ends answered offers', R, ["for (const o of this.offers.values()) if (o.state === 'pending') this.record(o, 'expired');", "for (const o of this.offers.values()) this.record(o, 'expired');"]),
  m('c5', 'a withdrawal also ends an answered offer', R, ["      if (o.state === 'pending') this.record(o, 'withdrawn');\n", "      this.record(o, 'withdrawn');\n"]),
  m('c6', 'an expiry changes nothing', R, ["if (name === 'expire-offers') { for (const o of this.offers.values()) if (o.state === 'pending') this.record(o, 'expired'); return; }", "if (name === 'expire-offers') return;"]),
  // offer-capability, CSRF and origin
  m('k1', 'with the offers off the operations are still served', R, ["    else if (!this.on()) res = err(404, 'not_found');\n", '']),
  m('k2', 'the session never advertises the offers', R, ["caps.assignment_offers = this.on() ? 'available' : 'unavailable';", "caps.assignment_offers = 'unavailable';"]),
  m('k3', 'a draft 15 Backend advertises the offers', R, ["    if (this.served) caps.assignment_offers =", '    caps.assignment_offers =']),
  m('k4', 'a write needs no CSRF token', R, ["    else if (OFFER_WRITE_OPERATIONS.includes(req.operation) && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');\n", '']),
  m('k5', 'a write from a foreign origin is accepted', R, ["    else if (OFFER_WRITE_OPERATIONS.includes(req.operation) && req.origin === 'foreign') res = err(403, 'origin_rejected');\n", '']),
  m('k6', 'the list needs a CSRF token', R, ["export const OFFER_WRITE_OPERATIONS = ['acceptAssignmentOffer', 'declineAssignmentOffer'];", "export const OFFER_WRITE_OPERATIONS = ['listAssignmentOffers', 'acceptAssignmentOffer', 'declineAssignmentOffer'];"]),
  m('k7', 'a decline needs no CSRF token', R, ["export const OFFER_WRITE_OPERATIONS = ['acceptAssignmentOffer', 'declineAssignmentOffer'];", "export const OFFER_WRITE_OPERATIONS = ['acceptAssignmentOffer'];"]),
  // what an offer carries
  m('o1', 'the offer names the offerer by email', R, ['offered_by: { display_name: this.world.users[o.by].display_name || NEUTRAL_OFFERER }', 'offered_by: { display_name: this.world.users[o.by].email }']),
  m('o2', 'the offer carries the offerer email beside the name', R, ['offered_by: { display_name: this.world.users[o.by].display_name || NEUTRAL_OFFERER }', 'offered_by: { display_name: this.world.users[o.by].display_name || NEUTRAL_OFFERER, email: this.world.users[o.by].email }']),
  m('o3', 'a nameless offerer is named by the local part of the email', R, ['display_name || NEUTRAL_OFFERER }', "display_name || this.world.users[o.by].email.split('@')[0] }"]),
  // the invariants
  m('v1', 'the invariant lets an assignment change without an accepted offer', R, ["for (const [d, u] of this.assignee) if (expected.get(d) !== u) out.push(", 'for (const [d, u] of this.assignee) if (false) out.push(']),
  m('v2', 'the invariant lets an accept without authority pass', R, ["      if (!right) out.push(`the offer ${name} was accepted after its offerer lost device.assign`);\n", '']),
  m('v3', 'the invariant lets a final state change', R, ["if (firstFinal >= 0 && h.slice(firstFinal).some((s) => s !== h[firstFinal])) out.push(", 'if (false) out.push(']),
  m('v4', 'the invariant lets an email through', R, ["if (body.includes(u.email)) out.push('an answer carries an email address');", '']),
  // the validator
  m('w1', 'the validator ignores the replay errors', V, ['    for (const e of errors) fail(e);\n', '']),
  m('w2', 'the validator does not require each offer refusal', V, ["for (const code of [...Object.keys(OFFER_REFUSALS), 'conflict',", "for (const code of ['conflict',"]),
  m('w3', 'the validator does not require each action', V, ["for (const a of ['advance-clock', 'expire-offers', 'withdraw-offer', 'lose-assign-right', 'leave-fleet', 'set-update', 'set-switch'])", "for (const a of ['advance-clock', 'expire-offers', 'lose-assign-right', 'leave-fleet', 'set-update', 'set-switch'])"]),
  m('w10', 'the validator does not require the clock action', V, ["for (const a of ['advance-clock', 'expire-offers',", "for (const a of ['expire-offers',"]),
  m('w11', 'the validator accepts a world with two pending offers for one device', V, ["if (new Set(offered).size !== offered.length) fail(", 'if (false) fail(']),
  m('w4', 'the validator does not require the write refusals', V, ["for (const mode of ['csrf:wrong', 'origin:foreign'])", 'for (const mode of [])']),
  m('w5', 'the validator does not require the switch', V, ["if (!switchesUsed.has('assignment_offers')) fail(", 'if (false) fail(']),
  m('w6', 'the validator lets an accept go without reading the devices', V, ["if (firstAccept >= 0 && !c.steps.slice(firstAccept + 1).some((s) => s.request?.operation === 'listDevices')) fail(", 'if (false) fail(']),
  m('w7', 'the validator lets a refused accept go without reading the devices', V, ["if (refusedAccept >= 0 && !c.steps.slice(refusedAccept + 1).some((s) => s.request?.operation === 'listDevices')) fail(", 'if (false) fail(']),
  m('w8', 'the validator ignores the version of the case file', V, ['if (data.contract !== CONTRACT_VERSION) fail(', 'if (false) fail(']),
  m('w9', 'the validator accepts a world offer to nobody', V, ['if (!world.users[o.to] || !world.users[o.by] || !world.devices[o.device]) fail(', 'if (false) fail(']),
  // the published document
  m('d1', 'the document version is not the one the cases name', API, ['version: 1.0.0-draft.30', 'version: 1.0.0-draft.31']),
  m('d2', 'the offerer may carry more than a display name', API, ['        offered_by:\n          type: object\n          required: [display_name]\n          additionalProperties: false\n', '        offered_by:\n          type: object\n          required: [display_name]\n']),
  m('d3', 'an offer may carry any member', API, ['      required: [id, device, offered_by, created_at, expires_at, state]\n      additionalProperties: false\n', '      required: [id, device, offered_by, created_at, expires_at, state]\n']),
  m('d4', 'an offer may be in an unknown state', API, ['      enum: [pending, accepted, declined, withdrawn, expired]', '      enum: [pending, accepted, declined, withdrawn, expired, unknown]']),
  m('d5', 'an accept takes no CSRF token', API, ["           on the device.\n      parameters:\n        - $ref: '#/components/parameters/Csrf'\n", '           on the device.\n      parameters:\n']),
  m('d6', 'the capability is required of every session', API, ['          required: [devices, messaging, send, events, observations]', '          required: [devices, messaging, send, events, observations, assignment_offers]']),
  m('d7', 'an offer need not say when it expires', API, ['      required: [id, device, offered_by, created_at, expires_at, state]', '      required: [id, device, offered_by, created_at, state]']),
  // the world and the cases
  m('n1', "the identity is linked to Pia's second Companion", WORLDS, ['"public_key_prefix": "d4d4d4d4",\n          "device": "north_companion_1"', '"public_key_prefix": "d4d4d4d4",\n          "device": "north_companion_2"']),
  m('n2', 'the authority case never takes the right away', CASES, ['{"action": "lose-assign-right", "args": {"user": "olga", "fleet": "north"}}, {"as": "pia", "request": {"operation": "acceptAssignmentOffer", "path": {"offer_id": "${one}"}', '{"as": "pia", "request": {"operation": "acceptAssignmentOffer", "path": {"offer_id": "${one}"}']),
  // expiry by the clock
  m('t1', 'an offer is still open at exactly its expires_at', R, ["this.now >= o.expires_at) this.record(o, 'expired');", "this.now > o.expires_at) this.record(o, 'expired');"]),
  m('t2', 'the clock is never consulted, only a sweep', R, ['    this.settle();\n    if (!read', '    if (!read']),
  m('t3', 'the clock does not move', R, ['      this.now = args.to; // no sweep', '      void args.to; // no sweep']),
  // offer-held
  m('h1', 'an accept of a device another account holds takes it', R, ["      if (holder !== null && holder !== user) return err(409, 'device_assigned');\n", '']),
  m('h2', 'a held device is answered offer_withdrawn', R, ["return err(409, 'device_assigned');", "return err(409, 'offer_withdrawn');"]),
  m('h3', 'a held device ends the offer', R, ["      if (holder !== null && holder !== user) return err(409, 'device_assigned');", "      if (holder !== null && holder !== user) { this.record(o, 'withdrawn'); return err(409, 'device_assigned'); }"]),
  m('h4', 'the invariant lets an accept take a held device', R, ["      if (holder !== null && holder !== this.offers.get(name).to) out.push(", '      if (false) out.push(']),
  // offer-recheck
  m('q1', 'an account outside the fleet can accept', R, ["      if (!this.inFleet(user, o.device)) return err(409, 'user_not_in_fleet');\n", '']),
  m('q2', 'a sixth device can be accepted', R, ["      if (holder === null && this.held(user) >= DEVICE_LIMIT) return err(409, 'assignment_limit');\n", '']),
  m('q3', 'a device with an open update can be accepted', R, ["      if (this.updating.has(o.device)) return err(409, 'device_busy');\n", '']),
  m('q4', 'the limit is one device lower', R, ['this.held(user) >= DEVICE_LIMIT)', 'this.held(user) >= DEVICE_LIMIT - 1)']),
  m('q5', 'the limit counts a device the caller already holds again', R, ['if (holder === null && this.held(user) >= DEVICE_LIMIT)', 'if (this.held(user) + (holder === null ? 0 : 1) >= DEVICE_LIMIT)']),
  m('q6', 'the limit is checked before the fleet', R, ["      if (!this.inFleet(user, o.device)) return err(409, 'user_not_in_fleet');\n", "      if (holder === null && this.held(user) >= DEVICE_LIMIT) return err(409, 'assignment_limit');\n      if (!this.inFleet(user, o.device)) return err(409, 'user_not_in_fleet');\n"]),
  m('q7', 'the update is checked before the limit', R, ["      if (holder === null && this.held(user) >= DEVICE_LIMIT) return", "      if (this.updating.has(o.device)) return err(409, 'device_busy');\n      if (holder === null && this.held(user) >= DEVICE_LIMIT) return"]),
  m('q8', 'the fleet is checked before the holder', R, ["      if (holder !== null && holder !== user) return err(409, 'device_assigned');\n", "      if (!this.inFleet(user, o.device)) return err(409, 'user_not_in_fleet');\n      if (holder !== null && holder !== user) return err(409, 'device_assigned');\n"]),
  m('q9', 'leaving any fleet leaves every one', R, ["this.members.get(args.user)?.delete(args.fleet); return; }", 'this.members.get(args.user)?.clear(); return; }']),
  m('q10', 'an ended update keeps the device busy', R, ['else this.updating.delete(args.device);', '']),
  m('q11', 'the invariant lets an accept outside the fleet pass', R, ["if (!member) out.push(", 'if (false) out.push(']),
  m('q12', 'the invariant lets an accept during an update pass', R, ["if (updating) out.push(", 'if (false) out.push(']),
  m('q13', 'the invariant lets a sixth device pass', R, ["if (this.held(u) > DEVICE_LIMIT) out.push(", 'if (false) out.push(']),
  // offer-order
  m('r1', 'the authority is checked before the expiry', R, ["    if (o.state === 'expired') return err(409, 'offer_expired');", "    if (outcome === 'accepted' && o.state !== 'accepted' && o.state !== 'declined' && !this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');\n    if (o.state === 'expired') return err(409, 'offer_expired');"]),
  m('r2', 'a held device is checked before the authority', R, ["      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');\n      const holder = this.assignee.get(o.device);", "      const holder = this.assignee.get(o.device);\n      if (holder !== null && holder !== user) return err(409, 'device_assigned');\n      if (!this.holdsAssign(o.by, o.device)) return err(409, 'offer_authority_lost');"]),
  m('r3', 'the key is looked up before the offer', R, ["    const o = id128(offerId) ? this.ownOffer(user, offerId) : null;\n    if (!o) return err(404, 'not_found');\n    const held = this.keys.get(`${user}|${key}`);\n    if (held) return held.operation === req.operation && held.offerId === offerId ? structuredClone(held.res) : err(409, 'conflict');\n", "    const held = this.keys.get(`${user}|${key}`);\n    if (held) return held.operation === req.operation && held.offerId === offerId ? structuredClone(held.res) : err(409, 'conflict');\n    const o = id128(offerId) ? this.ownOffer(user, offerId) : null;\n    if (!o) return err(404, 'not_found');\n"]),
  // the offerer's name
  m('v5', 'the invariant lets an email local part through as a name', R, ['locals.includes(n.trim().toLowerCase())', 'false']),
  m('v6', 'the invariant does not check one pending offer per device', R, ["if (new Set(pendingDevices).size !== pendingDevices.length) out.push('a device has two pending offers');", '']),
  // the cases
  m('n3', 'the clock case advances past expires_at', CASES, ['{"action": "advance-clock", "args": {"to": "2030-01-07T23:59:59Z"}}', '{"action": "advance-clock", "args": {"to": "2030-01-08T00:00:01Z"}}']),
];
// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-offers.mjs', 'reader-offers-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-offers-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-ro-${k}-`));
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
