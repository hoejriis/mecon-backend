#!/usr/bin/env node
// Regenerates the generated files of contracts/join-recovery/v1 (the profile, the examples, the case files and the
// README) from the reference and the sources in scripts/join-recovery/.
//   node scripts/gen-join-recovery.mjs           writes them
//   node scripts/gen-join-recovery.mjs --check   writes nothing; exits 1 and names each file that differs from what is committed
import { CHECK, differences } from './join-recovery/common.mjs';

for (const step of (process.env.JR_STEPS ?? 'profile,examples,cases,readme').split(',')) await import(`./join-recovery/${step}.mjs`);
if (CHECK) {
  if (differences.length) { console.error(`generated files differ from the committed ones: ${differences.join(', ')}`); process.exit(1); }
  console.log('the committed files are what the generators produce');
}
