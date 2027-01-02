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
  { id: 'sel1', description: 'a change to an `always` file does not select everything', file: S, edits: [['for (const p of always.filter((x) => changed.has(x))) {', 'for (const p of []) {']] },
  { id: 'sel2', description: 'a new file does not select its mutants', file: S, edits: [["    if (ranges === 'all') return true;\n", '']] },
  { id: 'sel3', description: 'a pattern that is not found is skipped', file: S, edits: [['return span === null || overlaps(ranges, span);', 'return span !== null && overlaps(ranges, span);']] },
  { id: 'sel4', description: 'a mutant is selected when any of its file changed, not only its lines', file: S, edits: [['return span === null || overlaps(ranges, span);', 'return true;']] },
  { id: 'sel5', description: 'overlap misses a hunk that covers only the last line of a pattern', file: S, edits: [['ranges.some(([c, d]) => a <= d && c <= b)', 'ranges.some(([c, d]) => a <= d && c <= a)']] },
  { id: 'sel6', description: 'a pure deletion marks no line', file: S, edits: [['count === 0 ? [start, start + 1]', 'count === 0 ? [start + 2, start + 1]']] },
  { id: 'sel7', description: 'a hunk with no count is read as zero lines', file: S, edits: [["h[2] === undefined ? 1 : Number(h[2])", "h[2] === undefined ? 0 : Number(h[2])"]] },
  { id: 'sel8', description: 'a new file is read as ordinary hunks', file: S, edits: [["      if (path) changed.set(path, isNew ? 'all' : changed.get(path) ?? []);", "      if (path) changed.set(path, changed.get(path) ?? []);"]] },
  { id: 'sel9', description: 'a deleted file is recorded as changed', file: S, edits: [["path = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\\//, '');", "path = line.slice(4).replace(/^b\\//, '');"]] },
  { id: 'sel10', description: 'a pattern spanning lines is taken as its first line only', file: S, edits: [["return [first, first + pattern.split('\\n').length - 1];", 'return [first, first];']] },
  { id: 'sel11', description: 'with no base, nothing runs', file: S, edits: [['  if (!base) return whole(false);', '  if (!base) return [];']] },
  { id: 'sel12', description: 'a failed diff selects nothing', file: S, edits: [["    return whole(true);\n  }\n  const changed = parseDiff", "    return [];\n  }\n  const changed = parseDiff"]] },
  // The list rule: a change to a script's own mutant list selects only the entries it touches.
  { id: 'sel13', description: 'the list rule applies to any always file, not only the script', file: S, edits: [['const own = p === self ? changedEntries(contentOf(p), changed.get(p), known) : null;', 'const own = changedEntries(contentOf(p), changed.get(p), known);']] },
  { id: 'sel14', description: 'a change before the first entry counts as inside the list', file: S, edits: [['ranges.some(([a, b]) => a < first || b > span[1])', 'ranges.some(([a, b]) => b > span[1])']] },
  { id: 'sel15', description: 'a change after the list counts as inside it', file: S, edits: [['ranges.some(([a, b]) => a < first || b > span[1])', 'ranges.some(([a, b]) => a < first)']] },
  { id: 'sel16', description: 'the list span takes in its opening and closing lines', file: S, edits: [['return close < 0 ? null : [open + 2, close];', 'return close < 0 ? null : [open + 1, close + 1];']] },
  { id: 'sel17', description: 'an entry is only its first line', file: S, edits: [['k + 1 < starts.length ? starts[k + 1][0] - 1 : span[1]', 'n']] },
  { id: 'sel18', description: 'changed entries are not selected', file: S, edits: [['    if (entries.has(idOf(m))) return true;\n', '']] },
  { id: 'sel19', description: 'any first always entry counts as the script itself', file: S, edits: [['always.length && /(^|\\/)mutation-[^/]+\\.mjs$/.test(always[0]) ? always[0] : null', 'always.length ? always[0] : null']] },
  // The list must be read whole: every top-level line an entry, every id once and a real mutant.
  { id: 'sel22', description: 'a top-level line that is no entry is skipped', file: S, edits: [['    if (!m) return null;\n', '    if (!m) continue;\n']] },
  { id: 'sel23', description: 'an id that occurs twice keeps the later span', file: S, edits: [['    if (spans.has(id)) return null;\n', '']] },
  { id: 'sel24', description: 'an entry whose id is not a mutant of the script is taken', file: S, edits: [['  if (known && [...spans.keys()].some((id) => !known.has(id))) return null;\n', '']] },
  { id: 'sel25', description: 'the ids given to selectFrom are not used for the check', file: S, edits: [['changedEntries(contentOf(p), changed.get(p), known)', 'changedEntries(contentOf(p), changed.get(p))']] },
  // Narrow paths: handed back as reach only when the script asked for them.
  { id: 'sel20', description: 'every always path narrows, asked or not', file: S, edits: [["else if (narrow.includes(p) && changed.get(p) !== 'all') reach.set", "else if (changed.get(p) !== 'all') reach.set"]] },
  { id: 'sel21', description: 'a new narrow file narrows instead of selecting everything', file: S, edits: [["else if (narrow.includes(p) && changed.get(p) !== 'all') reach.set", "else if (narrow.includes(p)) reach.set"]] },
  // Wide: a selection of every mutant says so (device management samples it on a pull request); a narrower one does not.
  { id: 'sel26', description: 'a selection of every mutant is not marked wide', file: S, edits: [['reach: new Map(), wide: true };', 'reach: new Map(), wide: false };']] },
  { id: 'sel27', description: 'a selection by changed lines is marked wide', file: S, edits: [["reach, wide: false };", "reach, wide: true };"]] },
  // The cap on the mutants reached through a changed test or helper.
  { id: 'sel28', description: 'the reached mutants are never capped', file: S, edits: [['if (extra.length <= cap) return extra;', 'return extra;']] },
  { id: 'sel29', description: 'a reach of exactly the cap plus one is let through', file: S, edits: [['if (extra.length <= cap) return extra;', 'if (extra.length <= cap + 1) return extra;']] },
  { id: 'sel30', description: 'the cap ignores the seed and takes the first of the list', file: S, edits: [['ranked.slice(0, cap).map(([, m]) => m)', 'extra.slice(0, cap)']] },
  { id: 'sel31', description: 'the cap rounds down', file: S, edits: [['Math.ceil(total / every)', 'Math.floor(total / every)']] },
  { id: 'sel32', description: 'the cap hands back hash order instead of list order', file: S, edits: [['return extra.filter((m) => kept.has(m));', 'return [...kept];']] },
  // The merge-train candidate.
  { id: 'sel33', description: 'a candidate does not sample', file: S, edits: [["(env.GITHUB_EVENT_NAME === 'pull_request' || isCandidate(env))", "env.GITHUB_EVENT_NAME === 'pull_request'"]] },
  { id: 'sel34', description: 'a push to any branch counts as a candidate', file: S, edits: [["Boolean(env.GITHUB_REF?.startsWith('refs/heads/train/'))", 'true']] },
  { id: 'sel35', description: 'a candidate keeps the always files, so a changed test runs every mutant', file: S, edits: [['always: candidate ? [] : always', 'always']] },
  { id: 'sel36', description: 'a pull request with a changed test is sampled too', file: S, edits: [['if (!candidate && byRest.selected.length === mutants.length) return null;', '']] },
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
