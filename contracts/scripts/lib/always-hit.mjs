#!/usr/bin/env node
/**
 * Prints the first changed path that makes some mutation script select every one of its mutants, and nothing when
 * there is none. With --scripts it prints instead which scripts run whole: `all`, or their file names separated by
 * spaces, or nothing. contracts.yml's validate job runs it after the tests to decide which sets run whole, sharded; every other script
 * then runs on the changed lines only.
 *
 * A script selects every mutant when a file in its `always` list changes (the script, its tests, the helpers its
 * mutants run against). A whole set does not fit one 45-minute job, so such a change runs as a full, sharded run.
 * Two changes do not:
 *   - a change to a script's own file that lies wholly inside its mutant list selects only the entries it touches
 *     (select-changed.mjs, changedEntries), so the changed-lines job runs it; this needs BASE (below);
 *   - a change to the shared code in scripts/lib runs the selector's own set whole (mutation-select-changed.mjs) and
 *     the changed-lines job for the rest. The lib's unit tests run in the contracts job; the nightly run and a
 *     full-ci label still run every set whole.
 *
 * On a merge-train candidate (a push to `train/*`, Issue #583) --scripts names no script for its `always` files: the
 * changed-lines job runs them, where a selection of every mutant is a capped sample (select-changed.mjs). Only the
 * selector's own set, on a change under scripts/lib, and `all` (an unreadable list) still run whole there.
 *
 * Changed paths are read from the CHANGED environment variable, one repository path per line. With BASE set to a
 * commit, the changed lines are read from `git diff --unified=0 BASE HEAD`; without it a script's own file counts as a
 * hit wherever it changed. Run from the repository root. A script with no readable `always` list counts as a hit, so an
 * unknown case runs everything.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { changedEntries, isCandidate, parseDiff } from './select-changed.mjs';

const DIR = 'contracts/scripts';
// This planner runs only in that planning step: no mutant runs against it and no script selects with it, so a change to
// it alone is not a reason for a full run (else the change that adds or edits it forces every set on its own PR).
const SELF = `${DIR}/lib/always-hit.mjs`;
// The set that guards the shared selector: it runs whole on any change under scripts/lib.
const SELECTOR_SET = 'mutation-select-changed.mjs';
const isLib = (p, dir) => p.startsWith(`${dir}/lib/`) && p !== SELF;

// Each mutation script's own always list, by script file name.
export function alwaysByScript(dir = DIR) {
  const byScript = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => /^mutation-.*\.mjs$/.test(n)).sort()) {
    const m = fs.readFileSync(`${dir}/${f}`, 'utf8').match(/always:\s*\[([^\]]*)\]/);
    if (!m) return { unreadable: `${dir}/${f}` };
    byScript.set(f, new Set([...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(([, p]) => `contracts/${p}`)));
  }
  return { byScript };
}

// Whether `p`, changed as `diff` says, makes `script` run whole: a script's own file does not when the change lies
// wholly inside its mutant list. Without a diff (no BASE) every change counts.
const counts = (p, script, dir, diff) => {
  if (!diff || p !== `${dir}/${script}` || !diff.has(p)) return true;
  let content;
  try { content = fs.readFileSync(p, 'utf8'); } catch { return true; }
  return changedEntries(content, diff.get(p)) === null;
};

// The scripts whose whole set a change selects: 'all' when a list cannot be read (an unknown case runs everything),
// else the sorted names of the scripts whose own always list holds a changed path that counts, and the selector's own
// set when shared code in scripts/lib changed. `diff` is Map<path, ranges> from parseDiff, or none. With `candidate`
// the always lists add nothing (they are still read, so an unreadable one stays 'all').
export function hitScripts(changed, dir = DIR, diff = null, candidate = false) {
  const { byScript, unreadable } = alwaysByScript(dir);
  if (unreadable) return 'all';
  const hit = new Set();
  if (!candidate) for (const [script, paths] of byScript) if (changed.some((p) => paths.has(p) && counts(p, script, dir, diff))) hit.add(script);
  if (changed.some((p) => isLib(p, dir)) && byScript.has(SELECTOR_SET)) hit.add(SELECTOR_SET);
  return [...hit].sort();
}

export function firstHit(changed, dir = DIR, diff = null) {
  const { byScript, unreadable } = alwaysByScript(dir);
  if (unreadable) return `${unreadable} (no always list)`;
  for (const p of changed) {
    if (isLib(p, dir)) return p;
    for (const [script, paths] of byScript) if (paths.has(p) && counts(p, script, dir, diff)) return p;
  }
  return '';
}

// Map<path, ranges> of `git diff --unified=0 base HEAD`, or null when it cannot be read (every change then counts).
export function diffSince(base) {
  if (!base) return null;
  const r = spawnSync('git', ['diff', '--unified=0', '--no-renames', '--no-color', base, 'HEAD'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return r.status === 0 ? parseDiff(r.stdout) : null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const changed = (process.env.CHANGED || '').split('\n').filter(Boolean);
  const diff = diffSince(process.env.BASE?.trim());
  if (process.argv.includes('--scripts')) {
    const hit = hitScripts(changed, DIR, diff, isCandidate(process.env));
    const line = hit === 'all' ? 'all' : hit.join(' ');
    if (line) console.log(line);
  } else {
    const hit = firstHit(changed, DIR, diff);
    if (hit) console.log(hit);
  }
}
