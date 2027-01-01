import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { entrySpans, listSpan } from './scripts/lib/select-changed.mjs';
import { diffSince, firstHit, hitScripts } from './scripts/lib/always-hit.mjs';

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

test('shared code in scripts/lib runs the selector\'s own set whole, not every set', () => {
  assert.deepEqual(hitScripts(['contracts/scripts/lib/select-changed.mjs'], DIR), ['mutation-select-changed.mjs']);
  assert.deepEqual(hitScripts(['contracts/scripts/lib/run-tests.mjs'], DIR), ['mutation-select-changed.mjs']);
});

test('a lib change next to a test change runs both sets, sorted, once each', () => {
  const hit = hitScripts(['contracts/scripts/lib/run-tests.mjs', 'contracts/device-management-check.test.mjs', 'contracts/scripts/mutation-select-changed.mjs'], DIR);
  assert.deepEqual(hit, ['mutation-device-management.mjs', 'mutation-select-changed.mjs']);
});

// Lines of the device management script: one entry inside its mutant list, and its first line (outside it).
const DM = 'contracts/scripts/mutation-device-management.mjs';
const entryLine = () => readFileSync(DM, 'utf8').split('\n').findIndex((l) => l.includes("M('lc31',")) + 1;

test('a change inside a script\'s mutant list is not a hit when the diff is known', () => {
  const diff = new Map([[DM, [[entryLine(), entryLine()]]]]);
  assert.deepEqual(hitScripts([DM], DIR, diff), []);
  assert.equal(firstHit([DM], DIR, diff), '');
});

test('a change to a script outside its list is a hit, with or without the diff', () => {
  const diff = new Map([[DM, [[1, 1], [entryLine(), entryLine()]]]]);
  assert.deepEqual(hitScripts([DM], DIR, diff), ['mutation-device-management.mjs']);
  assert.equal(firstHit([DM], DIR, diff), DM);
  assert.deepEqual(hitScripts([DM], DIR), ['mutation-device-management.mjs']);
});

test('the list rule spares only the script itself: its test file in the same diff is still a hit', () => {
  const diff = new Map([[DM, [[entryLine(), entryLine()]]], ['contracts/device-management-check.test.mjs', [[1, 1]]]]);
  assert.deepEqual(hitScripts([DM, 'contracts/device-management-check.test.mjs'], DIR, diff), ['mutation-device-management.mjs']);
});

test('an unreadable diff is the same as no diff: diffSince of a bad base is null', () => {
  assert.equal(diffSince('0000000000000000000000000000000000000bad'), null);
  assert.equal(diffSince(''), null);
});

test('the planner itself, workflows and docs select no whole set', () => {
  assert.deepEqual(hitScripts(['contracts/scripts/lib/always-hit.mjs', '.github/workflows/contracts.yml', 'docs/CI.md'], DIR), []);
});

test('a script whose list is not all M( or { id: entries is a hit for any change in it', () => {
  const p = 'contracts/scripts/mutation-identity-custody.mjs';
  assert.deepEqual(hitScripts([p], DIR, new Map([[p, [[91, 91]]]])), ['mutation-identity-custody.mjs']);
});

test('every mutation script\'s list either reads cleanly, with unique ids, or is a hit wherever it changes', () => {
  // The scripts the list rule spares; a new duplicate id or a v(...) entry in one of them drops it from this set.
  const spared = [];
  for (const f of readdirSync(DIR).filter((n) => /^mutation-.*\.mjs$/.test(n)).sort()) {
    const c = readFileSync(`${DIR}/${f}`, 'utf8');
    const span = listSpan(c);
    if (span && entrySpans(c, span)) spared.push(f);
  }
  for (const f of ['mutation-device-management.mjs', 'mutation-broker-proxy.mjs', 'mutation-settings-scopes.mjs', 'mutation-admin-api.mjs']) assert.ok(spared.includes(f), f);
  for (const f of ['mutation-identity-custody.mjs', 'mutation-join-recovery.mjs', 'mutation-reader-writes.mjs']) assert.ok(!spared.includes(f), f);
});

// A merge-train candidate (Issue #583): the changed-lines job samples these scripts, so none is planned whole.
const HITS = ['contracts/reader-chat-send-check.test.mjs', DM];

test('on a candidate a script\'s always file plans no whole set', () => {
  assert.deepEqual(hitScripts(HITS, DIR, null, true), []);
  assert.deepEqual(hitScripts(HITS, DIR), ['mutation-device-management.mjs', 'mutation-reader-chat-send.mjs']);
});

test('on a candidate a shared helper still runs the selector\'s own set whole', () => {
  assert.deepEqual(hitScripts([...HITS, 'contracts/scripts/lib/run-tests.mjs'], DIR, null, true), ['mutation-select-changed.mjs']);
});

test('the plan job\'s command routes by event and ref', () => {
  const plan = (GITHUB_EVENT_NAME, GITHUB_REF) => {
    const r = spawnSync('node', [`${DIR}/lib/always-hit.mjs`, '--scripts'], {
      encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME, GITHUB_REF, BASE: '', CHANGED: HITS.join('\n') },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const whole = 'mutation-device-management.mjs mutation-reader-chat-send.mjs';
  assert.equal(plan('push', 'refs/heads/train/7'), '');
  assert.equal(plan('push', 'refs/heads/main'), whole);
  assert.equal(plan('pull_request', 'refs/pull/1/head'), whole);
});
