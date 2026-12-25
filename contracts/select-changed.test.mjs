import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedEntries, entrySpans, linesOf, listSpan, parseDiff, selectChanged, selectFrom } from './scripts/lib/select-changed.mjs';

const FILE = 'contracts/model.mjs';
const CONTENT = ['line 1', 'line 2', 'const a = 1;', 'line 4', 'const b = 2;', 'line 6', 'line 7', 'line 8'].join('\n');
const M = (id, pattern, file = FILE) => ({ id, file, pattern });
const opts = (changed, always = []) => ({
  changed, always,
  contentOf: () => CONTENT,
  fileOf: (m) => m.file,
  patternsOf: (m) => [m.pattern],
});
const ids = (r) => r.selected.map((m) => m.id);

const diff = (path, hunks, { isNew = false } = {}) => [
  `diff --git a/${path} b/${path}`,
  ...(isNew ? ['new file mode 100644', '--- /dev/null'] : [`--- a/${path}`]),
  `+++ b/${path}`,
  ...hunks,
].join('\n');

test('parseDiff reads changed line ranges in the new file', () => {
  const c = parseDiff(diff(FILE, ['@@ -3 +3 @@', '-x', '+y', '@@ -10,0 +11,2 @@', '+a', '+b']));
  assert.deepEqual(c.get(FILE), [[3, 3], [11, 12]]);
});

test('parseDiff marks a new file as all changed', () => {
  assert.equal(parseDiff(diff('contracts/new.mjs', ['@@ -0,0 +1,3 @@', '+a', '+b', '+c'], { isNew: true })).get('contracts/new.mjs'), 'all');
});

test('parseDiff marks the two lines a pure deletion sat between', () => {
  assert.deepEqual(parseDiff(diff(FILE, ['@@ -5,2 +4,0 @@', '-x', '-y'])).get(FILE), [[4, 5]]);
});

