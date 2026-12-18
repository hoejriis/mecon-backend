import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstHit } from './scripts/lib/always-hit.mjs';

// The planner reads repository paths, as the plan job runs it from the repository root.
process.chdir(new URL('..', import.meta.url).pathname);
const DIR = 'contracts/scripts';

test('the shared selector in scripts/lib is a hit', () => {
  assert.equal(firstHit(['contracts/scripts/lib/select-changed.mjs'], DIR), 'contracts/scripts/lib/select-changed.mjs');
});

test('the planner itself is not a hit, so a change to it alone runs no full set', () => {
  assert.equal(firstHit(['contracts/scripts/lib/always-hit.mjs'], DIR), '');
});

test('workflow and docs files are not hits', () => {
  assert.equal(firstHit(['.github/workflows/contracts.yml', 'docs/DEVELOPMENT.md'], DIR), '');
});

test('the planner next to a real hit still reports the hit', () => {
  assert.equal(
    firstHit(['contracts/scripts/lib/always-hit.mjs', 'contracts/scripts/lib/run-tests.mjs'], DIR),
    'contracts/scripts/lib/run-tests.mjs',
  );
});
