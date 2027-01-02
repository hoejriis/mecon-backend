/**
 * Shared test runner of the mutation scripts.
 *
 * `makeTestRunner(file)` returns `runTests(cwd)`, which runs the whole test file and answers
 * { status, signal, named, out }, `named` being the names of the tests that failed. It also has `runner.mutant(cwd)`, used for a
 * mutant, which answers the same but stops sooner and never answers "killed" without naming a failing test:
 *   - the run is stopped as soon as one test has failed (a kill needs one failing test, not all of them);
 *   - its tests run in several short runs, the next only when the last passed: the cheap ones together, then the others by
 *     kills per second so far (see `plan`). All the runs together run every test once, so a mutant that survives has been run
 *     against every test.
 * The run is a process group, so stopping it or the timeout stops the test processes it started as well.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const FAILED = /^✖ (.+?) \(/gm;
const PASSED = /^✔ (.+?) \(([\d.]+)ms\)/gm;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const named = (out) => [...new Set([...out.matchAll(FAILED)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');

// A test run longer than this is stopped and its mutant counts as inconclusive. MUTATION_TIMEOUT_MS raises it where a
// large check file runs on a busy runner (the device management shards set it in CI); it never lowers below 300 s.
const RUN_TIMEOUT_MS = Math.max(300000, Number(process.env.MUTATION_TIMEOUT_MS) || 0);

// A runner started from inside `node --test` (as the unit tests of this file do) must not hand its children the parent's test context.
const childEnv = (extra) => { const e = { ...process.env, ...extra }; delete e.NODE_TEST_CONTEXT; return e; };

const run = (cwd, file, { only = [], skip = [], stopAtFirstFailure = false, timeoutMs = RUN_TIMEOUT_MS, env, preload } = {}) => new Promise((done) => {
  // The file is run directly (not through `node --test`, which reports a file only when it ends), so that a failing test is seen as it fails.
  const args = [...(preload ? ['--import', preload] : []), '--test-reporter=spec'];
  for (const n of only) args.push('--test-name-pattern', `^${escape(n)}$`);
  for (const n of skip) args.push('--test-skip-pattern', `^${escape(n)}$`);
  args.push(file);
  const child = spawn('node', args, { cwd, detached: true, env: childEnv(env) });
  let out = '';
  let stopped = false;
  const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
  const onData = (d) => {
    out += d;
    if (stopAtFirstFailure && !stopped && named(out).length) { stopped = true; stop(); }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const timer = setTimeout(stop, timeoutMs);
  child.on('close', (status, signal) => {
    clearTimeout(timer);
    stop(); // anything of the group still running
    const failed = named(out);
    // A run restricted to named tests that ran none of them (a name that matches no test) proves nothing: it is a
    // failed run that names no test, so a mutant counts as inconclusive, never as survived or killed.
    if (only.length && !stopped && status === 0 && !/^[✔✖] /m.test(out)) {
      done({ status: 1, signal: null, named: [], out: `${out}\nno test matched the names it was run with`, noTest: true });
      return;
    }
    // a run stopped here because a test had failed is a failed run with that test named
    done({ status: stopped ? 1 : status, signal: stopped ? null : signal, named: failed, out });
  });
});

/** What `node --test` would say of a file that fails to load: a crash names no test, and the old classification is kept. */
const classifyCrash = async (cwd, file, r) => {
  if (r.status === 0 || r.named.length || r.signal || r.noTest) return r;
  return runViaTestRunner(cwd, file);
};

