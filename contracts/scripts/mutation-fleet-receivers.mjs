#!/usr/bin/env node
/**
 * Mutation check for the fleet receivers contract: its reference core (fleet-receivers-reference.mjs) and its case
 * checks (validate-fleet-receivers.mjs). Run from contracts/:   node scripts/mutation-fleet-receivers.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once) and runs `node --test fleet-receivers-check.test.mjs`. A mutant counts
 * as killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Each file is restored in a `finally`. Any survivor, inconclusive mutant or failing
 * control makes the exit code non-zero.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REF = 'fleet-receivers-reference.mjs';
const V = 'validate-fleet-receivers.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // ---- the reference core ----
  { id: 'ref1', description: 'any token is accepted', file: REF, edits: [["if (authorization !== `Bearer ${TOKENS.valid}`) return error(401", "if (false) return error(401"]] },
  { id: 'ref2', description: 'availability is checked before the token', file: REF, edits: [["      if (authorization !== `Bearer ${TOKENS.valid}`) return error(401, 'service_unauthorized');\n      if (unavailable) return error(503, 'core_unavailable');\n", "      if (unavailable) return error(503, 'core_unavailable');\n      if (authorization !== `Bearer ${TOKENS.valid}`) return error(401, 'service_unauthorized');\n"]] },
  { id: 'ref3', description: 'an unfleeted receiver is listed as fleeted', file: REF, edits: [["      if (r.fleet === null || r.fleet === undefined) continue;\n", ""]] },
  { id: 'ref4', description: 'own is every fleeted receiver', file: REF, edits: [["if (fleets[r.fleet].owner === world.owner) own.push(r.key);", "own.push(r.key);"]] },
  { id: 'ref5', description: 'the key bound is off by one', file: REF, edits: [["if (s.own.length > MAX_KEYS || s.fleeted.length > MAX_KEYS)", "if (s.own.length >= MAX_KEYS || s.fleeted.length >= MAX_KEYS)"]] },
  { id: 'ref6', description: 'only own is bounded', file: REF, edits: [["if (s.own.length > MAX_KEYS || s.fleeted.length > MAX_KEYS)", "if (s.own.length > MAX_KEYS)"]] },
  { id: 'ref7', description: 'the version ignores own', file: REF, edits: [["update(`${norm(own)}|${norm(fleeted)}`)", "update(`${norm(fleeted)}`)"]] },
  { id: 'ref8', description: 'an unquoted If-None-Match matches', file: REF, edits: [["if (ifNoneMatch === `\"${v}\"`) return", "if (ifNoneMatch === v || ifNoneMatch === `\"${v}\"`) return"]] },
  { id: 'ref9', description: 'the byte bound is 1 MiB', file: REF, edits: [["export const MAX_BYTES = 2 << 20;", "export const MAX_BYTES = 1 << 20;"]] },
  // ---- the case checks ----
  { id: 'val1', description: 'a status mismatch is accepted', file: V, edits: [["if (r.status !== e.status) { errors.push(", "if (false) { errors.push("]] },
  { id: 'val2', description: 'own is not compared', file: V, edits: [["if (e.own && !sameSet(own, e.own.map(keyOf)))", "if (false)"]] },
  { id: 'val3', description: 'fleeted is not compared', file: V, edits: [["if (e.fleeted && !sameSet(fleeted, e.fleeted.map(keyOf)))", "if (false)"]] },
  { id: 'val4', description: 'own outside fleeted is accepted', file: V, edits: [["if (!own.every((k) => fleeted.includes(k))) errors.push(", "if (false) errors.push("]] },
  { id: 'val5', description: 'a set compared as a subset only', file: V, edits: [["const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((k) => b.includes(k));", "const sameSet = (a, b) => a.every((k) => b.includes(k));"]] },
  { id: 'val6', description: 'the error code is not compared', file: V, edits: [["if (e.error && r.body?.error !== e.error) errors.push(", "if (false) errors.push("]] },
  { id: 'val7', description: 'the body is not checked against the schema', file: V, edits: [["if (!validateBody(b)) errors.push(", "if (false) errors.push("]] },
  { id: 'val8', description: 'the ETag is not compared', file: V, edits: [["if (r.headers?.etag !== `\"${b.version}\"`) errors.push(", "if (false) errors.push("]] },
  { id: 'val9', description: 'Cache-Control is not checked', file: V, edits: [["if (r.headers?.['cache-control'] !== 'no-store') errors.push(", "if (false) errors.push("]] },
  { id: 'val10', description: 'an unchanged version is accepted', file: V, edits: [["if (e.version_differs_from && b.version === captured[e.version_differs_from]) errors.push(", "if (false) errors.push("]] },
  { id: 'val11', description: 'a listed unfleeted receiver is accepted', file: V, edits: [["for (const n of e.not_in ?? []) if (own.includes(keyOf(n)) || fleeted.includes(keyOf(n))) errors.push(", "for (const n of e.not_in ?? []) if (false) errors.push("]] },
  { id: 'val12', description: 'a 304 body is accepted', file: V, edits: [["if (r.status === 304 && r.body !== null) errors.push(", "if (false) errors.push("]] },
  { id: 'val13', description: 'a missing required case is accepted', file: V, edits: [["if (!cases.some((c) => c.steps.some((s) => s.expect && test(s, c)))) fail(", "if (false) fail("]] },
  { id: 'val14', description: 'the key counts are not compared', file: V, edits: [["if (e.fleeted_count !== undefined && fleeted.length !== e.fleeted_count) errors.push(", "if (false) errors.push("]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-fleet-receivers.mjs', 'fleet-receivers-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', 'fleet-receivers-check.test.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: Math.max(300000, Number(process.env.MUTATION_TIMEOUT_MS) || 0) });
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
