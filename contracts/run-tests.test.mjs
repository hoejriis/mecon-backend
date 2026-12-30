// The reach map of scripts/lib/run-tests.mjs, on a tiny fixture (a module with two functions and a test file calling them).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// A test file whose tests write their name to a log, so that the runs a mutant had can be read back.
const logged = async (tests, fn, opts) => {
  const dir = mkdtempSync(join(tmpdir(), 'order-fixture-'));
  try {
    const log = join(dir, 'log');
    writeFileSync(join(dir, 'src.mjs'), 'export const broken = "";\n');
    writeFileSync(join(dir, 'fixture.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { appendFileSync } from 'node:fs';\nimport { broken } from './src.mjs';\n` +
      `const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });\nlet warm = false;\n` +
      `appendFileSync(${JSON.stringify(log)}, '|');\n` +
      tests.map(([name, ms, body = '']) => `test('${name}', async () => { appendFileSync(${JSON.stringify(log)}, '${name} '); await sleep(${ms}); ${body} assert.ok(!broken.split(',').includes('${name}')); });\n`).join(''));
    const runner = makeTestRunner('fixture.test.mjs', opts);
    const control = await runner(dir);
    assert.equal(control.status, 0, control.out);
    const mutant = async (broken, o) => {
      const copy = mkdtempSync(join(tmpdir(), 'order-mutant-'));
      try {
        cpSync(dir, copy, { recursive: true });
        writeFileSync(join(copy, 'src.mjs'), `export const broken = "${broken}";\n`);
        writeFileSync(log, '');
        const r = await runner.mutant(copy, o);
        return { ...r, runs: readFileSync(log, 'utf8').split('|').map((x) => x.trim()).filter(Boolean) };
      } finally { rmSync(copy, { recursive: true, force: true }); }
    };
    await fn(mutant);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const DEAR = [['dear one', 230], ['cheap one', 0], ['dear two', 160], ['cheap two', 0], ['dear three', 300]];

test('the cheap tests run first and together, then each dear test by itself, the cheapest first while nothing is known', () => logged(DEAR, async (mutant) => {
  const r = await mutant('none of them');
  assert.equal(r.status, 0);
  assert.deepEqual(r.runs, ['cheap one cheap two', 'dear two', 'dear one', 'dear three']);
}));

test('a mutant stops at the first run that fails, and that test runs first among the dear ones for the next mutant', () => logged(DEAR, async (mutant) => {
  const first = await mutant('dear three');
  assert.deepEqual(first.named, ['dear three']);
  assert.equal(first.runs.filter((x) => x === 'dear three').length, 2, 'once for the mutant and once to see it pass alone');
  const next = await mutant('dear three');
  assert.deepEqual(next.runs, ['cheap one cheap two', 'dear three']);
}));

test('what killed a neighbour comes before what killed more mutants elsewhere', () => logged(DEAR, async (mutant) => {
  await mutant('dear one', { group: 'a' });
  for (let k = 0; k < 3; k++) await mutant('dear two', { group: 'b' });
  assert.deepEqual((await mutant('dear one', { group: 'a' })).runs, ['cheap one cheap two', 'dear one']);
  assert.deepEqual((await mutant('dear two', { group: 'c' })).runs, ['cheap one cheap two', 'dear two']);
}));

test('kills count per second: a quick test with one kill comes before a slow one with two', () => logged([['cheap', 0], ['slow', 1000], ['quick', 100]], async (mutant) => {
  await mutant('slow');
  await mutant('slow');
  await mutant('quick');
  assert.deepEqual((await mutant('none of them')).runs, ['cheap', 'quick', 'slow']);
}));

test('a test that fails alone on the unmutated code kills nothing by failing alone', () => logged([['warms up', 230, 'warm = true;'], ['needs the warm-up', 0, 'assert.ok(warm);']], async (mutant) => {
  const alive = await mutant('none of them');
  assert.equal(alive.status, 0, 'survives: the whole file passes');
  assert.deepEqual(alive.named, []);
  assert.deepEqual((await mutant('warms up')).named, ['warms up'], 'and the whole file still kills');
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
