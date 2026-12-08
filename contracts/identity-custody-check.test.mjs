// Unit tests for validate-identity-custody.mjs: the shipped contract passes, and each check refuses what it exists to refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateIdentityCustody, readmeFacts } from './validate-identity-custody.mjs';

const DIR = new URL('./identity-custody/v1/', import.meta.url).pathname;
const README = readFileSync(`${DIR}README.md`, 'utf8');
const EXAMPLES = JSON.parse(readFileSync(`${DIR}fixtures/examples.json`, 'utf8'));
const clone = (v) => structuredClone(v);
const run = (over = {}) => {
  const err = console.error;
  console.error = () => {};
  try { return validateIdentityCustody({ readme: README, examples: EXAMPLES, ...over }); } finally { console.error = err; }
};
const fails = (r, re) => assert.ok(r.errors.some((e) => re.test(e)), `expected an error matching ${re}, got ${JSON.stringify(r.errors)}`);

test('the shipped contract passes', () => {
  const r = run();
  assert.equal(r.failures, 0, r.errors.join('\n'));
  assert.ok(r.checked >= 30);
});

test('a golden document that breaks its schema is refused', () => {
  const ex = clone(EXAMPLES);
  delete ex.golden.export.signature;
  fails(run({ examples: ex }), /golden export:/);
});

test('a golden document whose key is a secret name is refused, even where the schema has no say', () => {
  const ex = clone(EXAMPLES);
  ex.golden.sealed_copy.copies[0].sealed_key.private_key = 'x';
  fails(run({ examples: ex }), /golden sealed_copy: the key private_key is a secret's name/);
  const ex2 = clone(EXAMPLES);
  ex2.golden.audit_kek_rotated.seed = 'x';
  fails(run({ examples: ex2 }), /the key seed is a secret's name/);
});

test('an invalid example that its schema accepts is refused', () => {
  const ex = clone(EXAMPLES);
  ex.invalid.push({ schema: 'export', why: 'actually valid', doc: ex.golden.export });
  fails(run({ examples: ex }), /\(actually valid\): accepted by the export schema/);
});

test('an invalid example with no reason or an unknown schema is refused', () => {
  const ex = clone(EXAMPLES);
  ex.invalid.push({ schema: 'export', doc: {} });
  ex.invalid.push({ schema: 'nope', why: 'x', doc: {} });
  const r = run({ examples: ex });
  fails(r, /no reason given/);
  fails(r, /no schema nope/);
});

test('a schema left without a golden document is refused', () => {
  const ex = clone(EXAMPLES);
  for (const k of Object.keys(ex.golden)) if (k.startsWith('audit_')) delete ex.golden[k];
  fails(run({ examples: ex }), /no golden document for the audit schema/);
});

test('a rule cited and not defined, defined and not cited, or defined twice is refused', () => {
  fails(run({ readme: README.replace('(`ic-key-matches`)', '(`ic-key-matches`, `ic-nowhere`)') }), /ic-nowhere is cited and not defined/);
  const uncited = README.replace(/`ic-use-count`\)/g, ')').replace('\n## Rules\n', '\n## Rules\n\n- `ic-lonely`: defined only.\n');
  fails(run({ readme: uncited }), /ic-lonely is defined and never cited/);
  fails(run({ readme: README.replace('\n## Rules\n', '\n## Rules\n\n- `ic-seal`: again.\n') }), /ic-seal is defined twice/);
});

test('a refusal in the README and not the schema, or the reverse, is refused', () => {
  fails(run({ readme: README.replace('| `key_mismatch` |', '| `key_mismatched` |') }), /README's refusal key_mismatched is not in the refusal schema/);
  fails(run({ readme: README.replace('| `key_mismatch` |', '| `key_mismatched` |') }), /refusal schema's key_mismatch is not in the README/);
});

test('the export refusals must check the KEK right before opening the seal', () => {
  const kekRow = "| `custody_unavailable` | This peer has no usable KEK (`ic-kek-missing`). |\n";
  const moved = README.replace(kekRow, '').replace('| `custody_exists` |', `${kekRow}| \`custody_exists\` |`);
  assert.notEqual(moved, README);
  fails(run({ readme: moved }), /custody_unavailable must come right before seal_failed/);
  const kmRow = README.match(/^\| `key_mismatch` \|.*\n/m)[0];
  const early = README.replace(kmRow, '').replace(kekRow, `${kmRow}${kekRow}`);
  const r = run({ readme: early });
  fails(r, /key_mismatch must come after seal_failed/);
  assert.ok(!r.errors.some((e) => /right before seal_failed/.test(e)));
});

test('the README facts are read from the right sections', () => {
  const f = readmeFacts(README);
  assert.ok(f.defined.includes('ic-seal') && f.defined.includes('ic-origin'));
  assert.ok(f.codes.has('malformed') && f.codes.has('not_assigned_user'));
  assert.ok(!f.codes.has('ic-seal'));
});

test('a schema that defines a property federation would refuse as a secret is refused', () => {
  const r = run({ patchSchemas: (docs) => { docs.audit.properties.signing_key = { type: 'string' }; } });
  fails(r, /schema audit: the property signing_key is a secret's name/);
  const r2 = run({ patchSchemas: (docs) => { docs.custody.$defs.record.properties.kekSecret = { type: 'string' }; } });
  fails(r2, /schema custody: the property kekSecret is a secret's name/);
});
