// Tests of the fleet receivers contract checks: the shipped cases pass, and the validator refuses a case that no core can
// replay or that proves nothing, and a case set that leaves a required behaviour uncovered. The cases themselves are
// replayed against the public core (core/tests/test_fleet_receivers_cases.py).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REQUIRED, caseProblems, validateFleetReceivers } from './validate-fleet-receivers.mjs';

const { world, cases } = JSON.parse(readFileSync('fleet-receivers/v1/cases/cases.json', 'utf8'));
const quiet = (fn) => {
  const l = console.log;
  const e = console.error;
  const messages = [];
  console.log = () => {};
  console.error = (...a) => messages.push(a.join(' '));
  try { return { ...fn(), messages }; } finally { console.log = l; console.error = e; }
};
/** The validator run on a copy of the contract whose cases `edit` changes. */
const withCases = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-'));
  try {
    cpSync('fleet-receivers/v1', dir, { recursive: true });
    const p = join(dir, 'cases', 'cases.json');
    const d = JSON.parse(readFileSync(p, 'utf8'));
    edit(d);
    writeFileSync(p, `${JSON.stringify(d)}\n`);
    return quiet(() => validateFleetReceivers({ dir }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('the shipped cases pass, all 15', () => {
  const r = quiet(() => validateFleetReceivers());
  assert.equal(r.failures, 0, r.messages.join('\n'));
  assert.equal(r.checked, 15);
});

for (const [name, covers] of Object.entries(REQUIRED)) {
  test(`a case set without ${name} is refused`, () => {
    const r = withCases((d) => { d.cases = d.cases.filter((c) => !c.steps.some((s) => s.expect && covers(s, c))); });
    assert.ok(r.messages.some((m) => m.endsWith(`no case covers ${name}`)), r.messages.join('\n'));
  });
}

test('a name used twice is refused', () => {
  assert.match(withCases((d) => { d.cases.push(d.cases[0]); }).messages.join('\n'), /the name is used twice/);
});

const DECLARED = { statuses: [200, 304, 401, 503], errorCodes: ['service_unauthorized', 'core_unavailable', 'too_many'] };
const problems = (...steps) => caseProblems({ name: 'c', steps }, world, DECLARED).join('; ');
const ok = { request: {}, expect: { status: 200 } };

for (const [why, re, ...steps] of [
  ['an unknown fleet', /an act no core can make/, { act: { move: 'own_rx', to: 'nowhere' } }, ok],
  ['an unknown receiver moved', /an act no core can make/, { act: { move: 'nobody', to: 'other' } }, ok],
  ['a transfer to an unknown account', /an act no core can make/, { act: { transfer: 'other', to: 'nobody' } }, ok],
  ['an unknown act', /an act no core can make/, { act: { explode: true } }, ok],
  ['receivers generated in no fleet', /an act no core can make/, { act: { generate: 3, to: null } }, ok],
  ['a request with no expectation', /neither an act nor a request with an expectation/, { request: {} }, ok],
  ['an unknown token', /unknown service_token/, { request: { service_token: 'any' }, expect: { status: 200 } }],
  ['a version nobody captured', /the version v was not captured before/, { request: { if_none_match: 'v' }, expect: { status: 304 } }],
  ['a comparison with a version nobody captured', /the version v was not captured before/, { request: {}, expect: { status: 200, version_differs_from: 'v' } }],
  ['a status the document lacks', /declares no 404/, { request: {}, expect: { status: 404 } }],
  ['an error the document lacks', /no error nope/, { request: {}, expect: { status: 503, error: 'nope' } }],
  ['a 503 with no error named', /an error is expected with 401 and 503/, { request: {}, expect: { status: 503 } }],
  ['a 200 with an error', /an error is expected with 401 and 503/, { request: {}, expect: { status: 200, error: 'too_many' } }],
  ['an unknown receiver listed', /unknown receiver nobody/, { request: {}, expect: { status: 200, not_in: ['nobody'] } }],
  ['own outside fleeted', /own is not a subset of fleeted/, { request: {}, expect: { status: 200, own: ['own_rx'], fleeted: ['other_rx'] } }],
  ['a case that ends on an act', /does not end on an assertion/, ok, { act: { unavailable: true } }],
]) test(`a case with ${why} is refused`, () => { assert.match(problems(...steps), re); });

test('a version may be used after the step that captured it', () => {
  assert.equal(problems({ request: {}, expect: { status: 200, capture_version: 'v' } }, { request: { if_none_match: 'v' }, expect: { status: 304 } }), '');
  assert.ok(cases.length);
});
