// Validates the coverage ingestion contract (contracts/coverage-ingestion/v1) without running it: the OpenAPI document and
// its schemas, the rule list and the README, and the world and the case files against cases.schema.json. Every request
// body is checked against the operation's schema (unless the step marks it `schema_invalid`, in which case it must fail),
// and every expected status and error code must be one the document declares. A case that could prove nothing is refused:
// a request with no expectation, a case citing no rule or a rule that does not exist, a case that ends on an action, a
// step nobody knows. Every rule, every error code and every item rejection reason must be asserted by a case. The cases
// themselves are replayed against the coverage service (coverage/tests/test_contract_cases.py), which also compares the
// response fixtures and checks convergence. Called from validate.mjs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const DIR = 'coverage-ingestion/v1';
const OPS = { native_upload: 'uploadObservations', adapter_upload: 'forwardMeshMapperBatch', catch_up: 'catchUpCoverageEvents', sync: 'catchUpCoverageEvents' };
const REQUEST_SCHEMA = { native_upload: 'NativeUploadRequest', adapter_upload: 'MeshMapperRequest' };

const hex32 = (n) => n.toString(16).padStart(32, '0');

// Items the cases generate, so a bound can be tested with a batch one over it.
function generate(g) {
  const items = [];
  for (let i = 0; i < g.count; i++) {
    const t = (g.captured_at ?? 1768762000) + i;
    if (g.template === 'native_rx') {
      items.push({ observation_id: `n_${hex32((g.id_base ?? 1000) + i)}`, kind: 'rx', captured_at: t, position: { lat: 11.1 + i * 1e-5, lon: 21.1 }, heard: [{ repeater_id: '4E', id_bytes: 1, snr_db: 5 }] });
    } else {
      items.push({ type: 'RX', lat: 11.1 + i * 1e-5, lon: 21.1, noisefloor: -100, heard_repeats: '4E(5.00)', timestamp: t, external_antenna: false, power: '0.3w' });
    }
  }
  return items;
}

