#!/usr/bin/env node
/**
 * Mutation check for the device dispatch contract's route rules (README section 7): the reference model
 * (device-dispatch-reference.mjs) and the route properties of the validator (validate-device-dispatch.mjs). Each rule of
 * the routes is broken once in the reference (eligibility, the fleet check, the role check, the state check, the Reader
 * bridge's account and node key, the route order, the named gateway, not_relayable, the open-delivery rule, the
 * deadlines, a route that turned ineligible, the relay wait, the hourly budget, a gateway that refused, relay answers
 * that are not device results and the target-signature rule), and so is each route property of the validator.
 * Run from contracts/:   node scripts/mutation-device-dispatch.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test device-dispatch-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'device-dispatch-reference.mjs';
const V = 'validate-device-dispatch.mjs';
const C = 'device-dispatch/v1/schemas/catalogue.json';
const M = (id, description, file, from, to) => ({ id, description, file, edits: [[from, to]] });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // eligibility of a gateway: online, the same fleet, active, a relay role
  M('e1', 'an offline gateway relays', R, '    if (gw.online !== true) return false;\n', ''),
  M('e2', 'a gateway of another fleet relays', R, '    if (gw.fleet !== d.fleet) return false;\n', ''),
  M('e3', 'a gateway of any role relays', R, '    return CATALOGUE.relay_roles.includes(gw.role);', '    return true;'),
  M('e4', 'a revoked gateway relays', R, "    if (gw.state !== 'active') return false;\n", ''),
  M('e5', 'the catalogue lets Repeaters relay', C, '"relay_roles": [\n    "companion"\n  ]', '"relay_roles": [\n    "companion",\n    "repeater"\n  ]'),
  M('e6', 'direct is used whether or not the target is online', R, 'const directUp = (j) => devices[j.device].online === true;', 'const directUp = (j) => true;'),
  // the Reader bridge
  M('b1', 'any account\'s Reader session bridges', R, '    if (r.account !== d.owner && !(d.assigned !== null && r.account === d.assigned)) return false;\n', ''),
  M('b2', 'a Reader session bridges whatever its link proved', R, '    return r.link_node_key === d.node_key;\n  };', '    return true;\n  };'),
  M('b3', 'an offline Reader session bridges', R, '    if (r.online !== true) return false;\n', ''),
  // the order of the routes and the named gateway
  M('o1', 'a Reader bridge comes before direct', R, "      else if (directUp(j)) route = { kind: 'direct', via: null };\n      else if (bridgeFor(j)) { route = { kind: 'reader_bridge', via: null }; reader = bridgeFor(j).session; }", "      else if (bridgeFor(j)) { route = { kind: 'reader_bridge', via: null }; reader = bridgeFor(j).session; }\n      else if (directUp(j)) route = { kind: 'direct', via: null };"),
  M('o2', 'the named gateway is ignored', R, '        if (j.via !== null) {', '        if (false) {'),
  M('o3', 'an ineligible named gateway is replaced by another', R, "          if (!relayEligible(j.via, j)) response = { outcome: 'refused', reason: 'ineligible' };", "          if (!relayEligible(j.via, j)) route = { kind: 'lora_relay', via: setup.order.find((x) => relayEligible(x, j)) };"),
  M('o4', 'the last gateway of the order is used, not the first', R, '          const g = setup.order.find((x) => relayEligible(x, j)', '          const g = setup.order.findLast((x) => relayEligible(x, j)'),
  // which ops may be relayed
  M('n1', 'a gateway may be named for any op', R, "      else if (via !== null && !opEntry(s.command.op).relay) response = { outcome: 'refused', reason: 'not_relayable' };\n", ''),
  M('n2', 'any op is offered a lora_relay route', R, '      else if (opEntry(j.command.op).relay) {', '      else if (true) {'),
  M('n3', 'a radio send of its own is relayable', C, '"op": "message.send",\n      "roles": [\n        "companion"\n      ],\n      "changes_state": true,\n      "internal": false,\n      "relay": false', '"op": "message.send",\n      "roles": [\n        "companion"\n      ],\n      "changes_state": true,\n      "internal": false,\n      "relay": true'),
  M('n4', 'the status read job.get is not relayable', C, '"op": "job.get",\n      "roles": [\n        "companion",\n        "repeater"\n      ],\n      "changes_state": false,\n      "internal": true,\n      "relay": true', '"op": "job.get",\n      "roles": [\n        "companion",\n        "repeater"\n      ],\n      "changes_state": false,\n      "internal": true,\n      "relay": false'),
  // never sent twice while uncertain
  M('d1', 'another route is tried while a delivery is open', R, "      if (openOf(j)) response = { outcome: 'waiting', reason: 'delivery_open' };\n      else if (directUp(j))", '      if (directUp(j))'),
  M('d2', 'a delivery is open one second past its deadline', R, "if (dl.view.settled === null && s.t >= dl.deadline_t) dl.view.settled = 'deadline_passed';", "if (dl.view.settled === null && s.t > dl.deadline_t) dl.view.settled = 'deadline_passed';"),
  M('d3', 'every route has the direct deadline', R, 'const deadline_t = s.t + setup.deadlines_s[route.kind];', 'const deadline_t = s.t + setup.deadlines_s.direct;'),
  M('d4', 'a deadline never passes', R, "    for (const dl of Object.values(deliveries)) if (dl.view.settled === null && s.t >= dl.deadline_t) dl.view.settled = 'deadline_passed';\n", ''),
  M('d5', 'a route that turned ineligible leaves its delivery open', R, "      for (const dl of Object.values(deliveries)) if (dl.view.settled === null && dl.view.transport_accepted === null && !stillEligible(dl)) dl.view.settled = 'ineligible';\n", ''),
  M('d6', 'a gateway that went offline after taking a delivery settles it', R, 'if (dl.view.settled === null && dl.view.transport_accepted === null && !stillEligible(dl))', 'if (dl.view.settled === null && !stillEligible(dl))'),
  // duty cycle
  M('w1', 'relay_busy\'s wait is ignored', R, '    if (busyUntil[g] !== undefined && t < busyUntil[g]) return false;\n', ''),
  M('w2', 'the gateway is asked again one second after its wait', R, 't < busyUntil[g]) return false;', 't <= busyUntil[g]) return false;'),
  M('g1', 'there is no hourly budget', R, '    return recent < setup.relay_budget_per_hour;', '    return true;'),
  M('g2', 'one delivery more than the budget', R, '    return recent < setup.relay_budget_per_hour;', '    return recent <= setup.relay_budget_per_hour;'),
  M('g3', 'the budget never resets', R, '.filter((x) => x > t - BUDGET_WINDOW_S).length;', '.length;'),
  M('g4', 'a delivery does not count against the budget', R, "        if (route.kind === 'lora_relay') (sentThrough[route.via] ??= []).push(s.t);\n", ''),
  M('g5', 'a gateway that refused the attempt is asked again at once', R, ' && !j.refused_by.includes(x));', ');'),
  // relay answers are not device results
  M('a1', 'relay_accepted is taken as the device\'s answer', R, '        dl.view.transport_accepted = at;\n', "        dl.view.transport_accepted = at;\n        jobs[dl.job].dispositions.device_answered = { status: 'ok', error: null, state: null, outcome: null, duty_held: false, at };\n"),
  M('a2', 'relay_refused ends the attempt as nothing ran', R, "        dl.view.settled = 'relay_refused';\n", "        dl.view.settled = 'relay_refused';\n        jobs[dl.job].ended = 'nothing_ran';\n"),
  M('a3', 'relay_busy leaves the delivery open', R, "        dl.view.settled = 'relay_busy';\n", ''),
  M('a4', 'relay_accepted does not set transport_accepted', R, '        dl.view.transport_accepted = at;\n', ''),
  // the target's own signed answer is the only result
  { id: 's1', description: 'a reply signed by the gateway is applied', file: R, edits: [
    ['const j = Object.values(jobs).find((x) => correlates(x, s.result));', 'const j = Object.values(jobs).find((x) => x.request_id === s.result.request_id && x.job_number === s.result.job_number);'],
    ['const applied = j ? applyResult(j, s.result, at).applied : false;', 'const applied = j ? applyResult({ ...j, device: s.result.signed_by }, s.result, at).applied : false;'],
  ] },
  M('s2', 'a replay does not end the attempt as nothing ran', R, "replay: 'nothing_ran', ", ''),
  // the validator's route properties
  M('v1', 'the gateway\'s eligibility is not checked', V, 'if (!gatewayOk(g, j)) p(', 'if (false) p('),
  M('v2', 'the order of the gateways is not checked', V, 'if (j.via === null && st.order.slice(0, st.order.indexOf(g))', 'if (false && st.order.slice(0, st.order.indexOf(g))'),
  M('v3', 'a Reader bridge before direct is not caught', V, "if (d.route.kind === 'reader_bridge' && (directUp(j) || !bridged(j))) p(", 'if (false) p('),
  M('v4', 'a relay before direct or a bridge is not caught', V, "if (!lower) p('lora_relay while", "if (false) p('lora_relay while"),
  M('v5', 'the named gateway is not checked', V, 'if (j.via !== null && g !== j.via) p(', 'if (false) p('),
  M('v6', 'the created job need not keep the named gateway', V, "if (e.response.outcome === 'created' && e.jobs[e.response.job]?.via !== (s.via ?? null))", 'if (false)'),
  M('v7', 'the relay wait is not checked', V, 'if (t < (busyUntil[g] ?? -Infinity)) p(', 'if (false) p('),
  M('v8', 'the budget is checked one delivery late', V, '.length >= st.relay_budget_per_hour) p(', '.length > st.relay_budget_per_hour) p('),
  M('v9', 'a gateway that refused is not checked', V, 'if ((refusedBy[s.job] ?? []).includes(g)) p(', 'if (false) p('),
  M('v10', 'a delivery while another is open is not caught', V, "if (open.length && r.outcome !== 'waiting') p(", 'if (false) p('),
  M('v11', 'a deadline settled early is not caught', V, "if (why === 'deadline_passed' && iso(st.start, t) < d.deadline) p(", 'if (false) p('),
  M('v12', 'the deadline of a route is not checked', V, 'if (d.deadline !== iso(', 'if (false && d.deadline !== iso('),
  M('v13', 'a delivery open past its deadline is not caught', V, 'if (b.settled === null && d.settled === null && iso(st.start, t) >= d.deadline) p(', 'if (false) p('),
  M('v14', 'a delivery left open on an ineligible route is not caught', V, 'if (d.settled === null && d.transport_accepted === null && !still) p(', 'if (false) p('),
  M('v15', 'a device answer moved by anything is not caught', V, "if (answerMoved && !(s.step === 'result'", "if (false && !(s.step === 'result'"),
  M('v16', 'a foreign result that is not counted is not caught', V, "if (!counted) p('a result not signed", "if (false) p('a result not signed"),
  M('v17', 'a gateway named for an op that is not relayable is not caught', V, 'if (valid && s.via !== undefined && !relayable && !(', 'if (false && !('),
  M('v18', 'not_relayable for a relayable op is not caught', V, "if (e.response.reason === 'not_relayable' && (", 'if (false && ('),
  M('v19', 'an op that is not relayable over lora_relay is not caught', V, "if (d.route.kind === 'lora_relay' && !entry(j.op).relay) p(", 'if (false) p('),
  M('v20', 'no_route while a route is eligible is not caught', V, "if (!lower || could) p('no_route", "if (false) p('no_route"),
  M('v21', 'ineligible for an eligible named gateway is not caught', V, "if (r.outcome === 'refused' && (r.reason !== 'ineligible'", "if (false && (r.reason !== 'ineligible'"),
  M('v22', 'a handover need not carry the stored bytes', V, ' || o.bytes !== j.bytes', ''),
  M('v23', 'a changed job number is not caught', V, ' || q.job_number !== j.job_number', ''),
  M('v24', 'nothing_ran without proof is not caught', V, 'if (!a || !(NOTHING_RAN.includes(a.status)', 'if (false && !(NOTHING_RAN.includes(a.status)'),
  // the un-numbered op (README section 1.1)
  M('u1', 'an un-numbered answer is matched by request id alone', R, "return same && result.op === target.command?.op && (result.job_number ?? null) === null;", 'return same && (result.job_number ?? null) === null;'),
  M('u2', 'an un-numbered answer may carry a job number', R, "return same && result.op === target.command?.op && (result.job_number ?? null) === null;", 'return same && result.op === target.command?.op;'),
  M('u3', 'the same un-numbered answer is applied twice', R, "if (att.job_number === null && d.device_answered !== null && d.device_answered.status !== 'busy') return { applied: false };\n", ''),
  M('u4', 'a busy un-numbered answer is final', R, "d.device_answered.status !== 'busy') return { applied: false };", 'true) return { applied: false };'),
  M('u5', 'a caller may request the un-numbered op', C, '"internal": true,\n      "relay": false,\n      "signed": false', '"internal": false,\n      "relay": false,\n      "signed": false'),
  M('u6', 'the un-numbered op may be relayed', C, '"internal": true,\n      "relay": false,\n      "signed": false', '"internal": true,\n      "relay": true,\n      "signed": false'),
  M('u7', 'the un-numbered answer carries a state', R, "if (r.state !== undefined || r.mark !== undefined || r.outcome !== undefined || r.duty_held !== undefined) return null;\n  if (r.deployment", "if (r.deployment"),
  M('u8', 'a refusal after a second delivery proves nothing ran', R, "deliveries > 1 ? 'unknown_state' : 'nothing_ran'", "'nothing_ran'"),
  M('u9', 'a failed authority update counts as not applied', R, "if (r.status === 'failed') return { kind: 'unknown_state' };", "if (r.status === 'failed') return { kind: 'failed' };"),
  M('u10', 'a read answered without the record succeeds', R, "(op !== DEPLOYMENT_GET || r.deployment !== undefined)", 'true'),
  M('u11', 'an ill-formed record is taken', R, "(r.status !== 'ok' || !wellFormedRecord(r.deployment))", "r.status !== 'ok'"),
  M('u12', 'a failed read counts as an uncertain change', R, "if (op === DEPLOYMENT_GET) return { kind: 'nothing_ran' };", ''),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-device-dispatch.mjs', 'device-dispatch-check.test.mjs', 'device-dispatch/v1/fixtures/M-routes.json', 'scripts/gen-job-dispatch-fixtures.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('device-dispatch-check.test.mjs');

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
const ids = new Set();
for (const m of MUTANTS) {
  if (ids.has(m.id)) bad.push(`${m.id}: the id repeats`);
  ids.add(m.id);
  let text = readFileSync(join(ROOT, m.file), 'utf8');
  for (const [from, to] of m.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); process.exit(0); }

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-dd-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(SELECTED.length);
const queue = SELECTED.map((m, k) => [m, k]);
const worker = async (dir) => {
  while (queue.length) {
    const [m, k] = queue.shift();
    const path = join(dir, m.file);
    const backup = readFileSync(join(ROOT, m.file), 'utf8');
    let text = backup;
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${m.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests.mutant(dir);
    writeFileSync(path, backup);
    let line = `${m.id}: ${m.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(m.id); line += '  SURVIVED'; }
    else { inconclusive.push(m.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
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
