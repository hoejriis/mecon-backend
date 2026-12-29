#!/usr/bin/env node
/**
 * Mutation check for the broker contract checks: the fake broker, device and Backend (broker-reference.mjs) and the
 * validator (validate-broker.mjs). A fake
 * that no case catches when broken proves nothing, so each rule of a fake is broken once. Run from contracts/:   node scripts/mutation-broker.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once) and runs `node --test broker-check.test.mjs`. A mutant counts as
 * killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Each file is compared with its backup and restored in a `finally`. Any survivor,
 * inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const B = 'broker-reference.mjs';
const VB = 'validate-broker.mjs';


/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  { id: "bk2", description: "a wildcard device level is covered by a literal ACL level", file: B, edits: [["    if (r[i] !== a[i]) return false;\n  }\n  return a.length === r.length;", "  }\n  return a.length === r.length;"]] },
  { id: "bk3", description: "a device may publish ev/#", file: B, edits: [["`${root}/ev/+`],", "`${root}/ev/#`],"]] },
  { id: "bk35", description: "a device may not subscribe to its own probe", file: B, edits: [["subscribe: [`\${root}/req`, `\${root}/probe`]", "subscribe: [`\${root}/req`]"]] },
  { id: "bk36", description: "a device may subscribe to every probe", file: B, edits: [["subscribe: [`\${root}/req`, `\${root}/probe`]", "subscribe: [`\${root}/req`, 'mecon/+/probe']"]] },
  { id: "bk37", description: "a Backend may subscribe to its devices' probes", file: B, edits: [["`mecon/\${d}/ev/+`])", "`mecon/\${d}/ev/+`, `mecon/\${d}/probe`])"]] },
  { id: "bk4", description: "a Backend publishes req of every device", file: B, edits: [["publish: ids.map((d) => `mecon/${d}/req`)", "publish: ids.map(() => 'mecon/+/req')"]] },
  { id: "bk5", description: "a Backend subscribes to every device", file: B, edits: [["subscribe: ids.flatMap((d) => [`mecon/${d}/resp`, `mecon/${d}/status`, `mecon/${d}/ev/+`])", "subscribe: ids.flatMap(() => ['mecon/+/resp', 'mecon/+/status', 'mecon/+/ev/+'])"]] },
  { id: "bk6", description: "TLS below 1.2 is accepted", file: B, edits: [["if (!plain && !tlsAtLeast(tlsVersion ?? '1.2', this.config.min_tls)) return", "if (false) return"]] },
  { id: "bk7", description: "plain transports are accepted in the private profile", file: B, edits: [["if (plain && !this.config.allow_plain) return", "if (false) return"]] },
  { id: "bk8", description: "a wrong credential is accepted", file: B, edits: [["|| login.credential !== credential) return", "|| false) return"]] },
  { id: "bk9", description: "any client id is accepted", file: B, edits: [["if (client !== username) return", "if (false) return"]] },
  { id: "bk10", description: "a second connection with the same login does not take over", file: B, edits: [["if (old) { closed.push(client); this.drop(client, false); }", "if (old) { return { accepted: false, reason: 'already_connected', closed: [] }; }"]] },
  { id: "bk12", description: "an unclean close publishes no will", file: B, edits: [["if (!clean && c.will) {", "if (false) {"]] },
  { id: "bk13", description: "a clean close publishes the will", file: B, edits: [["if (!clean && c.will) {", "if (c.will) {"]] },
  { id: "bk17", description: "a restart keeps retained messages", file: B, edits: [["    this.conns.clear();\n    this.retained.clear();", "    this.conns.clear();"]] },
  { id: "bk18", description: "a retained message is not delivered on subscribe", file: B, edits: [["if (topicMatches(filter, topic)) c.listener?.({ broker: this.name, topic, payload, retained: true });", ""]] },
  { id: "bk19", description: "a denied publish is delivered anyway", file: B, edits: [["if (!c.acl.publish.some((p) => topicMatches(p, topic))) return { acknowledged: true, delivered_to: [], reason: 'not_authorized' };", ""]] },
  { id: "bk20", description: "a denied subscribe is granted", file: B, edits: [["if (!c.acl.subscribe.some((p) => aclCovers(p, filter))) return { granted: false, reason: 'not_authorized' };", ""]] },
  { id: "bk21", description: "a device keeps its first broker connection when it uses the other", file: B, edits: [["if (this.on && this.on !== brokerName) this.disconnect(true);", ""]] },
  { id: "bk22", description: "a device sends offline before a deliberate close", file: B, edits: [["if (clean && this.kind === 'connector') this.brokers", "if (clean) this.brokers"]] },
  { id: "bk22b", description: "a Connector does not publish offline before a deliberate close", file: B, edits: [["if (clean && this.kind === 'connector') this.brokers", "if (false) this.brokers"]] },
  { id: "bk23", description: "a retained online status counts as a fresh sighting", file: B, edits: [["confirmed: on && !retained, fresh_at: on && !retained ? this.clock() : null", "confirmed: on, fresh_at: on ? this.clock() : null"]] },
  { id: "bk23b", description: "a stale status never expires", file: B, edits: [["&& this.clock() - x.fresh_at <= STALE_AFTER_S", ""]] },
  { id: "bk23c", description: "the stale margin is one republish period", file: B, edits: [["export const STALE_AFTER_S = 2 * REPUBLISH_S;", "export const STALE_AFTER_S = REPUBLISH_S;"]] },
  { id: "bk23d", description: "the stale margin is three republish periods", file: B, edits: [["export const STALE_AFTER_S = 2 * REPUBLISH_S;", "export const STALE_AFTER_S = 3 * REPUBLISH_S;"]] },
  { id: "bk23e", description: "an older online broker is not inferred offline", file: B, edits: [["return up.slice(0, 1).map(([b]) => b);", "return up.map(([b]) => b);"]] },
  { id: "bk23f", description: "a dropped link is never expired by the broker", file: B, edits: [["if (c.lostAt !== null && now - c.lostAt >= 1.5 * c.keepalive) out.push", "if (false) out.push"]] },
  { id: "bk23g", description: "a dropped link is expired after one keepalive", file: B, edits: [["now - c.lostAt >= 1.5 * c.keepalive", "now - c.lostAt >= c.keepalive"]] },
  { id: "bk23h", description: "a vanished device is not marked lost", file: B, edits: [["this.brokers[this.on].markLost(this.spec.username);", ""]] },
  { id: "bk23i", description: "the device keepalive is 30 s", file: B, edits: [["keepalive_s: this.kind === 'device' ? 20 : 30", "keepalive_s: 30"]] },
  { id: "bk24", description: "a Backend counts a duplicate", file: B, edits: [["if (this.seen.has(key)) { this.duplicates++; return; }", ""]] },
  { id: "bk25", description: "a Backend de-duplicates without the epoch", file: B, edits: [["`${device}|${name}|${body.epoch}|${body.seq}`", "`${device}|${name}|${body.seq}`"]] },
  { id: "bk26", description: "a Backend picks the older online broker", file: B, edits: [["up.sort((a, b) => b[1].fresh_at - a[1].fresh_at || b[1].order - a[1].order);", "up.sort((a, b) => a[1].fresh_at - b[1].fresh_at || a[1].order - b[1].order);"]] },
  { id: "bk27", description: "a Backend repeats a request by itself", file: B, edits: [["if (this.commands[requestId] && !retry) return { published: false, reason: 'already_attempted' };", ""]] },
  { id: "bk28", description: "a Backend keeps presence of a broker that closed", file: B, edits: [["  closedBy(brokerName) {\n    this.attached.delete(brokerName);\n    for (const p of Object.values(this.presence)) delete p[brokerName];\n  }", "  closedBy(brokerName) {\n    this.attached.delete(brokerName);\n  }"]] },
  { id: "bk29", description: "a Backend publishes a request with no broker online", file: B, edits: [["if (!target) return { published: false, reason: this.state(device) === 'unknown' ? 'presence_unknown' : 'no_online_broker' };", "if (!target) return { published: true, broker: null, delivered_to: [] };"]] },
  { id: "bk30", description: "a Backend request is retained", file: B, edits: [["const retain = false;", "const retain = true;"]] },
  { id: "vb1", description: "an empty expectation object matches anything", file: VB, edits: [["if (!keys.length) return Object.keys(actual).length === 0;", "if (!keys.length) return true;"]] },
  { id: "vb2", description: "a denied publish needs no witness", file: VB, edits: [["if (!witnesses.length) errors.push(", "if (false) errors.push("]] },
  { id: "vb3", description: "a step that asserts nothing is accepted", file: VB, edits: [["if (!ACTION_ONLY.has(s.do)) errors.push(`${at}: a step that asserts nothing`);", ""]] },
  { id: "vb4", description: "an uncited rule is accepted", file: VB, edits: [["for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(", "for (const r of ruleIds) if (false) fail("]] },
  { id: "vb5", description: "an ACL entry no case shows allowed is accepted", file: VB, edits: [["if (!allowed.has(`${role}:${dir2}:${kind}`)) fail(", "if (false) fail("]] },
  { id: "vb6", description: "a case citing a rule that does not exist is accepted", file: VB, edits: [["if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);", ""]] },
  { id: "vb7", description: "the inbox is not compared", file: VB, edits: [["if (!same(topics, inbox[who] ?? []))", "if (false)"]] },
  { id: "bk31", description: "a retained online is unknown for ever", file: B, edits: [["&& this.clock() - x.retained_at <= STALE_AFTER_S);\n    return unknown", "&& true);\n    return unknown"]] },
  { id: "bk32", description: "a retained online is offline, never unknown", file: B, edits: [["return unknown ? 'unknown' : 'offline';", "return 'offline';"]] },
  { id: "bk33", description: "a refusal does not tell unknown from offline", file: B, edits: [["reason: this.state(device) === 'unknown' ? 'presence_unknown' : 'no_online_broker'", "reason: 'no_online_broker'"]] },
  { id: "bk34", description: "a request is published to an unknown device", file: B, edits: [["if (!target) return { published: false, reason: this.state(device)", "if (!target && this.state(device) !== 'unknown') return { published: false, reason: this.state(device)"]] },
  { id: "vb8", description: "a case citing a rule marked to verify is accepted", file: VB, edits: [["if (unverified.has(r)) fail(", "if (false) fail("]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-broker.mjs', 'broker-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', 'broker-check.test.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  const out = `${r.stdout}\n${r.stderr}`;
  const named = [...new Set([...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');
  return { status: r.status, signal: r.signal, named, out };
};

console.log('control: unmutated tests');
const control = runTests();
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
for (const m of SELECTED) {
  const path = join(ROOT, m.file);
  const backup = readFileSync(path, 'utf8');
  try {
    let text = backup;
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${m.id}: mutation changed nothing`);
    writeFileSync(path, text);
    console.log(`applied ${m.id}: ${m.description}`);
    const r = runTests();
    if (r.named.length) { killed++; console.log(`  killed by: ${r.named.join('; ')}`); }
    else if (r.status === 0) { survivors.push(m.id); console.log('  SURVIVED'); }
    else { inconclusive.push(m.id); console.log(`  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`); }
  } finally {
    writeFileSync(path, backup);
    if (readFileSync(path, 'utf8') !== backup) throw new Error(`${m.file} was not restored`);
  }
}
const after = runTests();
console.log(`${killed} of ${SELECTED.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === SELECTED.length && after.status === 0 ? 0 : 1);