test('parseDiff ignores a deleted file', () => {
  const text = ['diff --git a/gone.mjs b/gone.mjs', 'deleted file mode 100644', '--- a/gone.mjs', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b'].join('\n');
  assert.equal(parseDiff(text).size, 0);
});

test('linesOf gives the first and last line of a pattern, or null', () => {
  assert.deepEqual(linesOf(CONTENT, 'const a = 1;'), [3, 3]);
  assert.deepEqual(linesOf(CONTENT, 'line 4\nconst b = 2;'), [4, 5]);
  assert.equal(linesOf(CONTENT, 'nowhere'), null);
});

test('a mutant whose edit is on a changed line is selected; one beside the hunk is not', () => {
  const r = selectFrom([M('on', 'const a = 1;'), M('beside', 'const b = 2;')], opts(new Map([[FILE, [[3, 3]]]])));
  assert.deepEqual(ids(r), ['on']);
});

test('a hunk overlapping only part of a multi-line pattern selects it', () => {
  const r = selectFrom([M('multi', 'line 4\nconst b = 2;')], opts(new Map([[FILE, [[5, 6]]]])));
  assert.deepEqual(ids(r), ['multi']);
});

test('a mutant in a file the change did not touch is not selected', () => {
  assert.deepEqual(ids(selectFrom([M('other', 'const a = 1;', 'contracts/other.mjs')], opts(new Map([[FILE, [[3, 3]]]])))), []);
});

test('every mutant of a new file is selected', () => {
  assert.deepEqual(ids(selectFrom([M('a', 'const a = 1;'), M('b', 'const b = 2;')], opts(new Map([[FILE, 'all']])))), ['a', 'b']);
});

test('a mutant whose pattern is not found is selected, so the script reports it', () => {
  assert.deepEqual(ids(selectFrom([M('lost', 'gone;')], opts(new Map([[FILE, [[8, 8]]]])))), ['lost']);
});

test('a change to an `always` file (a test or the script) selects every mutant', () => {
  const r = selectFrom([M('a', 'const a = 1;'), M('x', 'const a = 1;', 'contracts/other.mjs')], opts(new Map([['contracts/model.test.mjs', [[1, 1]]]]), ['contracts/model.test.mjs']));
  assert.deepEqual(ids(r), ['a', 'x']);
  assert.match(r.reason, /model\.test\.mjs changed/);
});

test('no change at all selects nothing', () => {
  assert.deepEqual(ids(selectFrom([M('a', 'const a = 1;')], opts(new Map()))), []);
});

test('without MUTATION_BASE every mutant runs and git is not read', () => {
  const all = [M('a', 'x'), M('b', 'y')];
  assert.equal(selectChanged(all, { fileOf: (m) => m.file, patternsOf: (m) => [m.pattern], env: {}, log: () => assert.fail('no log expected') }), all);
});

test('a base git cannot diff against selects every mutant and says so', () => {
  const all = [M('a', 'x')];
  const lines = [];
  const got = selectChanged(all, { fileOf: (m) => m.file, patternsOf: (m) => [m.pattern], env: { MUTATION_BASE: '0000000000000000000000000000000000000bad' }, log: (s) => lines.push(s) });
  assert.equal(got, all);
  assert.match(lines.join('\n'), /cannot diff against .*every mutant runs/);
});

// A script's own file: lines 1-2 code, 3 opens the list, 4-8 entries (one over two lines, one with an `id:` key), 9 closes it, 10 code.
const SELF = 'contracts/scripts/mutation-model.mjs';
const SCRIPT = [
  "import x from 'y';",
  '// header',
  'const MUTANTS = [',
  "  M('a1', 'first', R, 'const a = 1;', 'const a = 2;'),",
  "  M('a2', 'second', R,",
  "    'const b = 2;', 'const b = 3;'),",
  "  { id: 'a3', description: 'third', file: R, edits: [['line 4', 'line 5']] },",
  "  M('a4', 'fourth', R, 'line 6', 'line 7'),",
  '];',
  'run(MUTANTS);',
].join('\n');
const E = (id) => ({ id, file: FILE, pattern: 'not in the change' });
const selfOpts = (ranges, extra = {}) => ({
  changed: new Map([[SELF, ranges]]),
  always: [SELF, 'contracts/model.test.mjs'],
  contentOf: (f) => (f === SELF ? SCRIPT : CONTENT),
  fileOf: (m) => m.file,
  patternsOf: (m) => [m.pattern],
  ...extra,
});
const ALL4 = ['a1', 'a2', 'a3', 'a4'].map(E);

test('listSpan is the lines strictly inside the mutant list', () => {
  assert.deepEqual(listSpan(SCRIPT), [4, 8]);
  assert.equal(listSpan('const X = [\n];'), null);
  assert.equal(listSpan('const MUTANTS = [\n  M(1),'), null);
});

test('entrySpans gives each entry its lines, up to the next entry', () => {
  assert.deepEqual([...entrySpans(SCRIPT, [4, 8])], [['a1', [4, 4]], ['a2', [5, 6]], ['a3', [7, 7]], ['a4', [8, 8]]]);
});

test('changedEntries names the entries a change inside the list touches', () => {
  assert.deepEqual([...changedEntries(SCRIPT, [[6, 7]])], ['a2', 'a3']);
  assert.deepEqual([...changedEntries(SCRIPT, [[8, 8]])], ['a4']);
});

test('changedEntries is null for a change outside the list, on its brackets, or a new file', () => {
  assert.equal(changedEntries(SCRIPT, [[10, 10]]), null);
  assert.equal(changedEntries(SCRIPT, [[2, 2]]), null);
  assert.equal(changedEntries(SCRIPT, [[3, 3]]), null);
  assert.equal(changedEntries(SCRIPT, [[9, 9]]), null);
  assert.equal(changedEntries(SCRIPT, [[5, 5], [10, 10]]), null);
  assert.equal(changedEntries(SCRIPT, 'all'), null);
});

test('a change before the first entry of the list is not inside an entry', () => {
  const s = SCRIPT.replace("const MUTANTS = [\n", "const MUTANTS = [\n  // a note\n");
  assert.equal(changedEntries(s, [[4, 4]]), null);
});

test('a change to entries of the script\'s own list selects only those entries', () => {
  const r = selectFrom(ALL4, selfOpts([[5, 5]]));
  assert.deepEqual(ids(r), ['a2']);
  assert.match(r.reason, /1 changed list entries/);
});

test('a change to the script outside its list selects every mutant', () => {
  assert.deepEqual(ids(selectFrom(ALL4, selfOpts([[5, 5], [10, 10]]))), ['a1', 'a2', 'a3', 'a4']);
});

test('the list rule is for the script\'s own file only: another always file inside the same lines selects every mutant', () => {
  const o = selfOpts([[5, 5]]);
  o.changed = new Map([['contracts/model.test.mjs', [[5, 5]]]]);
  assert.deepEqual(ids(selectFrom(ALL4, o)), ['a1', 'a2', 'a3', 'a4']);
});

test('a list change next to a test change still selects every mutant', () => {
  const o = selfOpts([[5, 5]]);
  o.changed.set('contracts/model.test.mjs', [[1, 1]]);
  assert.deepEqual(ids(selectFrom(ALL4, o)), ['a1', 'a2', 'a3', 'a4']);
});

test('a narrow path that changed is handed back as reach, not a reason to select everything', () => {
  const o = selfOpts([[5, 5]], { narrow: ['contracts/model.test.mjs'] });
  o.changed.set('contracts/model.test.mjs', [[1, 2]]);
  const r = selectFrom(ALL4, o);
  assert.deepEqual(ids(r), ['a2']);
  assert.deepEqual([...r.reach], [['contracts/model.test.mjs', [[1, 2]]]]);
});

test('a narrow path that is a new file selects every mutant', () => {
  const o = selfOpts([[5, 5]], { narrow: ['contracts/model.test.mjs'] });
  o.changed.set('contracts/model.test.mjs', 'all');
  assert.deepEqual(ids(selectFrom(ALL4, o)), ['a1', 'a2', 'a3', 'a4']);
});

test('a change that selects every mutant still hands back reach, empty', () => {
  // The device management script reads reach.size on every result; the early return once left it undefined.
  for (const [path, ranges, narrow] of [['contracts/model.test.mjs', [[1, 1]], []], ['contracts/model.test.mjs', 'all', ['contracts/model.test.mjs']]]) {
    const o = selfOpts([[5, 5]], { narrow });
    o.changed.set(path, ranges);
    const r = selectFrom(ALL4, o);
    assert.deepEqual(ids(r), ['a1', 'a2', 'a3', 'a4']);
    assert.ok(r.reach instanceof Map);
    assert.equal(r.reach.size, 0);
    assert.equal(r.wide, true);  // the device management script runs a wide selection as a sample on a pull request
  }
});

test('a selection by changed lines or by reach is not wide', () => {
  // Only a selection of every mutant becomes a sample: changed lines, list entries and narrow paths keep their selection.
  const own = selfOpts([[5, 5]]);
  assert.equal(selectFrom(ALL4, own).wide, false);
  const narrow = selfOpts([[5, 5]], { narrow: ['contracts/model.test.mjs'] });
  narrow.changed.set('contracts/model.test.mjs', [[1, 1]]);
  const r = selectFrom(ALL4, narrow);
  assert.equal(r.reach.size, 1);
  assert.equal(r.wide, false);
});

test('without detail, narrow is not applied: a change to a narrow path selects every mutant', () => {
  // selectChanged passes narrow on only with detail, so a script that cannot use reach never narrows.
  const o = selfOpts([[5, 5]]);
  o.changed.set('contracts/model.test.mjs', [[1, 2]]);
  assert.deepEqual(ids(selectFrom(ALL4, o)), ['a1', 'a2', 'a3', 'a4']);
});

test('the first always entry counts as the script only when it is a mutation script', () => {
  // A test file listed first, with a list-shaped change: it is no script, so it selects every mutant.
  const o = selfOpts([[5, 5]], { contentOf: () => SCRIPT });
  o.always = ['contracts/model.test.mjs', SELF];
  o.changed = new Map([['contracts/model.test.mjs', [[5, 5]]]]);
  assert.deepEqual(ids(selectFrom(ALL4, o)), ['a1', 'a2', 'a3', 'a4']);
});

test('with detail and no MUTATION_BASE every mutant runs, with no reach', () => {
  const all = [M('a', 'x')];
  const got = selectChanged(all, { fileOf: (m) => m.file, patternsOf: (m) => [m.pattern], detail: true, env: {}, log: () => {} });
  assert.equal(got.selected, all);
  assert.equal(got.reach.size, 0);
});

test('a top-level list line that is not an M( or { id: entry makes the shape unreadable: every mutant runs', () => {
  const s = SCRIPT.replace("  M('a4', 'fourth', R, 'line 6', 'line 7'),", "  v('a4', 'fourth'),");
  assert.equal(entrySpans(s, listSpan(s)), null);
  assert.equal(changedEntries(s, [[4, 4]]), null);
});

test('an id that occurs twice in the list makes the shape unreadable: every mutant runs', () => {
  const s = SCRIPT.replace("M('a4',", "M('a1',");
  assert.equal(entrySpans(s, listSpan(s)), null);
  assert.equal(changedEntries(s, [[4, 4]]), null);
});

test('an id in the list that is not one of the script\'s mutants makes the shape unreadable', () => {
  assert.equal(changedEntries(SCRIPT, [[4, 4]], new Set(['a1', 'a2', 'a3'])), null);
  assert.deepEqual([...changedEntries(SCRIPT, [[4, 4]], new Set(['a1', 'a2', 'a3', 'a4']))], ['a1']);
});

test('selectFrom checks the list against the ids it is given: a phantom entry selects every mutant', () => {
  assert.deepEqual(ids(selectFrom(ALL4.slice(0, 3), selfOpts([[5, 5]]))), ['a1', 'a2', 'a3']);
  assert.deepEqual(ids(selectFrom(ALL4.slice(0, 3), selfOpts([[5, 5]], { allIds: ['a1', 'a2', 'a3', 'a4'] }))), ['a2']);
});
