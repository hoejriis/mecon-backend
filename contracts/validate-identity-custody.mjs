// Validates the identity custody contract (contracts/identity-custody/v1), draft.1 part one: the export, sealed copy, custody and
// audit schemas against golden and refused examples, and three checks the schemas alone do not make:
// - no property name a schema defines, and no key of a golden document, is a secret's name by the federation contract's rule
//   (fd-no-secrets), so a custody event can travel as federated data and an audit entry or a view cannot be read as one
//   (ic-audit-no-material, ic-federate);
// - every refusal code the README's table lists is in the refusal schema, and the reverse;
// - the export refusals keep the order of ic-export-accept: the KEK check right before the seal is opened;
// - every rule id the README cites is defined once in its Rules list, and every defined rule is cited outside that list.
// The cases and the reference model are the next part of the draft. Called from validate.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { isSecretName } from './federation-reference.mjs';

const DIR = new URL('./identity-custody/v1/', import.meta.url).pathname;
const SCHEMAS = { export: 'export.schema.json', sealed_copy: 'sealed-copy.schema.json', custody: 'custody.schema.json', audit: 'audit.schema.json' };
const GOLDEN_SCHEMA = (name) => (name.startsWith('audit_') ? 'audit' : name.startsWith('custody_') ? 'custody' : name);
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** Every property name defined anywhere in a schema document. */
export function propertyNames(schema) {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    if (v.properties && typeof v.properties === 'object') out.push(...Object.keys(v.properties));
    for (const c of Object.values(v)) walk(c);
  };
  walk(schema);
  return out;
}

/** Every key of a document, at any depth. */
export function keysOf(doc) {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, c] of Object.entries(v)) { out.push(k); walk(c); }
  };
  walk(doc);
  return out;
}

/** The refusal codes of the README's export table and its use sentence, and the rule ids it defines and cites. */
export function readmeFacts(text) {
  const rulesAt = text.indexOf('\n## Rules\n');
  const rulesEnd = text.indexOf('\n## ', rulesAt + 1);
  const rulesBlock = text.slice(rulesAt, rulesEnd);
  const defined = [...rulesBlock.matchAll(/^- `(ic-[a-z0-9-]+)`:/gm)].map((m) => m[1]);
  const outside = text.slice(0, rulesAt) + text.slice(rulesEnd);
  const cited = new Set([...outside.matchAll(/`(ic-[a-z0-9-]+)`/g)].map((m) => m[1]));
  const refAt = text.indexOf('\n## Refusals\n');
  const refBlock = text.slice(refAt, text.indexOf('\n## ', refAt + 1));
  const exportTable = refBlock.slice(0, refBlock.indexOf('A use of a copy'));
  const exportOrder = [...exportTable.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  const codes = new Set([...refBlock.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]));
  for (const m of refBlock.matchAll(/with `([a-z_]+)`/g)) codes.add(m[1]);
  return { defined, cited, codes, exportOrder };
}

export function validateIdentityCustody({ dir = DIR, readme = readFileSync(join(dir, 'README.md'), 'utf8'), examples = read(join(dir, 'fixtures/examples.json')), patchSchemas = null } = {}) {
  let checked = 0;
  const errors = [];
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const docs = Object.fromEntries(Object.entries(SCHEMAS).map(([k, f]) => [k, read(join(dir, 'schemas', f))]));
  if (patchSchemas) patchSchemas(docs);
  for (const s of Object.values(docs)) ajv.addSchema(s);
  const check = Object.fromEntries(Object.entries(docs).map(([k, s]) => [k, ajv.getSchema(s.$id)]));

  for (const [k, s] of Object.entries(docs)) {
    for (const name of propertyNames(s)) if (isSecretName(name)) errors.push(`identity-custody schema ${k}: the property ${name} is a secret's name by fd-no-secrets`);
  }
  for (const [name, doc] of Object.entries(examples.golden ?? {})) {
    checked += 1;
    const v = check[GOLDEN_SCHEMA(name)];
    if (!v) { errors.push(`identity-custody golden ${name}: no schema for it`); continue; }
    if (!v(doc)) errors.push(`identity-custody golden ${name}: ${ajv.errorsText(v.errors)}`);
    for (const key of keysOf(doc)) if (isSecretName(key)) errors.push(`identity-custody golden ${name}: the key ${key} is a secret's name by fd-no-secrets`);
  }
  for (const kind of Object.keys(SCHEMAS)) if (!Object.keys(examples.golden ?? {}).some((n) => GOLDEN_SCHEMA(n) === kind)) errors.push(`identity-custody: no golden document for the ${kind} schema`);
  for (const [i, x] of (examples.invalid ?? []).entries()) {
    checked += 1;
    const v = check[x.schema];
    if (!v) { errors.push(`identity-custody invalid ${i}: no schema ${x.schema}`); continue; }
    if (!x.why) errors.push(`identity-custody invalid ${i}: no reason given`);
    if (v(x.doc)) errors.push(`identity-custody invalid ${i} (${x.why}): accepted by the ${x.schema} schema`);
  }

  const { defined, cited, codes, exportOrder } = readmeFacts(readme);
  // ic-export-accept: the KEK check comes after every check that needs no private material and right before the seal is opened.
  const ku = exportOrder.indexOf('custody_unavailable');
  const sf = exportOrder.indexOf('seal_failed');
  if (ku < 0 || sf !== ku + 1) errors.push('identity-custody README: custody_unavailable must come right before seal_failed in the export refusals (ic-export-accept)');
  for (const late of ['key_mismatch', 'custody_exists']) if (exportOrder.indexOf(late) < sf) errors.push(`identity-custody README: ${late} must come after seal_failed in the export refusals`);
  const seen = new Set();
  for (const id of defined) { if (seen.has(id)) errors.push(`identity-custody README: the rule ${id} is defined twice`); seen.add(id); }
  for (const id of cited) if (!seen.has(id)) errors.push(`identity-custody README: the rule ${id} is cited and not defined`);
  for (const id of seen) if (!cited.has(id)) errors.push(`identity-custody README: the rule ${id} is defined and never cited`);
  const schemaCodes = new Set(docs.custody.$defs.refusal.properties.code.enum);
  for (const c of codes) if (!schemaCodes.has(c)) errors.push(`identity-custody: the README's refusal ${c} is not in the refusal schema`);
  for (const c of schemaCodes) if (!codes.has(c)) errors.push(`identity-custody: the refusal schema's ${c} is not in the README`);
  checked += 1;

  for (const e of errors) console.error(e);
  return { checked, failures: errors.length, errors };
}
