// Executes the Reader API's native coverage credential cases (contracts/reader-api/v1/cases/native.json) against the
// reference Backend of reader-native-reference.mjs, in the format and with the replay rules of cases/README.md. The
// static validation of the same file against the OpenAPI document is validate-reader-cases.mjs. After every step the
// replay checks what no expectation can forget: a source has at most one active credential and a retired source none,
// a revoked credential stays revoked, nothing is stored unless the credential was active and consent granted at that
// moment, a credential's value is in exactly one answer (the one that issued it), and a list or get shows the
// caller's own sources only. It also refuses a case that cannot fail (a request with no status, a refusal of a write
// after which nothing is read) and requires every operation, every status the rules decide, every refusal, every
// action, the switch, both write refusals (CSRF and origin), every upload answer and both observables to be exercised
// by a case. Called from validate.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { replayCase } from './validate-reader-chat-send.mjs';
import { NativeBackend, CONTRACT_VERSION, NATIVE_OPERATIONS, NATIVE_WRITE_OPERATIONS, NATIVE_REFUSALS, UPLOAD_ANSWERS } from './reader-native-reference.mjs';

export const MIN_CASES = 25;
export const WORLD = 'native-coverage';
/** Operation and status pairs a case must assert, each the answer of a rule of the section. */
export const REQUIRED_STATUSES = [
  'createCoverageSource:201', 'createCoverageSource:200', 'createCoverageSource:409', 'createCoverageSource:422', 'createCoverageSource:403',
  'recordCoverageConsent:201', 'recordCoverageConsent:200', 'recordCoverageConsent:409', 'recordCoverageConsent:422', 'recordCoverageConsent:404',
  'withdrawCoverageConsent:200', 'withdrawCoverageConsent:409', 'withdrawCoverageConsent:404',
  'rotateCoverageCredential:201', 'rotateCoverageCredential:200', 'rotateCoverageCredential:409', 'rotateCoverageCredential:404',
  'revokeCoverageCredential:200', 'revokeCoverageCredential:404', 'getCoverageSource:200', 'getCoverageSource:404', 'listCoverageSources:200',
];

