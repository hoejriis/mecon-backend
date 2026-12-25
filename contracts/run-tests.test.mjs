// The reach map of scripts/lib/run-tests.mjs, on a tiny fixture (a module with two functions and a test file calling them).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lineOffsets, makeTestRunner } from './scripts/lib/run-tests.mjs';

const SRC = `export const f = (x) => {\n  return x + 1;\n};\nexport const g = (x) => {\n  return x * 2;\n};\n`;
const TESTS = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f, g } from './src.mjs';\n` +
  `test('uses f', () => { assert.equal(f(1), 2); });\ntest('uses g', () => { assert.equal(g(2), 4); });\n`;

const fixture = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'reach-fixture-'));
  try {
    writeFileSync(join(dir, 'src.mjs'), SRC);
    writeFileSync(join(dir, 'fixture.test.mjs'), TESTS);
    writeFileSync(join(dir, 'other.txt'), 'x');
    const runner = makeTestRunner('fixture.test.mjs', { reach: { files: ['src.mjs'], workers: 2 } });
    const control = await runner(dir);
    assert.equal(control.status, 0, control.out);
    await fn(runner, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('a test that calls f reaches an offset inside f, and a test that does not is left out', () => fixture((runner) => {
  assert.deepEqual(runner.testsReaching('src.mjs', SRC.indexOf('x + 1')), ['uses f']);
  assert.deepEqual(runner.testsReaching('src.mjs', SRC.indexOf('x * 2')), ['uses g']);
  assert.equal(runner.reachInfo.tests, 2);
}));

test('a mutant restricted to no tests is uncovered, not killed and not survived', () => fixture(async (runner, dir) => {
  const r = await runner.mutant(dir, { only: [] });
  assert.equal(r.uncovered, true);
  assert.deepEqual(r.named, []);
  assert.notEqual(r.status, 0);
}));

test('a restricted mutant runs only the listed tests', () => fixture(async (runner, dir) => {
  writeFileSync(join(dir, 'src.mjs'), SRC.replace('x * 2', 'x * 3')); // breaks only g
  const onlyF = await runner.mutant(dir, { only: ['uses f'] });
  assert.equal(onlyF.status, 0);
  assert.deepEqual(onlyF.named, []);
  const onlyG = await runner.mutant(dir, { only: ['uses g'] });
  assert.deepEqual(onlyG.named, ['uses g']);
}));

test('a file with no map answers null, meaning every test', () => fixture((runner) => {
  assert.equal(runner.testsReaching('other.txt', 0), null);
}));

test('a restricted run whose names match no test is a failed run naming no test, never a pass', () => fixture(async (runner, dir) => {
  const r = await runner.mutant(dir, { only: ['no such test'] });
  assert.equal(r.noTest, true);
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.named, []);
}));

test('testsReachingAny is the union over the offsets, and null with no offsets', () => fixture((runner) => {
  // The map fills as the workers finish, so its order varies.
  assert.deepEqual(runner.testsReachingAny('src.mjs', [SRC.indexOf('x + 1'), SRC.indexOf('x * 2')]).sort(), ['uses f', 'uses g']);
  assert.equal(runner.testsReachingAny('src.mjs', []), null);
}));

test('lineOffsets gives the first non-blank character of each line in the ranges, skipping blank lines', () => {
  const text = 'ab\n  cd\n\n   \nef';
  assert.deepEqual(lineOffsets(text, [[1, 2]]), [0, 5]);
  assert.deepEqual(lineOffsets(text, [[3, 5]]), [text.indexOf('ef')]);
  assert.deepEqual(lineOffsets(text, [[5, 9]]), [text.indexOf('ef')]);
});
