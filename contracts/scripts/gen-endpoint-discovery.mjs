#!/usr/bin/env node
// Regenerates the generated files of contracts/endpoint-discovery/v1 (the world fixture, the profile, the examples, the wire vectors, the
// case files and the README) from the reference and the sources in scripts/endpoint-discovery/.
//   node scripts/gen-endpoint-discovery.mjs           writes them
//   node scripts/gen-endpoint-discovery.mjs --check   writes nothing; exits 1 and names each file that differs from what is committed
import { CHECK, differences } from './endpoint-discovery/common.mjs';

for (const step of ['world', 'profile', 'examples', 'wire', 'cases', 'readme']) await import(`./endpoint-discovery/${step}.mjs`);
if (CHECK) {
  if (differences.length) { console.error(`generated files differ from the committed ones: ${differences.join(', ')}`); process.exit(1); }
  console.log('the committed files are what the generators produce');
}