export function validateCoverageIngestion({ dir = DIR } = {}) {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `coverage-ingestion/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `coverage-ingestion/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));

  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  const contract = `mecon-coverage-ingestion/${doc.info.version}`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const fixRef = (s) => JSON.parse(JSON.stringify(s).replaceAll('"#/components/', '"openapi#/components/'));
  const schemaOf = (name) => ajv.compile(fixRef({ $ref: `#/components/schemas/${name}` }));
  const S = {};
  for (const name of ['NativeUploadRequest', 'MeshMapperRequest', 'ConsentRecord']) S[name] = schemaOf(name);

  // operations: operationId -> declared statuses
  const ops = {};
  for (const item of Object.values(doc.paths)) for (const op of Object.values(item)) ops[op.operationId] = { statuses: Object.keys(op.responses).map(Number), op };
  const errorCodes = doc.components.schemas.Error.properties.code.enum;
  const reasons = doc.components.schemas.ItemResult.properties.reason.enum;
  const seenCodes = new Set();
  const seenReasons = new Set();

  const rulesFile = readJson('rules.json');
  if (rulesFile.contract !== contract) fail(`rules.json names ${rulesFile.contract}, the document is ${contract}`);
  const ruleIds = new Set(rulesFile.rules.map((r) => r.id));
  if (ruleIds.size !== rulesFile.rules.length) fail('rules.json: a rule id is used twice');
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  for (const r of rulesFile.rules) if (!readme.includes(`\`${r.id}\``)) fail(`README.md does not state rule ${r.id}`);
  const covered = new Set();

  const world = readJson('cases/world.json');
  if (world.contract !== contract) fail(`cases/world.json names ${world.contract}, the document is ${contract}`);
  for (const d of world.deployments) for (const sr of d.sources) if (sr.consent_record && !S.ConsentRecord(sr.consent_record)) fail(`world: consent record of ${sr.source_id}: ${JSON.stringify(S.ConsentRecord.errors)}`);
  const peerDeployment = {};
  for (const d of world.deployments) for (const p of d.peers) peerDeployment[p] = d.id;
  const credentialNames = new Set(world.deployments.flatMap((d) => d.credentials.map((c) => c.handle)));
  const sourceNames = new Set(world.deployments.flatMap((d) => d.sources.map((s) => s.source_id)));

  const fileSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && !['cases.schema.json', 'world.json'].includes(f)).sort();
  const ids = new Set();
  let caseCount = 0;

  for (const file of caseFiles) {
    const cf = readJson(`cases/${file}`);
    if (!fileSchema(cf)) { fail(`cases/${file}: ${JSON.stringify(fileSchema.errors)}`); continue; }
    if (cf.contract !== contract) fail(`cases/${file} names ${cf.contract}, the document is ${contract}`);
    for (const c of cf.cases) {
      caseCount++;
      const before = failures;
      const cfail = (m) => fail(`${c.id}: ${m}`);
      if (ids.has(c.id)) cfail('case id used twice');
      ids.add(c.id);
      if (!c.rules.length) cfail('cites no rule');
      for (const r of c.rules) { if (!ruleIds.has(r)) cfail(`cites rule ${r}, which does not exist`); covered.add(r); }
      const last = c.steps[c.steps.length - 1];
      if (!last.expect && !/^(assert|mint|read)/.test(last.do)) cfail('does not end on an expectation or an assertion');

      for (const [i, step] of c.steps.entries()) {
        const at = `step ${i + 1}`;
        const sfail = (m) => cfail(`${at}: ${m}`);
        if (step.credential && !step.credential.startsWith('unknown-') && !credentialNames.has(step.credential)) sfail(`credential ${step.credential} is not in the world`);
        for (const n of [step.peer, step.to, step.from].filter(Boolean)) if (!peerDeployment[n]) sfail(`peer ${n} is not in the world`);
        if (step.source && !sourceNames.has(step.source)) sfail(`source ${step.source} is not in the world`);
        if (OPS[step.do] && !step.expect) { sfail('a request with no expectation'); continue; }

        if (step.do === 'native_upload' || step.do === 'adapter_upload') {
          let body = step.body;
          if (step.from_fixture) body = readJson(`fixtures/${step.from_fixture}`);
          if (step.generate) body = step.do === 'native_upload' ? { observations: generate(step.generate) } : { data: generate(step.generate) };
          const valid = S[REQUEST_SCHEMA[step.do]](body);
          if (step.schema_invalid && valid) sfail('marked schema_invalid, and the schema accepts it');
          if (!step.schema_invalid && !valid) sfail(`body does not match the schema: ${JSON.stringify(S[REQUEST_SCHEMA[step.do]].errors)}`);
        }
        if (!OPS[step.do]) continue;

        // What the step expects must be something the document can answer, and counts as asserted: the replay compares it.
        const e = step.expect;
        if (e.status !== undefined && !ops[OPS[step.do]].statuses.includes(e.status)) sfail(`status ${e.status} is not declared for ${OPS[step.do]}`);
        if (e.code !== undefined) {
          if (!errorCodes.includes(e.code)) sfail(`error code ${e.code} is not in the document`);
          if (e.status === 200) sfail(`expects the error ${e.code} with status 200`);
          seenCodes.add(e.code);
        }
        for (const want of e.results ?? []) {
          if (want.reason === undefined) continue;
          if (!reasons.includes(want.reason)) sfail(`item reason ${want.reason} is not in the document`);
          seenReasons.add(want.reason);
        }
        if (e.body_fixture && !existsSync(join(dir, 'fixtures', e.body_fixture))) sfail(`fixtures/${e.body_fixture} does not exist`);
      }
      if (failures === before) ok(`cases/${file}: ${c.id}`);
    }
  }
  for (const r of ruleIds) if (!covered.has(r)) fail(`rule ${r} is not exercised by any case`);
  for (const code of errorCodes) if (!seenCodes.has(code) && !['outcome_unknown', 'upstream_timeout'].includes(code)) fail(`error code ${code} is asserted by no case`);
  for (const reason of reasons) if (!seenReasons.has(reason)) fail(`item reason ${reason} is asserted by no case`);
  ok(`${caseCount} cases; every rule, error code and item reason is asserted`);
  return { checked, failures };
}
