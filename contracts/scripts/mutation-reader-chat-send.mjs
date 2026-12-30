#!/usr/bin/env node
/**
 * Mutation check for the safety rules of the Reader API chat send extensions, in the reference Backend
 * (reader-chat-send-reference.mjs): a send goes out at most once and only on the path the user chose, only as an identity
 * that may send, through a repeater of its own fleet, and nobody reads another user's conversation.
 * The other rules have no mutant here: contract mutation runs only for what is guarded.
 * Run from contracts/:   node scripts/mutation-reader-chat-send.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-chat-send-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'reader-chat-send-reference.mjs';
const API = 'reader-api/v1/openapi.yaml';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the budget refusal
  m('o8', 'an over-budget text is transmitted before it is refused', R, ["if (used > budget.max_bytes) return err(422, 'over_budget', { budget, used_bytes: used });", "if (used > budget.max_bytes) { this.radio.push({ key }); return err(422, 'over_budget', { budget, used_bytes: used }); }"]),
  // identities
  m('i5', 'a send as an identity that may not send is accepted', R, ["      if (auth !== 'authorized') return denial(auth);\n    } else if", "    } else if"]),
  m('i6', 'a send as an identity that may not send goes out as the primary identity', R, ["      if (auth !== 'authorized') return denial(auth);\n    } else if", "      if (auth !== 'authorized') ident = this.primaryOf(user);\n    } else if"]),
  m('i8', 'another user\'s identity is resolved', R, ["const ident = this.identitiesOf(user).find((i) => this.idOf(i.name, 'idn') === identityId);", "const ident = Object.keys(this.world.identities).map((n) => ({ name: n, ...this.world.identities[n] })).find((i) => this.idOf(i.name, 'idn') === identityId);"]),
  m('i9', 'a target of another fleet is resolved', R, ["    if (!tname) return { fail: err(404, 'not_found') };\n    return { ident, tname };", "    return { ident, tname: tname ?? this.nameOf(target?.id) };"]),
  // validation
  m('v6', 'an Idempotency-Key that differs from the attempt id is accepted', R, ["const keyMatches = (req, b) => req.headers?.['Idempotency-Key'] === b.client_attempt_id;", "const keyMatches = () => true;"]),
  // keys, idempotency and the two paths
  m('k1', 'a send for a key that holds a local report is not refused as a path conflict', R, ["      if (held.path !== 'backend') return err(409, 'path_conflict');\n      return held.digest === d ? ok(200, this.attemptBody(held))", "      return held.digest === d ? ok(200, this.attemptBody(held))"]),
  m('k2', 'a report for a key that holds a Backend attempt is not refused as a path conflict', R, ["      if (held.path === 'backend') return err(409, 'path_conflict');\n      return held.digest === d ? ok(200, this.recordBody(held))", "      return held.digest === d ? ok(200, this.recordBody(held))"]),
  m('k4', 'a changed send under one key is accepted as a repeat', R, ["return held.digest === d ? ok(200, this.attemptBody(held)) : err(409, 'conflict');", "return ok(200, this.attemptBody(held));"]),
  m('k9', 'a report is keyed without the identity', R, ["const key = `${ident.name}/${b.client_attempt_id}`;\n    const held = this.attempts.get(key);\n    const d = digest(b);\n    if (held) {\n      if (held.path === 'backend')", "const key = `x/${b.client_attempt_id}`;\n    const held = this.attempts.get(key);\n    const d = digest(b);\n    if (held) {\n      if (held.path === 'backend')"]),
  m('k10', 'a send is transmitted twice', R, ["    this.radio.push({ key: rec.key, via: rec.relay, fleet: this.user(rec.convArgs[0]).fleet });\n", "    this.radio.push({ key: rec.key, via: rec.relay, fleet: this.user(rec.convArgs[0]).fleet }, { key: rec.key });\n"]),
  m('k13', 'a report makes the Backend transmit', R, ["    this.byId.set(rec.id, rec);\n    return ok(201, this.recordBody(rec));", "    this.byId.set(rec.id, rec);\n    this.radio.push({ key });\n    return ok(201, this.recordBody(rec));"]),
  m('k15', 'a local record can be read as a Backend attempt', R, ["if (!rec || rec.path !== 'backend' || this.user(user).identities.indexOf(rec.identity) < 0)", "if (!rec || this.user(user).identities.indexOf(rec.identity) < 0)"]),
  m('k22', 'a report as an identity that may not send is accepted', R, ["    const auth = this.authorization(ident);\n    if (auth !== 'authorized') return denial(auth);\n    const conv", "    const auth = this.authorization(ident);\n    const conv"]),
  m('k24', 'the reference stops checking that a key is transmitted at most once', R, ["if (n > 1) out.push(`${key} was transmitted", "if (n > 99) out.push(`${key} was transmitted"]),
  m('k25', 'the reference stops checking that a local key is never transmitted', R, ["if (this.attempts.get(key)?.path !== 'backend') out.push(", "if (this.attempts.get(key)?.path === 'zzz') out.push("]),
  // the history of a transmitted send
  m('h9', 'an attempt that is held is transmitted anyway', R, ["    if (this.switches.transmission === 'on') this.tryTransmit(rec);\n    return ok(201, this.attemptBody(rec));", "    this.tryTransmit(rec);\n    return ok(201, this.attemptBody(rec));"]),
  m('h10', 'a queued attempt is shown as transmitted', R, ["status: rec.failed ? 'failed' : rec.held ? 'duty_held' : rec.pending ? 'queued' : rec.acked ? 'acked' : 'transmitted',", "status: rec.failed ? 'failed' : rec.held ? 'duty_held' : rec.acked ? 'acked' : 'transmitted',"]),
  m('k38', 'a conversation of another user can be read', R, ["const c = [...this.conversations.values()].find((x) => x.id === req.path?.conversation_id && x.user === user);", "const c = [...this.conversations.values()].find((x) => x.id === req.path?.conversation_id);"]),
  m('k39', 'a report is accepted without a session', R, ["    if (!user) return err(401, 'unauthenticated');", ""]),
  m('q1', 'a direct message is dispatched through a Companion that does not hold the contact', R, ["!this.holders(r.tname).includes(ident.device)) {\n      rec.pending = false;", "false) {\n      rec.pending = false;"]),
  m('q6', 'a failed attempt is transmitted as well', R, ["      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;\n", "      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;\n      this.radio.push({ key });\n"]),
  // the relay path: who carries a send when the own Companion cannot
  m('r2', 'an offline Companion is sent through anyway, with no relay', R, ["if (!this.relay || this.online.get(ident.device)) return { kind: 'own' };", "if (!this.relay || true) return { kind: 'own' };"]),
  m('r3', 'a repeater of any fleet may carry a send', R, ["this.deviceFleet(n) === this.user(user).fleet && this.online.get(n))", "this.online.get(n))"]),
  m('r4', 'an offline repeater may carry a send', R, ["this.deviceFleet(n) === this.user(user).fleet && this.online.get(n))", "this.deviceFleet(n) === this.user(user).fleet)"]),
  m('r5', 'a Companion of the fleet may carry a send as a relay', R, ["this.world.devices[n].role === 'repeater' && this.deviceFleet(n)", "this.deviceFleet(n)"]),
  m('r6', 'a repeater of another fleet carries a send when none of the own fleet can', R, ["const origin = eligible.find((n) => !this.known.has(n)) ?? eligible[0];", "const origin = eligible.find((n) => !this.known.has(n)) ?? eligible[0] ?? Object.keys(this.world.devices).find((n) => this.world.devices[n].role === 'repeater' && this.online.get(n));"]),
  m('r11', 'an attempt that failed for want of a repeater is sent when one comes back', R, ["this.online.set(args.device, args.value === 'online');", "this.online.set(args.device, args.value === 'online');\n      for (const rec of this.byId.values()) if (typeof rec.failed === 'string' && rec.failed.startsWith('no_eligible_relay')) { rec.failed = undefined; rec.relay = args.device; this.transmit(rec); }"]),
  // the duty-cycle hold
  m('r38', 'transmitting what is pending also transmits what is held', R, ["if (rec.pending && !rec.held) this.tryTransmit(rec); return; }", "if (rec.pending) this.tryTransmit(rec); return; }"]),
  m('r39', 'a repeater with time again transmits every attempt it ever relayed once more', R, ["      if (!rec.held) continue;\n      if (this.deviceFleet", "      if (!rec.relay) continue;\n      if (this.deviceFleet"]),
  m('r40', 'a held attempt is already in the history', R, ["rec.held = true; this.known.add(rec.relay); return; }", "rec.held = true; this.known.add(rec.relay); this.addMessage(this.conversation(...rec.convArgs), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: rec.id, identity: rec.identity }); return; }"]),
  m('r41', 'any repeater without duty-cycle time holds an attempt through another', R, ["if (rec.relay && this.exhausted.has(rec.relay)) {", "if (rec.relay && this.exhausted.size > 0) {"]),
  // the invariants
  m('r43', 'the invariant does not check the fleet of a relay', R, ["|| this.deviceFleet(t.via) !== t.fleet)", ")"]),
  m('r44', 'the invariant does not check that a relay is a repeater', R, ["if (t.via && (this.world.devices[t.via].role !== 'repeater' ||", "if (t.via && (false ||"]),
  m('r45', 'the invariant does not check an offline own Companion', R, ["if (!t.via && this.relay && this.attempts.get(t.key)?.ownUp === false)", "if (false && this.attempts.get(t.key)?.ownUp === false)"]),
  // held attempts: release, loss, eligibility, preference, lifetime
  m('r66', 'a held attempt is released although its repeater is offline', R, ["if (!this.online.get(rec.relay) || this.exhausted.has(rec.relay)) continue;", "if (this.exhausted.has(rec.relay)) continue;"]),
  m('r67', 'a held attempt is released although its repeater has no time', R, ["if (!this.online.get(rec.relay) || this.exhausted.has(rec.relay)) continue;", "if (!this.online.get(rec.relay)) continue;"]),
  m('r72', 'a held attempt whose lifetime ends is sent through another repeater', R, ["lose(rec) { this.fail(rec, `relay_lost: ${this.world.devices[rec.relay].label}`); }", "lose(rec) { const o = this.eligibleRelays(rec.convArgs[0])[0]; if (o) { rec.relay = o; rec.held = false; this.transmit(rec); } else this.fail(rec, `relay_lost: ${this.world.devices[rec.relay].label}`); }"]),
  m('r76', 'a repeater that is no longer owned still transmits a held attempt', R, ["if (this.deviceFleet(rec.relay) !== this.user(rec.convArgs[0]).fleet) { this.fail(", "if (false) { this.fail("]),
  m('r88', 'an "already heard" answer fails the attempt', R, ["transmit(rec) {\n    rec.pending = false;", "transmit(rec) {\n    if (rec.relay && this.heardOnAir.has(rec.relay)) { this.heardOnAir.delete(rec.relay); return this.fail(rec, 'already_heard'); }\n    rec.pending = false;"]),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-chat-send.mjs', 'reader-chat-send-check.test.mjs', 'validate-reader-core.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-chat-send-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rcs-${k}-`));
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
