#!/usr/bin/env node
/**
 * Prints the first changed path that makes some mutation script select every one of its mutants, and nothing when
 * there is none. contracts.yml's plan job runs it to decide whether a change fits the one changed-lines job.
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

export function alwaysPaths(dir = DIR) {
  const always = new Set();
  for (const f of fs.readdirSync(dir).filter((n) => /^mutation-.*\.mjs$/.test(n)).sort()) {
    const m = fs.readFileSync(`${dir}/${f}`, 'utf8').match(/always:\s*\[([^\]]*)\]/);
    if (!m) return { unreadable: `${dir}/${f}` };
    for (const [, p] of m[1].matchAll(/['"]([^'"]+)['"]/g)) always.add(`contracts/${p}`);
  }
  return { always };
}

export function firstHit(changed, dir = DIR) {
  const { always, unreadable } = alwaysPaths(dir);
  if (unreadable) return `${unreadable} (no always list)`;
  for (const p of changed) if (always.has(p) || (p.startsWith(`${dir}/lib/`) && p !== SELF)) return p;
  return '';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const hit = firstHit((process.env.CHANGED || '').split('\n').filter(Boolean));
  if (hit) console.log(hit);
}