const runViaTestRunner = (cwd, file) => new Promise((done) => {
  const child = spawn('node', ['--test', '--test-reporter=spec', file], { cwd, detached: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, RUN_TIMEOUT_MS);
  child.on('close', (status, signal) => { clearTimeout(timer); done({ status, signal, named: named(out), out }); });
});

/**
 * The innermost V8 range of a function list that contains `offset`, as its count. Ranges are nested (a function's first range is
 * the whole function, block ranges inside it), so the innermost is the containing range with the smallest span.
 */
export const innermostCount = (functions, offset) => {
  let best = null;
  for (const f of functions) for (const r of f.ranges) {
    if (offset < r.startOffset || offset >= r.endOffset) continue;
    if (!best || r.endOffset - r.startOffset <= best.endOffset - best.startOffset) best = r;
  }
  return best ? best.count : 0;
};

/** What V8 wrote into `dir`, one file per process: the function lists of each wanted file. */
const readCoverage = (cwd, dir, wanted) => {
  const cov = new Map(wanted.map((w) => [w, []]));
  let files;
  try { files = readdirSync(dir); } catch { return cov; } // no process wrote there
  for (const f of files) {
    let json;
    try { json = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
    for (const e of json.result ?? []) for (const w of wanted) if (e.url === urlOf(cwd, w)) cov.get(w).push(e.functions);
  }
  return cov;
};
const urlOf = (cwd, w) => pathToFileURL(realpathSync(resolve(cwd, w))).href;

/** Runs one test alone with V8 coverage on; answers { ok, cov: Map<file, functions[]> } for the wanted files. */
const coverOne = async (cwd, file, name, wanted) => {
  const dir = mkdtempSync(join(tmpdir(), 'reach-'));
  try {
    const r = await run(cwd, file, { only: [name], env: { NODE_V8_COVERAGE: dir } });
    return { ok: r.status === 0 && !r.named.length, cov: readCoverage(cwd, dir, wanted) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

/**
 * The control run and the reach map in one run of the file: lib/reach-hooks.mjs, loaded before the tests, reads V8's counts
 * after each of them. Answers { r, reach }; `reach` is null when the run gives no sound map (a list
 * of tests other than the one the reporter named: tests inside a test, or two of one name), and then each test is run alone (buildReach).
 */
const HOOKS = new URL('./reach-hooks.mjs', import.meta.url).href;
const controlWithReach = async (cwd, file, wanted) => {
  const dir = mkdtempSync(join(tmpdir(), 'reach-'));
  try {
    const out = join(dir, 'tests.json');
    const r = await run(cwd, file, { preload: HOOKS, env: { REACH_OUT: out, REACH_CHILDREN: join(dir, 'children'), REACH_FILES: JSON.stringify(wanted.map((w) => urlOf(cwd, w))) } });
    let got;
    try { got = JSON.parse(readFileSync(out, 'utf8')); } catch { return { r, reach: null }; }
    const names = [...r.out.matchAll(PASSED)].map((m) => m[1]);
    const seen = got.tests.map(([n]) => n);
    if (new Set(seen).size !== seen.length || [...names].sort().join('\n') !== [...seen].sort().join('\n')) return { r, reach: null };
    const lists = (entries, w) => entries.filter(([url]) => url === urlOf(cwd, w)).map(([, fns]) => fns.map((ranges) => ({ ranges: ranges.map(([startOffset, endOffset, count]) => ({ startOffset, endOffset, count })) })));
    const reach = new Map(got.tests.map(([name, entries], k) => {
      const children = readCoverage(cwd, join(dir, 'children', String(k)), wanted);
      return [name, { cov: new Map(wanted.map((w) => [w, [...lists(got.loaded, w), ...lists(entries, w), ...children.get(w)]])) }];
    }));
    return { r, reach };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

/** The reach map, one process per test: for each wanted file, a function offset -> names of the tests that executed that offset. */
const buildReach = async (cwd, file, names, wanted, workers) => {
  const results = new Map();
  const queue = [...names];
  await Promise.all(Array.from({ length: Math.max(1, workers) }, async () => {
    while (queue.length) { const n = queue.shift(); results.set(n, await coverOne(cwd, file, n, wanted)); }
  }));
  return results;
};

/**
 * The offsets (string indices) of the first non-blank character of each line of `content` in `ranges` (1-based,
 * inclusive line ranges), for asking the reach map which tests executed those lines. Blank lines have none.
 */
export const lineOffsets = (content, ranges) => {
  const starts = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') starts.push(i + 1);
  const out = [];
  for (const [a, b] of ranges) for (let n = Math.max(1, a); n <= Math.min(b, starts.length); n++) {
    const end = n < starts.length ? starts[n] - 1 : content.length;
    const line = content.slice(starts[n - 1], end);
    const k = line.search(/\S/);
    if (k >= 0) out.push(starts[n - 1] + k);
  }
  return out;
};

/** A digest of every file under `dir` but node_modules: the same before and after a run that must leave the real files alone. */
export const treeDigest = (dir) => {
  const h = createHash('sha256');
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(d, e.name);
      if (e.name === 'node_modules') continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { const body = readFileSync(p); h.update(`${relative(dir, p)}\0${body.length}\0`).update(body); }
    }
  };
  walk(dir);
  return h.digest('hex');
};

/** `durationOf(name, ms)` answers the duration a test is planned with, given the one measured in the control run (the default). */
export const makeTestRunner = (file, { reach, durationOf = (name, ms) => ms } = {}) => {
  let reachResults = null; // test name -> { ok, cov }; no `ok` when the test was not run alone
  const reachFiles = reach?.files ?? [];
  const reachWorkers = reach?.workers ?? (Number(process.env.MUTATION_WORKERS) || 4);
  const kills = new Map(); // test name -> how many mutants it killed
  const groupKills = new Map(); // group -> (test name -> how many mutants of the group it killed)
  const cost = new Map(); // test name -> its duration in ms (`durationOf`)
  const aloneOk = new Map(); // test name -> a promise: does it pass alone on the unmutated code?
  let controlDir = null;
  const runTests = async (cwd) => {
    const t0 = Date.now();
    const first = reachFiles.length && !reachResults ? await controlWithReach(cwd, file, reachFiles) : { r: await run(cwd, file), reach: null };
    const r = await classifyCrash(cwd, file, first.r);
    if (r.status === 0) controlDir ??= cwd;
    if (r.status === 0) for (const m of r.out.matchAll(PASSED)) cost.set(m[1], durationOf(m[1], Number(m[2])));
    if (r.status === 0 && reachFiles.length && !reachResults) {
      reachResults = first.reach ?? await buildReach(cwd, file, [...cost.keys()], reachFiles, reachWorkers);
      runTests.reachInfo = { ms: Date.now() - t0, tests: reachResults.size, oneRun: first.reach !== null, failedAlone: [...reachResults].filter(([, v]) => v.ok === false).map(([n]) => n) };
    }
    return r;
  };
  /** Names of the tests that executed `offset` (a string index, as V8 counts) of `fileRel`; null = all tests (no map for that file). */
  runTests.testsReaching = (fileRel, offset) => runTests.testsReachingAny(fileRel, [offset]);
  /** Names of the tests that executed any of `offsets` of `fileRel`; null = all tests (no map for that file, or no offset). */
  runTests.testsReachingAny = (fileRel, offsets) => {
    if (!reachResults || !reachFiles.includes(fileRel) || !offsets.length) return null;
    const out = [];
    for (const [name, v] of reachResults) {
      // a test that failed when run alone has no trustworthy coverage: it stays in, as the safe side
      if (v.ok === false || v.cov.get(fileRel).some((fns) => offsets.some((o) => innermostCount(fns, o) > 0))) out.push(name);
    }
    return out;
  };
  // The order of a mutant's tests, as runs of a bounded cost, each a process of its own (starting one costs a fraction of a
  // second). First every test that costs next to nothing, together. Then the others, those that killed the most per
  // second first: the kills of mutants of the same `group` (neighbours in the list, which break the same rule) count
  // most, then those of any mutant. A test dearer than the bound is a run by itself, so a mutant never pays for a dear
  // test that comes before the one that kills it for no other reason than that they share a run. The bound is a share of the
  // control run, so it scales with the file. Every candidate is in exactly one run: a survivor has met them all.
  // The cheap run is never bounded below a fifth of a process start: on a small file the share is a few milliseconds, and a
  // loaded runner can stretch a near-free test past that, which would move it among the dear ones.
  const RUN_SHARE = 0.02;
  const START_MS = 300;
  const CHEAP_FLOOR_MS = START_MS / 5;
  const plan = (candidates, group) => {
    const ms = (n) => cost.get(n) ?? 0;
    const bound = RUN_SHARE * [...cost.values()].reduce((a, c) => a + c, 0);
    const cheapBound = Math.max(bound, CHEAP_FLOOR_MS);
    const cheap = [];
    let spent = 0;
    const byCost = [...candidates].sort((a, b) => ms(a) - ms(b));
    while (byCost.length && spent + ms(byCost[0]) <= cheapBound) { spent += ms(byCost[0]); cheap.push(byCost.shift()); }
    const near = groupKills.get(group);
    const score = (n) => (10 * (near?.get(n) ?? 0) + (kills.get(n) ?? 0) + 0.2) / (ms(n) + START_MS);
    const out = cheap.length ? [cheap] : [];
    let current = null;
    spent = 0;
    for (const n of byCost.sort((a, b) => score(b) - score(a))) {
      if (!current || spent + ms(n) > bound) { current = []; out.push(current); spent = 0; }
      current.push(n);
      spent += ms(n);
    }
    return out;
  };
  const learn = (name, group) => {
    kills.set(name, (kills.get(name) ?? 0) + 1);
    if (group === undefined) return;
    if (!groupKills.has(group)) groupKills.set(group, new Map());
    groupKills.get(group).set(name, (groupKills.get(group).get(name) ?? 0) + 1);
  };
  // A test that needs an earlier one of the file fails in a run without it, mutant or not, and that is no kill. So the first
  // time a test fails for a mutant it must also pass alone on the unmutated code; else the whole file decides.
  const passesAlone = (name) => {
    if (reachResults?.get(name)?.ok !== undefined) return reachResults.get(name).ok;
    if (!aloneOk.has(name)) aloneOk.set(name, run(controlDir, file, { only: [name] }).then((r) => r.status === 0 && !r.named.length));
    return aloneOk.get(name);
  };
  runTests.whole = async (cwd) => classifyCrash(cwd, file, await run(cwd, file));
  /**
   * Runs a mutant's tests and stops at the first failure. `only`: the tests that reach it (default every test of the
   * control run). `group`: any key shared by mutants likely to be killed by the same test.
   */
  runTests.mutant = async (cwd, { only: restrict, group } = {}) => {
    // No test reaches the mutated line: not killed and not survived, a distinct outcome.
    if (restrict && restrict.length === 0) return { status: null, signal: null, named: [], out: '', uncovered: true };
    const candidates = restrict ?? [...cost.keys()];
    let r;
    for (const only of plan(candidates, group)) {
      r = await classifyCrash(cwd, file, await run(cwd, file, { only, stopAtFirstFailure: true }));
      if (r.named.length && !(await passesAlone(r.named[0]))) return runTests.whole(cwd);
      if (r.named.length) learn(r.named[0], group);
      if (r.status !== 0 || r.named.length) return r;
    }
    // Without a list of reaching tests, whatever the control run did not name (nothing, as a rule) runs last.
    if (!restrict) {
      r = await classifyCrash(cwd, file, await run(cwd, file, { skip: candidates, stopAtFirstFailure: true }));
      if (r.named.length) learn(r.named[0], group);
    }
    return r;
  };
  return runTests;
};
