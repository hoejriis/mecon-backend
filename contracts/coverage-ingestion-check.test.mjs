// Tests of the coverage ingestion contract checks: that the shipped contract passes, and that the validator refuses what it
// must (a request with no expectation, a rule no case exercises, an answer the document does not declare). The cases, the
// pinned identifiers and convergence are tested against the coverage service, in coverage/tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCoverageIngestion } from './validate-coverage-ingestion.mjs';

/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'cov-'));
  const messages = [];
  const e = console.error;
  const l = console.log;
  try {
    cpSync('coverage-ingestion/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    console.log = () => {};
    const r = validateCoverageIngestion({ dir });
    return { failures: r.failures, messages };
  } finally {
    console.error = e;
    console.log = l;
    rmSync(dir, { recursive: true, force: true });
  }
};

test('the shipped contract passes every check', () => {
  const l = console.log;
  console.log = () => {};
  try {
    const r = validateCoverageIngestion();
    assert.equal(r.failures, 0);
    assert.ok(r.checked >= 30);
  } finally { console.log = l; }
});

test('a request with no expectation is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/ingestion.json'); delete f.cases[0].steps[0].expect; write('cases/ingestion.json', f); });
  assert.ok(r.messages.some((m) => /no expectation/.test(m)));
});

test('a rule no case exercises is refused', () => {
  const r = withCopy((read, write) => {
    const f = read('cases/federation.json');
    for (const c of f.cases) c.rules = c.rules.filter((x) => x !== 'fed-conflict');
    write('cases/federation.json', f);
  });
  assert.ok(r.messages.some((m) => /rule fed-conflict is not exercised/.test(m)));
});

test('a case citing a rule that does not exist is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/adapter.json'); f.cases[0].rules.push('no-such-rule'); write('cases/adapter.json', f); });
  assert.ok(r.messages.some((m) => /no-such-rule/.test(m)));
});

test('a body marked schema_invalid that the schema accepts is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/ingestion.json'); const c = f.cases.find((x) => x.id === 'ingest-02'); c.steps[0].schema_invalid = true; write('cases/ingestion.json', f); });
  assert.ok(r.messages.some((m) => /the schema accepts it/.test(m)));
});

test('an item reason or an error code that no case asserts is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/adapter.json'); const c = f.cases.find((x) => x.id === 'adapter-04'); c.steps[0].expect.results = c.steps[0].expect.results.map((x) => (x.reason === 'repeater_id_key_mismatch' ? { ...x, reason: 'bad_kind' } : x)); write('cases/adapter.json', f); });
  assert.ok(r.messages.some((m) => /item reason repeater_id_key_mismatch is asserted by no case/.test(m)));
});

const native = (edit) => withCopy((read, write) => { const f = read('cases/ingestion.json'); edit(f.cases[0]); write('cases/ingestion.json', f); }).messages.join('\n');

test('an answer the document does not declare is refused', () => {
  assert.match(native((c) => { c.steps[0].expect.status = 418; }), /status 418 is not declared for uploadObservations/);
  assert.match(native((c) => { c.steps[0].expect = { status: 400, code: 'no_such_code' }; }), /error code no_such_code is not in the document/);
  assert.match(native((c) => { c.steps[0].expect = { status: 200, code: 'bad_request' }; }), /expects the error bad_request with status 200/);
  assert.match(native((c) => { c.steps[0].expect.results = [{ index: 0, reason: 'no_such_reason' }]; }), /item reason no_such_reason is not in the document/);
  assert.match(native((c) => { c.steps[0].expect.body_fixture = 'none.json'; }), /fixtures\/none\.json does not exist/);
});

test('a step nobody knows, a name the world does not hold and a case that ends on an action are refused', () => {
  assert.match(native((c) => { c.steps.unshift({ do: 'frob' }); }), /cases\.schema\.json|must be equal to one of the allowed values/);
  assert.match(native((c) => { c.steps[0].peer = 'zz'; }), /peer zz is not in the world/);
  assert.match(native((c) => { c.steps[0].credential = 'cred-none'; }), /credential cred-none is not in the world/);
  assert.match(native((c) => { c.steps.push({ do: 'advance', seconds: 1 }); }), /does not end on an expectation/);
  assert.match(withCopy((read, write) => {
    const f = read('cases/federation.json');
    f.cases.flatMap((c) => c.steps).find((x) => x.source).source = 'src_none000000000001';
    write('cases/federation.json', f);
  }).messages.join('\n'), /source src_none000000000001 is not in the world/);
});

test('a body that does not match its schema, with no mark that it should not, is refused', () => {
  assert.match(native((c) => { delete c.steps[0].from_fixture; delete c.steps[0].generate; c.steps[0].body = { observations: 'none' }; }), /body does not match the schema/);
});

test('an error code that no case asserts is refused', () => {
  assert.match(withCopy((read, write) => {
    for (const file of ['ingestion', 'adapter', 'federation']) {
      const f = read(`cases/${file}.json`);
      for (const c of f.cases) for (const x of c.steps) if (x.expect?.code === 'cursor_expired') delete x.expect.code;
      write(`cases/${file}.json`, f);
    }
  }).messages.join('\n'), /error code cursor_expired is asserted by no case/);
});
