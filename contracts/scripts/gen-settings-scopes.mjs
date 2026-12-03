#!/usr/bin/env node
// Regenerates the generated files of contracts/settings-scopes/v1 (the profile, the examples, the case files, the fixtures
// and the README) from the reference and the sources in scripts/settings-scopes/. openapi.yaml, the two schemas and
// cases.schema.json are written by hand and are not generated.
//   node scripts/gen-settings-scopes.mjs           writes them
//   node scripts/gen-settings-scopes.mjs --check   writes nothing; exits 1 and names each file that differs from what is committed
import { CHECK, differences } from './settings-scopes/common.mjs';

for (const step of ['profile', 'examples', 'cases', 'fixtures', 'readme']) await import(`./settings-scopes/${step}.mjs`);
if (CHECK) {
  if (differences.length) { console.error(`generated files differ from the committed ones: ${differences.join(', ')}`); process.exit(1); }
  console.log('the committed files are what the generators produce');
}
