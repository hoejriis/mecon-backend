#!/usr/bin/env node
// Regenerates the generated files of contracts/federation/v1 (the profile, the examples, the case files and the
// README) from the reference and the sources in scripts/federation/.
//   node scripts/gen-federation.mjs           writes them
//   node scripts/gen-federation.mjs --check   writes nothing; exits 1 and names each file that differs from what is committed
import { CHECK, differences } from './federation/common.mjs';

for (const step of ['profile', 'examples', 'cases', 'readme']) await import(`./federation/${step}.mjs`);
if (CHECK) {
  if (differences.length) { console.error(`generated files differ from the committed ones: ${differences.join(', ')}`); process.exit(1); }
  console.log('the committed files are what the generators produce');
}
