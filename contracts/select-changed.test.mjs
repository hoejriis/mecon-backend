import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linesOf, parseDiff, selectChanged, selectFrom } from './scripts/lib/select-changed.mjs';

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
