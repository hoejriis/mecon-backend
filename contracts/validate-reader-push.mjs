// Executes the Reader API's Web Push cases (contracts/reader-api/v1/cases/push.json) against the reference Backend of
// reader-push-reference.mjs, in the format and with the replay rules of cases/README.md, including its `observe` steps
// (what the synthetic push service accepted). The static validation of the same file against the OpenAPI document is
// validate-reader-cases.mjs. After every step the replay checks what no expectation can forget: no push is larger than
// the payload limit, carries a subscription key or goes to a user who cannot read its conversation; no Topic contains an
// id; no answer carries a subscription's auth secret; no two subscriptions share an endpoint; no subscription outlives its
// session or names an endpoint off the allowlist. It also refuses a case that cannot fail, and requires every operation,
// every refusal, every endpoint rule, every preference and every way a subscription ends to be exercised by a case.
// Called from validate.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { replayCase } from './validate-reader-chat-send.mjs';
import { PushBackend, CONTRACT_VERSION, PUSH_OPERATIONS, PUSH_WRITE_OPERATIONS, PUSH_FIELDS } from './reader-push-reference.mjs';

export const MIN_CASES = 35;

export function validateReaderPush(dir = 'reader-api/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', m); };
  const ok = (m) => { checked++; console.log('ok  ', m); };
  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  const read = (f) => JSON.parse(readFileSync(join(dir, 'cases', f), 'utf8'));
  if (`mecon-reader-api/${String(doc.info.version).split('.')[0]}` !== CONTRACT_VERSION) fail(`the reference models ${CONTRACT_VERSION}, the document is mecon-reader-api/${doc.info.version}`);
  const worlds = read('worlds.json');
  const declared = worlds.observables?.pushes?.fields ?? [];
  if (declared.join() !== PUSH_FIELDS.join()) fail(`worlds.json declares the push fields [${declared}], the reference observes [${PUSH_FIELDS}]`);
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const cache = new Map();
  const schemaValidator = (name) => {
    if (!cache.has(name)) cache.set(name, ajv.compile({ $ref: `openapi#/components/schemas/${name}` }));
    return cache.get(name);
  };
  const payloadValid = schemaValidator('PushPayload');
  const world = worlds.worlds['web-push'];
  if (!world) { fail('worlds.json has no web-push world'); return { checked, failures }; }

  const codes = new Set();
  const ops = new Set();
  const modes = new Set();
  const actions = new Set();
  const switchesUsed = new Set();
  const headersSeen = new Set();
  const observedWhere = new Set();
  let observeSteps = 0;
  let total = 0;
  const data = read('push.json');
  for (const c of data.cases) {
    total++;
    if (c.world !== 'web-push') { fail(`${c.id}: runs in ${c.world}, not web-push`); continue; }
    const before = failures;
    const { errors, backend } = replayCase(c, world, schemaValidator, (w) => new PushBackend(w), 'invariant');
    for (const e of errors) fail(e);
    // Every push the reference made is a PushPayload, so the schema and the model agree.
    for (const p of backend.pushes) {
      const { endpoint, user, topic, urgency, ttl, bytes, _keys, ...payload } = p;
      if (!payloadValid(payload)) fail(`${c.id}: a push that is not a PushPayload: ${JSON.stringify(payloadValid.errors).slice(0, 200)}`);
    }
    for (const [i, s] of c.steps.entries()) if (s.request && !s.expect?.status) fail(`${c.id} step ${i + 1}: a request that expects no status`);
    for (const s of c.steps) {
      if (s.action) { actions.add(s.action); if (s.action === 'set-switch') switchesUsed.add(s.args.switch); continue; }
      if (s.observe) { observeSteps++; for (const mm of s.expect.match ?? []) for (const k of Object.keys(mm.where)) observedWhere.add(k); continue; }
      for (const h of Object.keys(s.expect?.headers ?? {})) headersSeen.add(h.toLowerCase());
      ops.add(s.request.operation);
      if (s.request.csrf) modes.add(`${s.request.operation}:csrf:${s.request.csrf}`);
      if (s.request.origin) modes.add(`${s.request.operation}:origin:${s.request.origin}`);
      if (s.expect.body?.['/code']) codes.add(s.expect.body['/code']);
    }
    if (failures === before) ok(`${dir}/cases/push.json ${c.id}`);
  }
  if (total < MIN_CASES) fail(`${total} cases execute, at least ${MIN_CASES} are required`);
  else ok(`${total} Web Push cases executed by the reference`);
  for (const op of [...PUSH_OPERATIONS, 'logout']) if (!ops.has(op)) fail(`no case exercises ${op}`);
  for (const op of PUSH_WRITE_OPERATIONS) for (const mode of ['csrf:wrong', 'origin:foreign']) if (!modes.has(`${op}:${mode}`)) fail(`no case refuses ${op} for ${mode}`);
  for (const code of ['push_endpoint_rejected', 'revision_conflict', 'csrf_failed', 'origin_rejected', 'unauthenticated', 'not_found', 'invalid', 'throttled']) if (!codes.has(code)) fail(`no case asserts the refusal ${code}`);
  if (!headersSeen.has('retry-after')) fail('no case asserts Retry-After on a throttled answer');
  for (const a of ['receive-direct', 'receive-channel', 'renew-session', 'end-session', 'push-service-gone', 'rotate-push-key', 'set-switch']) if (!actions.has(a)) fail(`no case uses the action ${a}`);
  for (const sw of ['web_push', 'push_throttle']) if (!switchesUsed.has(sw)) fail(`no case uses the switch ${sw}`);
  for (const f of PUSH_FIELDS.filter((f) => f !== '/bytes')) if (!observedWhere.has(f)) fail(`no case observes the push field ${f}`);
  if (observeSteps < 20) fail(`${observeSteps} observe steps, at least 20 are required`);
  return { checked, failures };
}
