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

const FAILED = /^✖ (.+?) \(/gm;
const PASSED = /^✔ (.+?) \(([\d.]+)ms\)/gm;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const named = (out) => [...new Set([...out.matchAll(FAILED)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');

// A test run longer than this is stopped and its mutant counts as inconclusive. MUTATION_TIMEOUT_MS raises it where a
// large check file runs on a busy runner (the device management shards set it in CI); it never lowers below 300 s.
const RUN_TIMEOUT_MS = Math.max(300000, Number(process.env.MUTATION_TIMEOUT_MS) || 0);

const run = (cwd, file, { only = [], skip = [], stopAtFirstFailure = false, timeoutMs = RUN_TIMEOUT_MS } = {}) => new Promise((done) => {
  // The file is run directly (not through `node --test`, which reports a file only when it ends), so that a failing test is seen as it fails.
  const args = ['--test-reporter=spec'];
  for (const n of only) args.push('--test-name-pattern', `^${escape(n)}$`);
  for (const n of skip) args.push('--test-skip-pattern', `^${escape(n)}$`);
  args.push(file);
  const child = spawn('node', args, { cwd, detached: true });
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
    // a run stopped here because a test had failed is a failed run with that test named
    done({ status: stopped ? 1 : status, signal: stopped ? null : signal, named: failed, out });
  });
});

/** What `node --test` would say of a file that fails to load: a crash names no test, and the old classification is kept. */
const classifyCrash = async (cwd, file, r) => {
  if (r.status === 0 || r.named.length || r.signal) return r;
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

export const makeTestRunner = (file) => {
  const kills = new Map(); // test name -> how many mutants it killed
  const cost = new Map(); // test name -> ms it took in the control run
  const runTests = async (cwd) => {
    const r = await classifyCrash(cwd, file, await run(cwd, file));
    if (r.status === 0) for (const m of r.out.matchAll(PASSED)) cost.set(m[1], Number(m[2]));
    return r;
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
  runTests.mutant = async (cwd) => {
    const plan = tiers();
    if (!planned && kills.size) {
      planned = true;
      console.error(`test tiers: ${plan.map((t) => `${t.length} tests, ${t.reduce((a, n) => a + (cost.get(n) ?? 0), 0).toFixed(0)} ms of ${[...cost.values()].reduce((a, c) => a + c, 0).toFixed(0)} ms`).join('; ')}`);
    }
    let r;
    for (const only of plan) {
      r = await classifyCrash(cwd, file, await run(cwd, file, { only, stopAtFirstFailure: true }));
      if (r.status !== 0 || r.named.length) { if (r.named.length) kills.set(r.named[0], (kills.get(r.named[0]) ?? 0) + 1); return r; }
    }
    r = await classifyCrash(cwd, file, await run(cwd, file, { skip: plan.flat(), stopAtFirstFailure: true }));
    if (r.named.length) kills.set(r.named[0], (kills.get(r.named[0]) ?? 0) + 1);
    return r;
  };
  return runTests;
};
