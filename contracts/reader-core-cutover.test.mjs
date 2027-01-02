// Tests of the two cutover.yaml files and their reader (reader-core-cutover.mjs): every operation and every case has a place,
// and a case belongs to the latest Issue among its operations and the areas it reads as available.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { acceptance, load, loadReader, problems } from './reader-core-cutover.mjs';

const real = load('reader-core/v1');
const reader = loadReader('reader-api/v1', real);
const lookup = parse(readFileSync('session-lookup/v1/openapi.yaml', 'utf8'));
const CAPABILITIES = Object.keys(lookup.components.schemas.Caller.properties.capabilities.properties);
const request = (...ops) => ops.map((operation) => ({ request: { operation } }));
const small = (over = {}) => ({
  operations: ['a', 'b', 'c'],
  cases: [{ id: 'x-01', steps: [{ action: 'sign-in' }, ...request('a')] }, { id: 'x-02', steps: request('c', 'b', 'a') },
    { id: 'x-03', steps: request('a') }, { id: 'x-04', steps: [{ action: 'sign-in' }] }],
  cutover: {
    order: ['served', 20, 10],
    capabilities: { send: 20 },
    operations: { a: { capability: null, issue: 'served' }, b: { capability: 'send', issue: 20 }, c: { capability: 'send', issue: 10 } },
    cases: { 'x-03': { issue: 20, why: 'test' } },
    ...over,
  },
});

for (const [name, doc] of Object.entries({ 'reader-core': real, 'reader-api': reader })) {
  test(`${name}: every operation and every exception of the published file has a place`, () => {
    assert.deepEqual(problems(doc, CAPABILITIES), []);
  });

  test(`${name}: every published case belongs to exactly one Issue`, () => {
    const ids = [...acceptance(doc).values()].flat();
    assert.deepEqual(ids.sort(), doc.cases.map((c) => c.id).sort());
  });
}

test('the Reader API states only the operations reader-core does not have', () => {
  const own = Object.keys(load('reader-api/v1').cutover.operations);
  assert.deepEqual(own.filter((o) => real.operations.includes(o)), []);
});

test('a case that reads an area as available waits for the Issue that reports it', () => {
  const reads = (value) => ({ id: 'x-05', steps: [{ ...request('a')[0], expect: { body: { '/capabilities/send': value } } }] });
  const issueOf = (c) => [...acceptance({ ...small(), cases: [c] })].find(([, ids]) => ids.length)[0];
  assert.equal(issueOf(reads('available')), 20);
  assert.equal(issueOf(reads('unavailable')), 'served');
});

test('an exception can name a whole group, and a case of it can still have its own', () => {
  const doc = small({ cases: { x: { issue: 20 }, 'x-02': { issue: 10 } } });
  assert.deepEqual(problems(doc, ['send']), []);
  assert.deepEqual([...acceptance(doc)], [['served', []], [20, ['x-01', 'x-03', 'x-04']], [10, ['x-02']]]);
});

test('a case belongs to the latest Issue in the order, not the highest number, unless the file says otherwise', () => {
  assert.deepEqual([...acceptance(small())], [['served', ['x-01', 'x-04']], [20, ['x-03']], [10, ['x-02']]]);
});

test('a missing, unknown or misplaced entry is reported', () => {
  const ops = small().cutover.operations;
  const { a, ...rest } = ops;
  const of = (over) => problems(small(over), ['send']);
  assert.deepEqual(of({}), []);
  assert.deepEqual(of({ operations: rest }), ['a: in the contract, not in cutover.yaml']);
  assert.deepEqual(of({ operations: { ...ops, d: a } }), ['d: in cutover.yaml, not in the contract']);
  assert.deepEqual(of({ operations: { ...ops, a: { ...a, issue: 99 } } }), ['a: Issue 99 is not in the order']);
  assert.deepEqual(of({ operations: { ...ops, a: { ...a, capability: 'sends' } } }), ['a: session-lookup has no capability sends']);
  assert.deepEqual(of({ capabilities: {} }), ['send: in session-lookup, not in cutover.yaml']);
  assert.deepEqual(of({ capabilities: { send: 20, sends: 20 } }), ['sends: session-lookup has no such capability']);
  assert.deepEqual(of({ cases: { 'x-09': { issue: 20 } } }), ['x-09: there is no such case']);
  assert.deepEqual(of({ cases: { 'x-03': { issue: 99 } } }), ['x-03: Issue 99 is not in the order']);
});
