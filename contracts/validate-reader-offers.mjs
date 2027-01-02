// Executes the Reader API's device assignment offer cases (contracts/reader-api/v1/cases/offers.json) against the
// reference Backend of reader-offers-reference.mjs, in the format and with the replay rules of cases/README.md. The
// static validation of the same file against the OpenAPI document is validate-reader-cases.mjs. After every step the
// replay checks what no expectation can forget: an assignment changes only by an accepted offer, an offer is accepted
// only while its offerer holds device.assign, a final state stays final, and no answer carries an email address. It
// also refuses a world that gives a device two pending offers, a case that cannot fail (a request with no status, an accept that never reads GET /devices afterwards)
// and requires every operation, every refusal, every action, the switch, both write refusals (CSRF and origin) and
// every rule of the section to be exercised by a case. Called from validate.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { replayCase } from './validate-reader-chat-send.mjs';
import { OffersBackend, CONTRACT_VERSION, OFFER_OPERATIONS, OFFER_WRITE_OPERATIONS, OFFER_REFUSALS } from './reader-offers-reference.mjs';

export const MIN_CASES = 19;
export const WORLD = 'assignment-offers';

export function validateReaderOffers(dir = 'reader-api/v1') {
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
  // Every offer of the world is to and by an account of the world, for a device of it.
  for (const [n, o] of Object.entries(world.offers ?? {})) {
    if (!world.users[o.to] || !world.users[o.by] || !world.devices[o.device]) fail(`worlds.json: the offer ${n} names an account or device the world does not have`);
    if (o.to === o.by) fail(`worlds.json: the offer ${n} is made to its own offerer`);
  }
  // A device has at most one pending offer, in the world as after every step.
  const offered = Object.values(world.offers ?? {}).map((o) => o.device);
  if (new Set(offered).size !== offered.length) fail('worlds.json: a device has two pending offers');

  const codes = new Set();
  const ops = new Set();
  const modes = new Set();
  const actions = new Set();
  const switchesUsed = new Set();
  const states = new Set();
  let total = 0;
  const data = read('offers.json');
  if (data.contract !== CONTRACT_VERSION) fail(`offers.json names ${data.contract}, the reference models ${CONTRACT_VERSION}`);
  for (const c of data.cases) {
    total++;
    if (c.world !== WORLD) { fail(`${c.id}: runs in ${c.world}, not ${WORLD}`); continue; }
    const before = failures;
    const { errors } = replayCase(c, world, schemaValidator, (w) => new OffersBackend(w), 'invariant');
    for (const e of errors) fail(e);
    // A case that cannot fail proves nothing.
    for (const [i, s] of c.steps.entries()) if (s.request && !s.expect?.status) fail(`${c.id} step ${i + 1}: a request that expects no status`);
    // An accept is shown by what it changed: a case that accepts reads GET /devices after it.
    const firstAccept = c.steps.findIndex((s) => s.request?.operation === 'acceptAssignmentOffer' && s.expect?.status === 200);
    if (firstAccept >= 0 && !c.steps.slice(firstAccept + 1).some((s) => s.request?.operation === 'listDevices')) fail(`${c.id}: accepts an offer and never reads GET /devices afterwards`);
    // A refused answer is shown to change nothing: a case that is refused an accept reads GET /devices after it.
    const refusedAccept = c.steps.findIndex((s) => s.request?.operation === 'acceptAssignmentOffer' && s.expect?.status >= 400);
    if (refusedAccept >= 0 && !c.steps.slice(refusedAccept + 1).some((s) => s.request?.operation === 'listDevices')) fail(`${c.id}: refuses an accept and never reads GET /devices afterwards`);
    for (const s of c.steps) {
      if (s.action) { actions.add(s.action); if (s.action === 'set-switch') switchesUsed.add(s.args.switch); continue; }
      ops.add(s.request.operation);
      if (s.request.csrf) modes.add(`${s.request.operation}:csrf:${s.request.csrf}`);
      if (s.request.origin) modes.add(`${s.request.operation}:origin:${s.request.origin}`);
      if (s.expect.body?.['/code']) codes.add(s.expect.body['/code']);
      if (s.expect.body?.['/state']) states.add(s.expect.body['/state']);
      for (const mm of s.expect.match ?? []) if (mm.where['/state']) states.add(mm.where['/state']);
    }
    if (failures === before) ok(`${dir}/cases/offers.json ${c.id}`);
  }
  if (total < MIN_CASES) fail(`${total} cases execute, at least ${MIN_CASES} are required`);
  else ok(`${total} device assignment offer cases executed by the reference`);
  for (const op of [...OFFER_OPERATIONS, 'getSession', 'listDevices', 'listIdentities']) if (!ops.has(op)) fail(`no case exercises ${op}`);
  for (const op of OFFER_WRITE_OPERATIONS) for (const mode of ['csrf:wrong', 'origin:foreign']) if (!modes.has(`${op}:${mode}`)) fail(`no case refuses ${op} for ${mode}`);
  for (const code of [...Object.keys(OFFER_REFUSALS), 'conflict', 'not_found', 'unauthenticated', 'csrf_failed', 'origin_rejected']) if (!codes.has(code)) fail(`no case asserts the refusal ${code}`);
  for (const a of ['advance-clock', 'expire-offers', 'withdraw-offer', 'lose-assign-right', 'leave-fleet', 'set-update', 'set-switch']) if (!actions.has(a)) fail(`no case uses the action ${a}`);
  if (!switchesUsed.has('assignment_offers')) fail('no case uses the switch assignment_offers');
  for (const st of ['pending', 'accepted', 'declined']) if (!states.has(st)) fail(`no case asserts the state ${st}`);
  return { checked, failures };
}