export function validateReaderNative(dir = 'reader-api/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', m); };
  const ok = (m) => { checked++; console.log('ok  ', m); };
  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  const read = (f) => JSON.parse(readFileSync(join(dir, 'cases', f), 'utf8'));
  if (`mecon-reader-api/${String(doc.info.version).split('.')[0]}` !== CONTRACT_VERSION) fail(`the reference models ${CONTRACT_VERSION}, the document is mecon-reader-api/${doc.info.version}`);
  const worlds = read('worlds.json');
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const cache = new Map();
  const schemaValidator = (name) => {
    if (!cache.has(name)) cache.set(name, ajv.compile({ $ref: `openapi#/components/schemas/${name}` }));
    return cache.get(name);
  };
  const world = worlds.worlds[WORLD];
  if (!world) { fail(`worlds.json has no ${WORLD} world`); return { checked, failures }; }
  // The world holds no source and no fleet right: every source a case uses it creates through the API.
  if (world.sources || world.credentials) fail('worlds.json: the world holds a source or a credential; cases create them through the API');
  if (!(world.observables ?? []).includes('native-uploads') || !(world.observables ?? []).includes('retired-sources')) fail('worlds.json: the world does not offer both observables');
  if (!Object.values(world.users).some((u) => u.role === 'instance_admin')) fail('worlds.json: the world has no Instance Admin');

  const codes = new Set();
  const ops = new Set();
  const modes = new Set();
  const statuses = new Set();
  const actions = new Set();
  const switchesUsed = new Set();
  const uploads = new Set();
  const observed = new Set();
  let total = 0;
  const data = read('native.json');
  if (data.contract !== CONTRACT_VERSION) fail(`native.json names ${data.contract}, the reference models ${CONTRACT_VERSION}`);
  for (const c of data.cases) {
    total++;
    if (c.world !== WORLD) { fail(`${c.id}: runs in ${c.world}, not ${WORLD}`); continue; }
    const before = failures;
    const { errors } = replayCase(c, world, schemaValidator, (w) => new NativeBackend(w), 'invariant');
    for (const e of errors) fail(e);
    // A case that cannot fail proves nothing.
    for (const [i, s] of c.steps.entries()) if (s.request && !s.expect?.status) fail(`${c.id} step ${i + 1}: a request that expects no status`);
    // A refusal of a write is shown to change nothing: a case that is refused a write reads a source or the uploads afterwards.
    const refused = c.steps.findIndex((s) => s.request && NATIVE_WRITE_OPERATIONS.includes(s.request.operation) && [403, 409, 422].includes(s.expect?.status));
    if (refused >= 0 && !c.steps.slice(refused + 1).some((s) => s.observe || ['listCoverageSources', 'getCoverageSource'].includes(s.request?.operation))) fail(`${c.id}: a write is refused and nothing is read afterwards`);
    for (const s of c.steps) {
      if (s.action) { actions.add(s.action); if (s.action === 'set-switch') switchesUsed.add(s.args.switch); continue; }
      if (s.observe) {
        observed.add(s.observe);
        for (const mm of s.expect.match ?? []) { if (mm.where['/code'] !== undefined) uploads.add(mm.where['/code']); }
        continue;
      }
      ops.add(s.request.operation);
      statuses.add(`${s.request.operation}:${s.expect.status}`);
      if (s.request.csrf) modes.add(`${s.request.operation}:csrf:${s.request.csrf}`);
      if (s.request.origin) modes.add(`${s.request.operation}:origin:${s.request.origin}`);
      if (s.expect.body?.['/code']) codes.add(s.expect.body['/code']);
      if (s.request.operation === 'createCoverageSource' && s.expect.status === 403 && s.expect.body?.['/code'] === 'forbidden') modes.add('agent-token:createCoverageSource');
      if (s.as === 'script' && s.expect.status === 403 && s.expect.body?.['/code'] === 'forbidden') modes.add(`agent-token:${s.request.operation}`);
    }
    if (failures === before) ok(`${dir}/cases/native.json ${c.id}`);
  }
  if (total < MIN_CASES) fail(`${total} cases execute, at least ${MIN_CASES} are required`);
  else ok(`${total} native coverage credential cases executed by the reference`);
  for (const op of [...NATIVE_OPERATIONS, 'getSession', 'logout']) if (!ops.has(op)) fail(`no case exercises ${op}`);
  for (const st of REQUIRED_STATUSES) if (!statuses.has(st)) fail(`no case asserts ${st}`);
  for (const op of NATIVE_WRITE_OPERATIONS) for (const mode of ['csrf:wrong', 'origin:foreign']) if (!modes.has(`${op}:${mode}`)) fail(`no case refuses ${op} for ${mode}`);
  for (const op of NATIVE_WRITE_OPERATIONS) if (!modes.has(`agent-token:${op}`)) fail(`no case refuses ${op} for an agent token`);
  for (const code of [...Object.keys(NATIVE_REFUSALS), 'conflict', 'not_found', 'unauthenticated', 'forbidden', 'csrf_failed', 'origin_rejected', 'invalid']) if (!codes.has(code)) fail(`no case asserts the refusal ${code}`);
  for (const a of ['set-switch', 'native-upload', 'delete-account', 'agent-token', 'end-session', 'sign-in']) if (!actions.has(a)) fail(`no case uses the action ${a}`);
  if (!switchesUsed.has('coverage_sources')) fail('no case uses the switch coverage_sources');
  for (const code of UPLOAD_ANSWERS.filter((x) => x !== null)) if (!uploads.has(code)) fail(`no case asserts the upload answer ${code}`);
  if (!uploads.has(null)) fail('no case asserts an accepted upload');
  for (const o of ['native-uploads', 'retired-sources']) if (!observed.has(o)) fail(`no case reads the observable ${o}`);
  return { checked, failures };
}
