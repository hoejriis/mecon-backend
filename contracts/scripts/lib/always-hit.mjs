#!/usr/bin/env node
/**
 * Prints the first changed path that makes some mutation script select every one of its mutants, and nothing when
 * there is none. With --scripts it prints instead which scripts run whole: `all`, or their file names separated by
 * spaces, or nothing. contracts.yml's plan job runs it to decide which sets run whole, sharded; every other script
 * then runs on the changed lines only.
 *
 * A script selects every mutant when a file in its `always` list changes (the script, its tests, the helpers its
 * mutants run against) or when the shared selector in scripts/lib changes (see select-changed.mjs). A whole set does
 * not fit one 45-minute job, so such a change runs as a full, sharded run.
 *
 * Changed paths are read from the CHANGED environment variable, one repository path per line. Run from the
 * repository root. A script with no readable `always` list counts as a hit, so an unknown case runs everything.
 */
import fs from 'node:fs';

const DIR = 'contracts/scripts';
// This planner runs only in the plan job: no mutant runs against it and no script selects with it, so a change to
// it alone is not a reason for a full run (else the change that adds or edits it forces every set on its own PR).
const SELF = `${DIR}/lib/always-hit.mjs`;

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

export function alwaysPaths(dir = DIR) {
  const { byScript, unreadable } = alwaysByScript(dir);
  if (unreadable) return { unreadable };
  const always = new Set();
  for (const paths of byScript.values()) for (const p of paths) always.add(p);
  return { always };
}

// The scripts whose whole set a change selects: 'all' when the shared selector changed or a list cannot be read
// (an unknown case runs everything), else the sorted names of the scripts whose own always list holds a changed path.
export function hitScripts(changed, dir = DIR) {
  const { byScript, unreadable } = alwaysByScript(dir);
  if (unreadable) return 'all';
  if (changed.some((p) => p.startsWith(`${dir}/lib/`) && p !== SELF)) return 'all';
  const hit = [];
  for (const [script, paths] of byScript) if (changed.some((p) => paths.has(p))) hit.push(script);
  return hit.sort();
}

export function firstHit(changed, dir = DIR) {
  const { always, unreadable } = alwaysPaths(dir);
  if (unreadable) return `${unreadable} (no always list)`;
  for (const p of changed) if (always.has(p) || (p.startsWith(`${dir}/lib/`) && p !== SELF)) return p;
  return '';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const changed = (process.env.CHANGED || '').split('\n').filter(Boolean);
  if (process.argv.includes('--scripts')) {
    const hit = hitScripts(changed);
    const line = hit === 'all' ? 'all' : hit.join(' ');
    if (line) console.log(line);
  } else {
    const hit = firstHit(changed);
    if (hit) console.log(hit);
  }
}
