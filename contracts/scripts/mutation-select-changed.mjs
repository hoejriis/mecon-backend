#!/usr/bin/env node
/**
 * Mutation check for the mutant selector (scripts/lib/select-changed.mjs). The selector decides which security
 * mutants a pull request runs, so each of its rules is broken once and select-changed.test.mjs must fail.
 * Run from contracts/:   node scripts/mutation-select-changed.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. A mutant counts as killed only when the
 * run names at least one failing test; a crash, a syntax error or a timeout is "inconclusive", never a kill. The
 * file is compared with its backup and restored in a `finally`. Any survivor, inconclusive mutant or failing control
 * makes the exit code non-zero.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const S = 'scripts/lib/select-changed.mjs';
const TEST = 'select-changed.test.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const ALL = [
  { id: 'sel1', description: 'a change to an `always` file does not select everything', file: S, edits: [['const hit = always.find((p) => changed.has(p));', 'const hit = undefined;']] },
  { id: 'sel2', description: 'a new file does not select its mutants', file: S, edits: [["    if (ranges === 'all') return true;\n", '']] },
  { id: 'sel3', description: 'a pattern that is not found is skipped', file: S, edits: [['return span === null || overlaps(ranges, span);', 'return span !== null && overlaps(ranges, span);']] },
  { id: 'sel4', description: 'a mutant is selected when any of its file changed, not only its lines', file: S, edits: [['return span === null || overlaps(ranges, span);', 'return true;']] },
  { id: 'sel5', description: 'overlap misses a hunk that covers only the last line of a pattern', file: S, edits: [['ranges.some(([c, d]) => a <= d && c <= b)', 'ranges.some(([c, d]) => a <= d && c <= a)']] },
  { id: 'sel6', description: 'a pure deletion marks no line', file: S, edits: [['count === 0 ? [start, start + 1]', 'count === 0 ? [start + 2, start + 1]']] },
  { id: 'sel7', description: 'a hunk with no count is read as zero lines', file: S, edits: [["h[2] === undefined ? 1 : Number(h[2])", "h[2] === undefined ? 0 : Number(h[2])"]] },
  { id: 'sel8', description: 'a new file is read as ordinary hunks', file: S, edits: [["      if (path) changed.set(path, isNew ? 'all' : changed.get(path) ?? []);", "      if (path) changed.set(path, changed.get(path) ?? []);"]] },
  { id: 'sel9', description: 'a deleted file is recorded as changed', file: S, edits: [["path = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\\//, '');", "path = line.slice(4).replace(/^b\\//, '');"]] },
  { id: 'sel10', description: 'a pattern spanning lines is taken as its first line only', file: S, edits: [["return [first, first + pattern.split('\\n').length - 1];", 'return [first, first];']] },
  { id: 'sel11', description: 'with no base, nothing runs', file: S, edits: [['  if (!base) return mutants;', '  if (!base) return [];']] },
  { id: 'sel12', description: 'a failed diff selects nothing', file: S, edits: [["    return mutants;\n  }\n  const changed = parseDiff", "    return [];\n  }\n  const changed = parseDiff"]] },
];

const MUTANTS = selectChanged(ALL, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: [repoPath('scripts/mutation-select-changed.mjs', ROOT), repoPath(TEST, ROOT)],
});
if (!MUTANTS.length) {
  console.log('no mutants in the changed code; nothing to run');
  process.exit(0);
}

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', TEST], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  const out = `${r.stdout}\n${r.stderr}`;
  const named = [...new Set([...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');
  return { status: r.status, signal: r.signal, named, out };
};

if (process.env.MUTATION_CHECK_ONLY) {
  let bad = 0;
  for (const mu of MUTANTS) for (const [from] of mu.edits) {
    const n = readFileSync(join(ROOT, mu.file), 'utf8').split(from).length - 1;
    if (n !== 1) { console.error(`${mu.id}: pattern occurs ${n} times`); bad++; }
  }
  console.log(`${MUTANTS.length} mutants, ${bad ? `${bad} bad patterns` : 'every pattern occurs once'}`);
  process.exit(bad ? 1 : 0);
}

console.log('control: unmutated tests');
const control = runTests();
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}

let killed = 0;
const survivors = [];
const inconclusive = [];
for (const mu of MUTANTS) {
  const path = join(ROOT, mu.file);
  const original = readFileSync(path, 'utf8');
  try {
    let text = original;
    for (const [from, to] of mu.edits) {
      if (text.split(from).length !== 2) throw new Error(`${mu.id}: pattern must occur exactly once`);
      text = text.replace(from, () => to);
    }
    writeFileSync(path, text);
    const r = runTests();
    if (r.named.length) { killed++; console.log(`killed       ${mu.id}  ${mu.description}  (by: ${r.named.join('; ')})`); }
    else if (r.status === 0) { survivors.push(mu.id); console.log(`SURVIVED     ${mu.id}  ${mu.description}`); }
    else { inconclusive.push(mu.id); console.log(`inconclusive ${mu.id}  ${mu.description}  (exit ${r.status}${r.signal ? `, ${r.signal}` : ''})`); }
  } finally {
    writeFileSync(path, original);
    if (readFileSync(path, 'utf8') !== original) { console.error(`${mu.file} was not restored`); process.exit(3); }
  }
}
const after = runTests();
console.log(`${killed} of ${MUTANTS.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === MUTANTS.length && after.status === 0 ? 0 : 1);
