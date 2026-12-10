#!/usr/bin/env node
// Regenerates the generated files of contracts/access-tokens/v1 (the profile, the examples, the case files, the fixtures
// and the README) from the reference and the sources in scripts/access-tokens/. openapi.yaml, the two schemas, profile.schema.json and
// cases.schema.json are written by hand and are not generated.
//   node scripts/gen-access-tokens.mjs           writes them
//   node scripts/gen-access-tokens.mjs --check   writes nothing; exits 1 and names each file that differs from what is committed
import { CHECK, differences } from './access-tokens/common.mjs';

for (const step of ['profile', 'examples', 'cases', 'fixtures', 'readme']) await import(`./access-tokens/${step}.mjs`);
if (CHECK) {
  if (differences.length) { console.error(`generated files differ from the committed ones: ${differences.join(', ')}`); process.exit(1); }
  console.log('the committed files are what the generators produce');
}
