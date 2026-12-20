import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstHit, hitScripts } from './scripts/lib/always-hit.mjs';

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

test('one script\'s always file selects that script alone, not every script', () => {
  const hit = hitScripts(['contracts/reader-chat-send-check.test.mjs'], DIR);
  assert.deepEqual(hit, ['mutation-reader-chat-send.mjs']);
});

test('a script file itself selects only that script', () => {
  assert.deepEqual(hitScripts(['contracts/scripts/mutation-device-management.mjs'], DIR), ['mutation-device-management.mjs']);
});

test('always files of two scripts select both, sorted', () => {
  const hit = hitScripts(['contracts/scripts/mutation-reader-push.mjs', 'contracts/scripts/mutation-federation.mjs'], DIR);
  assert.deepEqual(hit, ['mutation-federation.mjs', 'mutation-reader-push.mjs']);
});

test('the shared selector selects every script', () => {
  assert.equal(hitScripts(['contracts/scripts/lib/select-changed.mjs'], DIR), 'all');
});

test('the planner itself, workflows and docs select no whole set', () => {
  assert.deepEqual(hitScripts(['contracts/scripts/lib/always-hit.mjs', '.github/workflows/contracts.yml', 'docs/CI.md'], DIR), []);
});
