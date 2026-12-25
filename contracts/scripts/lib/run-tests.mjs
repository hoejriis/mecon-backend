/**
 * Shared test runner of the mutation scripts.
 *
 * `makeTestRunner(file)` returns `runTests(cwd)`, which runs the whole test file and answers
 * { status, signal, named, out }, `named` being the names of the tests that failed. It also has `runner.mutant(cwd)`, used for a
 * mutant, which answers the same but stops sooner and never answers "killed" without naming a failing test:
 *   - the run is stopped as soon as one test has failed (a kill needs one failing test, not all of them);
 *   - tests that killed earlier mutants run first, alone, in tiers: the cheap ones, then those with the most kills per second
 *     within a share of the file's cost, then the rest of the killers; only when a tier passes does the next run.
 *     (All the runs together run every test once, so a mutant that survives has been run against every test.)
 * The run is a process group, so stopping it or the timeout stops the test processes it started as well.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

const run = (cwd, file, { only = [], skip = [], stopAtFirstFailure = false, timeoutMs = RUN_TIMEOUT_MS, env } = {}) => new Promise((done) => {
  // The file is run directly (not through `node --test`, which reports a file only when it ends), so that a failing test is seen as it fails.
  const args = ['--test-reporter=spec'];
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

/** Runs one test alone with V8 coverage on; answers { ok, cov: Map<file, functions[]> } for the wanted files. */
const coverOne = async (cwd, file, name, wanted) => {
  const dir = mkdtempSync(join(tmpdir(), 'reach-'));
  try {
    const r = await run(cwd, file, { only: [name], env: { NODE_V8_COVERAGE: dir } });
    const cov = new Map(wanted.map((w) => [w, []]));
    for (const f of readdirSync(dir)) {
      let json;
      try { json = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
      for (const e of json.result ?? []) for (const w of wanted) if (e.url === pathToFileURL(realpathSync(resolve(cwd, w))).href) cov.get(w).push(e.functions);
    }
    return { ok: r.status === 0 && !r.named.length, cov };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

/** The reach map: for each wanted file, a function offset -> names of the tests that executed that offset. */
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

export const makeTestRunner = (file, { reach } = {}) => {
  let reachResults = null; // test name -> { ok, cov }
  const reachFiles = reach?.files ?? [];
  const reachWorkers = reach?.workers ?? (Number(process.env.MUTATION_WORKERS) || 4);
  const kills = new Map(); // test name -> how many mutants it killed
  const cost = new Map(); // test name -> ms it took in the control run
  const runTests = async (cwd) => {
    const r = await classifyCrash(cwd, file, await run(cwd, file));
    if (r.status === 0) for (const m of r.out.matchAll(PASSED)) cost.set(m[1], Number(m[2]));
    if (r.status === 0 && reachFiles.length && !reachResults) {
      const t0 = Date.now();
      reachResults = await buildReach(cwd, file, [...cost.keys()], reachFiles, reachWorkers);
      runTests.reachInfo = { ms: Date.now() - t0, tests: reachResults.size, failedAlone: [...reachResults].filter(([, v]) => !v.ok).map(([n]) => n) };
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
      if (!v.ok || v.cov.get(fileRel).some((fns) => offsets.some((o) => innermostCount(fns, o) > 0))) out.push(name);
    }
    return out;
  };
  const hot = () => [...kills].filter(([n]) => (cost.get(n) ?? Infinity) <= 1500).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n]) => n);
  // After the cheap hot set, the tests that killed before, best kills per second first, in tiers of a bounded share of the cost of the
  // whole file, each tier a run of its own. A mutant that only a costly test kills is then reached after a few such tiers, not
  // after every test that comes before it in the file. Both bounds are shares of the control run, so they scale with the file.
  const TIER_SHARES = [0.1, 0.25];
  const tiers = () => {
    const first = hot();
    const taken = new Set(first);
    const rest = [...cost].filter(([n]) => !taken.has(n));
    const total = rest.reduce((a, [, c]) => a + c, 0);
    const learned = rest.filter(([n]) => kills.has(n));
    const ranked = (learned.length ? learned : rest)
      .map(([n, c]) => [n, ((kills.get(n) ?? 0) + 0.2) / (c + 300), c])
      .sort((a, b) => b[1] - a[1]);
    const out = first.length ? [first] : [];
    for (const share of TIER_SHARES) {
      const tier = [];
      let spent = 0;
      for (const [n, , c] of ranked) {
        if (taken.has(n) || (tier.length && spent + c > share * total)) continue;
        tier.push(n);
        taken.add(n);
        spent += c;
        if (spent >= share * total) break;
      }
      if (tier.length) out.push(tier);
    }
    return out;
  };
  let planned = false;
  runTests.mutant = async (cwd, { only: restrict } = {}) => {
    // No test reaches the mutated line: not killed and not survived, a distinct outcome.
    if (restrict && restrict.length === 0) return { status: null, signal: null, named: [], out: '', uncovered: true };
    const keep = restrict ? new Set(restrict) : null;
    const plan = tiers().map((t) => (keep ? t.filter((n) => keep.has(n)) : t)).filter((t) => t.length);
    if (!planned && kills.size) {
      planned = true;
      console.error(`test tiers: ${plan.map((t) => `${t.length} tests, ${t.reduce((a, n) => a + (cost.get(n) ?? 0), 0).toFixed(0)} ms of ${[...cost.values()].reduce((a, c) => a + c, 0).toFixed(0)} ms`).join('; ')}`);
    }
    let r;
    for (const only of plan) {
      r = await classifyCrash(cwd, file, await run(cwd, file, { only, stopAtFirstFailure: true }));
      if (r.status !== 0 || r.named.length) { if (r.named.length) kills.set(r.named[0], (kills.get(r.named[0]) ?? 0) + 1); return r; }
    }
    if (keep) {
      const taken = new Set(plan.flat());
      const rest = restrict.filter((n) => !taken.has(n));
      if (!rest.length) return r ?? { status: 0, signal: null, named: [], out: '' };
      r = await classifyCrash(cwd, file, await run(cwd, file, { only: rest, stopAtFirstFailure: true }));
    } else r = await classifyCrash(cwd, file, await run(cwd, file, { skip: plan.flat(), stopAtFirstFailure: true }));
    if (r.named.length) kills.set(r.named[0], (kills.get(r.named[0]) ?? 0) + 1);
    return r;
  };
  return runTests;
};
