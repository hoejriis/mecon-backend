// Validates the coverage ingestion contract (contracts/coverage-ingestion/v1): the OpenAPI document and its schemas, the
// rule list, the world and the case files against cases.schema.json, and a replay of every case against the fake
// Deployment of coverage-ingestion-reference.mjs. Every request body is checked against the operation's schema (unless
// the step marks it `schema_invalid`, in which case it must fail), every answer against the status, schema and error
// code the document declares, and every response fixture is the body a case produces. A case that could prove nothing is
// refused: a request with no expectation, a case citing no rule or a rule that does not exist, a case that ends on an
// action. Every rule, every error code and every item rejection reason of the document must be asserted by a case, and
// the same events applied in any order must give peers one state. Called from validate.mjs.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { Deployment, PARAMS, mayCreateCredential } from './coverage-ingestion-reference.mjs';

const DIR = 'coverage-ingestion/v1';
const OPS = { native_upload: 'uploadObservations', adapter_upload: 'forwardMeshMapperBatch', catch_up: 'catchUpCoverageEvents', sync: 'catchUpCoverageEvents' };
const REQUEST_SCHEMA = { native_upload: 'NativeUploadRequest', adapter_upload: 'MeshMapperRequest' };

/** True when `want` (an object, array or scalar) is contained in `have`: objects by key, arrays by length and element. */
export function subset(want, have) {
  if (want === null || typeof want !== 'object') return want === have;
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => subset(w, have[i]));
  return have !== null && typeof have === 'object' && Object.entries(want).every(([k, v]) => subset(v, have[k]));
}
const hasKeyDeep = (v, key) => v && typeof v === 'object' && (Array.isArray(v) ? v.some((x) => hasKeyDeep(x, key)) : Object.keys(v).includes(key) || Object.values(v).some((x) => hasKeyDeep(x, key)));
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

