// The reach map of scripts/lib/run-tests.mjs, on a tiny fixture (a module with two functions and a test file calling them).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lineOffsets, makeTestRunner, treeDigest } from './scripts/lib/run-tests.mjs';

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

// A test file whose tests write their name to a log, so that the runs a mutant had can be read back. Each test is given as
// [name, its duration in ms, its body]. The runner is told the duration, and no test takes that long: an order that
// depended on measured time would change on a loaded machine (Issues #575 and #608).
const logged = async (tests, fn, opts) => {
  const dir = mkdtempSync(join(tmpdir(), 'order-fixture-'));
  try {
    const log = join(dir, 'log');
    writeFileSync(join(dir, 'src.mjs'), 'export const broken = "";\n');
    writeFileSync(join(dir, 'fixture.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { appendFileSync } from 'node:fs';\nimport { broken } from './src.mjs';\n` +
      `let warm = false;\n` +
      `appendFileSync(${JSON.stringify(log)}, '|');\n` +
      tests.map(([name, , body = '']) => `test('${name}', async () => { appendFileSync(${JSON.stringify(log)}, '${name} '); ${body} assert.ok(!broken.split(',').includes('${name}')); });\n`).join(''));
    const durations = new Map(tests.map(([name, ms]) => [name, ms]));
    const runner = makeTestRunner('fixture.test.mjs', { durationOf: (name) => durations.get(name), ...opts });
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

test('with no durations given, a test is planned with the time it took', () => logged(
  [['quick', 0], ['slow', 0, 'await new Promise((r) => { setTimeout(r, 300); });']], async (mutant) => {
    const r = await mutant('none of them');
    // Load can only lengthen a test. `slow` takes 300 ms or more, so it is too dear to share a run until the file takes 15 s.
    assert.ok(r.runs.includes('slow'), JSON.stringify(r.runs));
    assert.ok(!r.runs.some((x) => x.includes('quick') && x.includes('slow')), JSON.stringify(r.runs));
  }, { durationOf: undefined }));

test('a near-free test slowed past the share of the control run still runs with the cheap ones', () => logged([['dear one', 230], ['cheap one', 25], ['dear two', 160], ['cheap two', 0], ['dear three', 300]], async (mutant) => {
  const r = await mutant('dear one');
  assert.deepEqual(r.runs, ['cheap one cheap two', 'dear two', 'dear one', 'dear one'], 'the killer runs once more alone');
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

// The reach map read in the control run (scripts/lib/reach-hooks.mjs): one run of the file, and what each test alone would show.
const reachOf = async (src, tests, opts = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'one-run-'));
  try {
    writeFileSync(join(dir, 'src.mjs'), src);
    writeFileSync(join(dir, 'fixture.test.mjs'), `import test from 'node:test';\nimport { spawnSync } from 'node:child_process';\nimport { appendFileSync } from 'node:fs';\nimport * as s from './src.mjs';\nappendFileSync(${JSON.stringify(join(dir, 'runs'))}, 'x');\n${tests}`);
    if (opts.child) writeFileSync(join(dir, 'child.mjs'), opts.child);
    const runner = makeTestRunner('fixture.test.mjs', { reach: { files: ['src.mjs'], workers: 2 } });
    const control = await runner(dir);
    assert.equal(control.status, 0, control.out);
    return { info: runner.reachInfo, runs: readFileSync(join(dir, 'runs'), 'utf8').length, at: (text) => runner.testsReaching('src.mjs', src.indexOf(text)) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('the control run itself gives the reach map, without a run per test', async () => {
  const r = await reachOf(SRC, `test('uses f', () => { s.f(1); });\ntest('uses g', () => { s.g(2); });\ntest('uses none', () => {});\n`);
  assert.equal(r.info.oneRun, true);
  assert.equal(r.runs, 1);
  assert.deepEqual([r.at('x + 1'), r.at('x * 2')], [['uses f'], ['uses g']]);
});

test('a function that V8 has optimised is still seen in every test that calls it', async () => {
  const src = `export const hot = (x) => x + 1;\nexport const loop = (n) => { let t = 0; for (let i = 0; i < n; i++) t = hot(t); return t; };\n`;
  const names = ['one', 'two', 'three', 'four'];
  const r = await reachOf(src, names.map((n) => `test('${n}', () => { s.loop(3000000); });\n`).join(''));
  assert.equal(r.info.oneRun, true);
  assert.deepEqual(r.at('x + 1'), names);
});

test('code that runs while the files load is reached by every test, and a function nobody called by none', async () => {
  const src = `const table = () => {\n  return [1];\n};\nexport const t = table();\nexport const outer = (x) => {\n  const inner = () => 7;\n  return x ? inner() : 0;\n};\n`;
  const r = await reachOf(src, `test('a', () => { s.outer(0); });\ntest('b', () => {});\n`);
  assert.equal(r.info.oneRun, true);
  assert.deepEqual(r.at('return [1]'), ['a', 'b']);
  assert.deepEqual(r.at('const inner'), ['a']);
  assert.deepEqual(r.at('7'), []);
});

test('what a process started by a test executes counts for that test only', async () => {
  const r = await reachOf(SRC, `test('does not', () => {});\ntest('starts one', () => { spawnSync(process.execPath, ['child.mjs']); });\ntest('nor this', () => {});\n`,
    { child: `import { f } from './src.mjs';\nf(1);\n` });
  assert.equal(r.info.oneRun, true);
  assert.deepEqual(r.at('x + 1'), ['starts one']);
});

test('a kill found with the map of the control run is checked by that test alone, not by a run of the whole file', () => logged(DEAR, async (mutant) => {
  const r = await mutant('dear two');
  assert.deepEqual(r.named, ['dear two']);
  assert.equal(r.runs.at(-1), 'dear two');
  assert.ok(r.runs.every((x) => x.split(' ').length < DEAR.length), JSON.stringify(r.runs));
}, { reach: { files: ['src.mjs'] } }));

test('tests inside a test, or two of one name, give no map in one run, so each test is run alone', async () => {
  const sleep = 'const nap = () => new Promise((r) => { setTimeout(r, 50); });\n';
  const overlap = await reachOf(SRC, `${sleep}test('group', { concurrency: true }, async (t) => { await Promise.all([t.test('x', async () => { await nap(); s.f(1); }), t.test('y', async () => { await nap(); s.g(1); })]); });\n`);
  assert.equal(overlap.info.oneRun, false);
  const twins = await reachOf(SRC, `test('twin', () => { s.f(1); });\ntest('twin', () => { s.g(1); });\n`);
  assert.equal(twins.info.oneRun, false);
  assert.ok(twins.runs > 1);
});

test('a digest of the files changes with a file, its name or a new one, and leaves node_modules out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'digest-'));
  try {
    writeFileSync(join(dir, 'a'), 'x');
    const first = treeDigest(dir);
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'm'), 'x');
    assert.equal(treeDigest(dir), first);
    writeFileSync(join(dir, 'a'), 'y');
    assert.notEqual(treeDigest(dir), first);
    writeFileSync(join(dir, 'a'), 'x');
    assert.equal(treeDigest(dir), first);
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b'), '');
    assert.notEqual(treeDigest(dir), first);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
