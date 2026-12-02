#!/usr/bin/env node
// Regenerates the generated files of contracts/cross-peer-sends/v1 (the profile, the examples, the case files and the
// README) from the reference and the sources in scripts/cross-peer-sends/.
//   node scripts/gen-cross-peer-sends.mjs           writes them
//   node scripts/gen-cross-peer-sends.mjs --check   writes nothing; exits 1 and names each file that differs from what is committed
import { CHECK, differences } from './cross-peer-sends/common.mjs';

for (const step of ['profile', 'examples', 'cases', 'readme']) await import(`./cross-peer-sends/${step}.mjs`);
if (CHECK) {
  if (differences.length) { console.error(`generated files differ from the committed ones: ${differences.join(', ')}`); process.exit(1); }
  console.log('the committed files are what the generators produce');
}