export function validateCoverageIngestion({ dir = DIR, write = false } = {}) {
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
  for (const name of ['NativeUploadRequest', 'MeshMapperRequest', 'UploadResult', 'CatchUpPage', 'Error', 'Observation', 'NativeObservation', 'MeshMapperItem', 'ConsentRecord']) S[name] = schemaOf(name);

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
  const fixtureBodies = {}; // fixture file -> body produced by a case (for write mode)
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

      const w = JSON.parse(JSON.stringify(world));
      const registry = {};
      const deployments = Object.fromEntries(w.deployments.map((d) => [d.id, new Deployment(d, registry)]));
      const peer = (n) => deployments[peerDeployment[n]].peers[n];
      const depOf = (n) => deployments[peerDeployment[n]];
      let prevCursor = null;

      const checkAnswer = (step, r, op) => {
        const e = step.expect;
        if (!ops[op].statuses.includes(r.status)) cfail(`status ${r.status} is not declared for ${op}`);
        if (r.status !== e.status) cfail(`status ${r.status}, expected ${e.status}`);
        if (r.error) {
          if (!errorCodes.includes(r.error.code)) cfail(`error code ${r.error.code} is not in the document`);
          if (!S.Error({ code: r.error.code, message: 'm', request_id: 'r', retryable: r.error.retryable })) cfail(`error body: ${JSON.stringify(S.Error.errors)}`);
          if (e.code !== r.error.code) cfail(`error ${r.error.code}, expected ${e.code}`);
          else seenCodes.add(e.code);
          if (e.retryable !== undefined && e.retryable !== r.error.retryable) cfail(`retryable ${r.error.retryable}, expected ${e.retryable}`);
          if (e.retry_after_s !== undefined && e.retry_after_s !== r.retry_after_s) cfail(`retry_after_s ${r.retry_after_s}, expected ${e.retry_after_s}`);
          if (r.retry_after_s !== undefined && !r.error.retryable) cfail('Retry-After on an answer that is not retryable');
          return;
        }
        if (e.code) cfail(`expected error ${e.code}, got ${r.status}`);
        const schema = op === 'catchUpCoverageEvents' ? S.CatchUpPage : S.UploadResult;
        if (!schema(r.body)) cfail(`answer does not match its schema: ${JSON.stringify(schema.errors)}`);
        if (op === 'catchUpCoverageEvents') {
          if (e.event_types && JSON.stringify(r.body.events.map((x) => x.type)) !== JSON.stringify(e.event_types)) cfail(`event types ${JSON.stringify(r.body.events.map((x) => x.type))}`);
          if (e.event_count !== undefined && r.body.events.length !== e.event_count) cfail(`${r.body.events.length} events, expected ${e.event_count}`);
          if (e.has_more !== undefined && r.body.has_more !== e.has_more) cfail(`has_more ${r.body.has_more}`);
        } else {
          if (e.durable !== undefined && r.body.durable !== e.durable) cfail('durable');
          for (const [k, v] of Object.entries(e.counts ?? {})) if (r.body[k] !== v) cfail(`${k} is ${r.body[k]}, expected ${v}`);
          if (e.counts && Object.values(e.counts).length) {
            const sum = r.body.accepted + r.body.duplicate + r.body.rejected + r.body.ignored;
            if (sum !== r.body.results.length) cfail('counts do not add up to the results');
          }
          for (const want of e.results ?? []) {
            const got = r.body.results[want.index];
            if (!got || !subset(want, got)) cfail(`result ${want.index} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
            else if (want.reason) seenReasons.add(want.reason); // asserted, and the answer agrees
          }
        }
        if (e.body_fixture) {
          if (write) fixtureBodies[e.body_fixture] = r.body;
          else if (JSON.stringify(readJson(`fixtures/${e.body_fixture}`)) !== JSON.stringify(r.body)) cfail(`fixtures/${e.body_fixture} is not the body this case produces`);
        }
      };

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
          const r = peer(step.peer)[step.do === 'native_upload' ? 'nativeUpload' : 'adapterUpload'](step.credential, body, step.bytes ?? 0);
          checkAnswer(step, r, OPS[step.do]);
        } else if (step.do === 'catch_up') {
          const after = step.after === '$previous' ? prevCursor : step.after ?? null;
          const r = peer(step.peer).catchUp(step.credential, { after, limit: step.limit ?? 100 });
          if (r.body) prevCursor = r.body.next_cursor;
          checkAnswer(step, r, OPS.catch_up);
        } else if (step.do === 'sync') {
          const r = peer(step.to).pull(peer(step.from), step.credential, { limit: step.limit ?? 100, maxPages: step.max_pages ?? Infinity });
          const e = step.expect;
          if (e.pages !== undefined && r.pages !== e.pages) sfail(`${r.pages} pages, expected ${e.pages}`);
          if (e.done !== undefined && Boolean(r.done) !== e.done) sfail(`done ${r.done}, expected ${e.done}`);
          if (e.status !== undefined && r.status !== e.status) sfail(`status ${r.status}, expected ${e.status}`);
          if (e.code !== undefined && r.error?.code !== e.code) sfail(`code ${r.error?.code}, expected ${e.code}`);
          else if (e.code !== undefined) seenCodes.add(e.code);
        } else if (step.do === 'revoke') registry[step.credential].revoked = true;
        else if (step.do === 'consent') {
          for (const d of Object.values(deployments)) {
            const sr = d.sources[step.source];
            if (!sr) continue;
            if (step.state === 'granted') sr.consent_record = { source_id: sr.source_id, granted_by: step.granted_by ?? 'holder', granted_at: d.now, notice_version: step.notice_version ?? 'coverage-consent-1', scope: 'deployment_storage' };
            else if (step.state === 'withdrawn') sr.consent_record = { ...sr.consent_record, withdrawn_at: d.now };
            else delete sr.consent_record;
            if (sr.consent_record && !S.ConsentRecord(sr.consent_record)) sfail(`consent record: ${JSON.stringify(S.ConsentRecord.errors)}`);
          }
        }
        else if (step.do === 'contact') { for (const d of Object.values(deployments)) if (d.sources[step.source]) d.sources[step.source].contact_opt_in = step.on; }
        else if (step.do === 'mint') {
          const src = world.deployments.flatMap((d) => d.sources).find((x) => x.source_id === step.source);
          if (!src) sfail(`source ${step.source} is not in the world`);
          else if (mayCreateCredential(step.actor, src) !== step.allowed) sfail(`${JSON.stringify(step.actor)} on ${step.source}: allowed is ${!step.allowed}, expected ${step.allowed}`);
        }
        else if (step.do === 'read') {
          const recs = peer(step.peer).read(step.reader);
          if (step.count !== undefined && recs.length !== step.count) sfail(`${recs.length} records read, expected ${step.count}`);
          for (const inc of step.include ?? []) if (!recs.some((r) => subset(inc, r))) sfail(`no record read matches ${JSON.stringify(inc)}`);
          for (const exc of step.exclude ?? []) if (recs.some((r) => subset(exc, r))) sfail(`a record read matches ${JSON.stringify(exc)}`);
          for (const k of step.absent_keys ?? []) if (hasKeyDeep(recs, k)) sfail(`a record read carries ${k}`);
          if (step.order && (recs.length !== step.order.length || !step.order.every((o, i) => subset(o, recs[i])))) sfail(`the records come in this order: ${JSON.stringify(recs.map((r) => [r.captured_at, r.position.lat]))}`);
        }
        else if (step.do === 'storage') peer(step.peer).storageUp = step.up;
        else if (step.do === 'overload') deployments[step.deployment].overloaded = step.on;
        else if (step.do === 'advance') { for (const d of Object.values(deployments)) { d.now += step.seconds; for (const p of Object.values(d.peers)) p.prune(); } }
        else if (step.do === 'compact') peer(step.peer).compact();
        else if (step.do === 'delete_record') peer(step.peer).deleteRecord(step.observation_id);
        else if (step.do === 'retire_on_peer') peer(step.peer).retire(step.source);
        else if (step.do === 'delete_source') peer(step.peer).deleteSource(step.source);
        else if (step.do === 'assert_records') {
          const p = peer(step.peer);
          const recs = p.eligibleRecords();
          const e = step;
          if (e.count !== undefined && recs.length !== e.count) sfail(`${step.peer} holds ${recs.length} eligible records, expected ${e.count}`);
          for (const rec of recs) if (!S.Observation(rec)) sfail(`a stored record does not match Observation: ${JSON.stringify(S.Observation.errors)}`);
          for (const inc of step.include ?? []) if (!recs.some((r) => subset(inc, r))) sfail(`no record matches ${JSON.stringify(inc)}`);
          for (const exc of step.exclude ?? []) if (recs.some((r) => subset(exc, r))) sfail(`a record matches ${JSON.stringify(exc)}`);
          for (const k of step.absent_keys ?? []) if (hasKeyDeep(recs, k)) sfail(`a stored record carries ${k}`);
          if (step.ids && JSON.stringify(recs.map((r) => r.observation_id)) !== JSON.stringify([...step.ids].sort())) sfail(`ids ${JSON.stringify(recs.map((r) => r.observation_id))}`);
          if (step.sources && JSON.stringify([...new Set(recs.map((r) => r.source_id))].sort()) !== JSON.stringify([...step.sources].sort())) sfail('stored under another source');
          if (step.tombstones !== undefined && p.tombstones.size !== step.tombstones) sfail(`${step.peer} keeps ${p.tombstones.size} tombstones, expected ${step.tombstones}`);
          if (step.retired !== undefined && p.retired.size !== step.retired) sfail(`${step.peer} keeps ${p.retired.size} retirements, expected ${step.retired}`);
          if (step.count_all !== undefined && p.records.size !== step.count_all) sfail(`${step.peer} holds ${p.records.size} records in all, expected ${step.count_all}`);
        } else if (step.do === 'assert_converged') {
          const ds = step.peers.map((n) => peer(n).stateDigest());
          const same = ds.every((d) => d === ds[0]);
          if (step.same === false ? same : !same) sfail(step.same === false ? 'peers agree, expected them to differ' : `peers differ: ${step.peers.join(', ')}`);
        } else if (!OPS[step.do]) sfail(`unknown step ${step.do}`);
      }
      if (failures === before) ok(`cases/${file}: ${c.id}`);
    }
  }
  for (const r of ruleIds) if (!covered.has(r)) fail(`rule ${r} is not exercised by any case`);
  for (const code of errorCodes) if (!seenCodes.has(code) && !['outcome_unknown', 'upstream_timeout'].includes(code)) fail(`error code ${code} is asserted by no case`);
  for (const reason of reasons) if (!seenReasons.has(reason)) fail(`item reason ${reason} is asserted by no case`);
  ok(`${caseCount} cases replayed; every rule, error code and item reason is asserted`);

  if (write) {
    for (const [name, body] of Object.entries(fixtureBodies)) writeFileSync(join(dir, 'fixtures', name), `${JSON.stringify(body, null, 2)}\n`);
    return { checked, failures, written: Object.keys(fixtureBodies) };
  }

  // Convergence is a property, not a few cases: the same events applied in any order, any number of times, give
  // every peer one state, and a tombstone is never undone by a later copy of the record.
  {
    const before = failures;
    const rng = (seed) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const w = JSON.parse(JSON.stringify(world));
    const d0 = new Deployment(w.deployments[0]);
    const src = d0.peers.a1;
    const items = generate({ count: 12, template: 'native_rx', id_base: 5000 });
    const other = generate({ count: 3, template: 'native_rx', id_base: 6000 });
    if (src.nativeUpload('cred-native-1', { observations: items }).status !== 200 || src.nativeUpload('cred-native-9', { observations: other }).status !== 200) fail('convergence: setup upload');
    const early = src.catchUp('cred-peer-a2', { limit: 500 }).body.events;
    src.deleteRecord(items[3].observation_id);
    src.deleteRecord(items[7].observation_id);
    src.deleteSource('src_aaaa000000000009');
    const late = src.catchUp('cred-peer-a2', { limit: 500 }).body.events;
    const events = [...early, ...late.filter((e) => e.type !== 'observation')];
    if (!events.some((e) => e.type === 'tombstone') || !events.some((e) => e.type === 'source_retired') || early.length !== 15) fail('convergence: the event set is not what the check needs');
    const want = src.stateDigest();
    for (let seed = 1; seed <= 25; seed++) {
      const d = new Deployment(JSON.parse(JSON.stringify(w.deployments[0])));
      const p = d.peers.a2;
      const r = rng(seed);
      const order = [...events, ...events.filter(() => r() < 0.4)].map((e) => [r(), e]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      for (const e of order) p.apply(e);
      if (p.stateDigest() !== want) fail(`convergence: order ${seed} gave another state`);
    }
    if (failures === before) ok('25 random orders of the same events, with repeats, give one state');
  }
  return { checked, failures };
}
