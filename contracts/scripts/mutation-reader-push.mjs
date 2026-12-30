#!/usr/bin/env node
/**
 * Mutation check for the safety rules of the Reader API Web Push, in the reference Backend (reader-push-reference.mjs):
 * the endpoint allowlist, a push only to the user's own live sessions, no key in a push or an answer, the CSRF and
 * origin checks.
 * The other rules have no mutant here: contract mutation runs only for what is guarded.
 * Run from contracts/:   node scripts/mutation-reader-push.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-push-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'reader-push-reference.mjs';
const API = 'reader-api/v1/openapi.yaml';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the endpoint allowlist
  m('e1', 'an http endpoint is allowed', R, ["if (u.protocol !== 'https:' || u.username", "if (!['https:', 'http:'].includes(u.protocol) || u.username"]),
  m('e2', 'an endpoint may carry user information', R, ["u.protocol !== 'https:' || u.username || u.password || u.hash", "u.protocol !== 'https:' || u.hash"]),
  m('e4', 'an endpoint may name another port', R, ["if (u.port && u.port !== '443') return null;", ''] ),
  m('e5', 'any host is allowed', R, ['if (!hosts.includes(u.hostname)) return null;', '']),
  m('e6', 'a host that ends with an allowed host is allowed', R, ['if (!hosts.includes(u.hostname)) return null;', 'if (!hosts.some((h) => u.hostname.endsWith(h))) return null;']),
  m('e8', 'a refused endpoint is answered invalid, not push_endpoint_rejected', R, ["if (!origin) return err(422, 'push_endpoint_rejected');", "if (!origin) return err(422, 'invalid');"]),
  // the payload
  m('p8', 'a push carries the subscription keys', R, ["const payload = { ...base, text: fit.text, truncated: fit.truncated };", "const payload = { ...base, text: fit.text, truncated: fit.truncated, auth: [...this.subs.values()].find((s) => s.user === user)?.keys.auth };"]),
  // the Topic
  m('t2', 'the Topic is the same for every user', R, ["update(`${user}|${conv.key}`)", 'update(`${conv.key}`)']),
  // when a push goes out
  m('w5', "every subscription is pushed, not only the user's", R, ['for (const s of [...this.subs.values()]) if (s.user === user) this.deliver(', 'for (const s of [...this.subs.values()]) this.deliver(']),
  // subscriptions and sessions
  m('s2', 'an ended session keeps its subscription', R, ['    for (const [id, s] of this.subs) if (s.sid === sid) this.subs.delete(id);\n    this.sid.delete(client);', '    this.sid.delete(client);']),
  m('s3', 'an ended session takes every subscription of the user', R, ['for (const [id, s] of this.subs) if (s.sid === sid) this.subs.delete(id);', 'for (const [id, s] of this.subs) if (s.user === this.sessions.get(client)) this.subs.delete(id);']),
  m('s4', 'logout does not end the session', R, ["else { this.endSession(client); res = { status: 204, body: null }; }", "else { this.sessions.delete(client); res = { status: 204, body: null }; }"]),
  m('s6', 'an endpoint another user holds is shared by both', R, ['    if (held) this.subs.delete(held.id); // the browser changed hands', '    if (held) held.endpoint = `${held.endpoint}?`; // the browser changed hands']),
  m('s12', "another user's subscription can be deleted", R, ['return s && s.user === user ? s : null;', 'return s ?? null;']),
  m('s15', 'a subscription carries its keys in the answer', R, ['return { id: s.id, endpoint_origin: s.origin,', 'return { id: s.id, keys: s.keys, endpoint_origin: s.origin,']),
  // the test push and the throttle
  m('x1', 'a throttled test push is still sent', R, ["if (this.pushSwitches.push_throttle === 'on') return throttled();\n    this.deliver(", "const thr = this.pushSwitches.push_throttle === 'on';\n    this.deliver("]),
  // the preferences
  m('q3', "a mute may name another user's conversation", R, ['      if (!m.every((id) => mine.has(id))) return err(422, \'invalid\');\n', '']),
  // the capability
  m('c3', 'a write needs no CSRF token', R, ["else if (PUSH_WRITE_OPERATIONS.includes(req.operation) && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');\n", '']),
  m('c4', 'a write from a foreign origin is accepted', R, ["else if (PUSH_WRITE_OPERATIONS.includes(req.operation) && req.origin === 'foreign') res = err(403, 'origin_rejected');\n", '']),
  m('c5', 'the preferences change needs no CSRF token', R, ["export const PUSH_WRITE_OPERATIONS = ['createPushSubscription', 'deletePushSubscription', 'testPushSubscription', 'updatePushPreferences'];", "export const PUSH_WRITE_OPERATIONS = ['createPushSubscription', 'deletePushSubscription', 'testPushSubscription'];"]),
  // the invariants
  m('i1', 'the invariant does not look for a key in a push', R, ["if (body.includes(p._keys.auth) || body.includes(p._keys.p256dh)) out.push('a push carries a subscription key');", '']),
  m('i4', 'the invariant lets a subscription outlive its session', R, ["if (!live.has(s.sid)) out.push(`a subscription outlives its session (${s.id})`);", '']),
  m('i5', 'the invariant lets a subscription name any endpoint', R, ["if (!allowedEndpoint(s.endpoint, this.hosts)) out.push(`a subscription to an endpoint the Backend may not call (${s.endpoint})`);", '']),
  m('i6', 'the invariant does not check whose conversation a push is for', R, ["if (!conv || conv.user !== p.user) out.push('a push for a conversation its user cannot read');", '']),
  m('i7', 'the invariant does not look for the auth secret in answers', R, ["for (const body of this.sent) for (const s of this.allKeys()) if (body.includes(s.auth)) out.push('a subscription auth secret appears in an answer');", '']),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-push.mjs', 'reader-push-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-push-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rp-${k}-`));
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
