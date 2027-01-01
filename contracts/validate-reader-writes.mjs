// Executes the Reader API's contact and channel write cases (contracts/reader-api/v1/cases: contacts, channels) against
// the reference Backend of reader-writes-reference.mjs, in the format and with the replay rules of cases/README.md.
// The static validation of the same files against the OpenAPI document is validate-reader-cases.mjs. After every step the
// replay checks what no expectation can forget: no key appears in an answer or in the Backend's log, slot 0 of a
// Companion stays the public channel, no Companion holds more than it has room for or the same thing twice, only an
// offline Companion has a write waiting, and every write lands on the Companion of the identity it names. It also
// refuses a case that cannot fail (a request that expects no status) and requires every refusal, every way a device
// write ends, every source of a contact and of a channel, every operation and every new member to be asserted or used
// by at least one case. Called from validate.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { replayCase } from './validate-reader-chat-send.mjs';
import { WritesBackend, REFUSALS, FAILURES, CONTRACT_VERSION, WRITE_OPERATIONS } from './reader-writes-reference.mjs';

export const GROUPS = ['contacts', 'channels'];
export const MIN_CASES = 40;
export const NEW_OPERATIONS = ['addContact', 'updateContact', 'removeContact', 'listChannelCatalogue', 'addChannel', 'leaveChannel', 'createChannelInvite', 'getDeviceWrite'];

export function validateReaderWrites(dir = 'reader-api/v1') {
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
  const world = worlds.worlds['contact-channel-writes'];
  if (!world) { fail('worlds.json has no contact-channel-writes world'); return { checked, failures }; }

  const codes = new Set();
  const ops = new Set();
  const members = new Set();
  const values = new Set();
  const actions = new Set();
  const sources = new Set();
  const modes = new Set();
  const switchesUsed = new Set();
  const headersSeen = new Set();
  const details = [];
  let total = 0;
  for (const g of GROUPS) {
    const data = read(`${g}.json`);
    for (const c of data.cases) {
      total++;
      if (c.world !== 'contact-channel-writes') { fail(`${c.id}: runs in ${c.world}, not contact-channel-writes`); continue; }
      const before = failures;
      const { errors } = replayCase(c, world, schemaValidator, (w) => new WritesBackend(w), 'invariant');
      for (const e of errors) fail(e);
      for (const [i, s] of c.steps.entries()) if (s.request && !s.expect?.status) fail(`${c.id} step ${i + 1}: a request that expects no status`);
      for (const s of c.steps) {
        if (s.action) { actions.add(s.action); if (s.action === 'set-switch') switchesUsed.add(s.args.switch); continue; }
        for (const h of Object.keys(s.expect?.headers ?? {})) headersSeen.add(h.toLowerCase());
        ops.add(s.request.operation);
        if (s.request.csrf) modes.add(`csrf:${s.request.csrf}`);
        if (s.request.origin) modes.add(`origin:${s.request.origin}`);
        if (s.expect.body?.['/code']) codes.add(s.expect.body['/code']);
        for (const [k, v] of Object.entries(s.expect.body ?? {})) { if (typeof v === 'string') values.add(v); if (k.endsWith('/detail') && typeof v === 'string') details.push(v); }
        for (const k of Object.keys(s.expect.body ?? {})) for (const seg of k.split('/')) members.add(seg);
        for (const k of Object.keys(s.request.body ?? {})) members.add(`request:${k}`);
        if (s.request.body?.source?.kind) sources.add(s.request.body.source.kind);
        for (const k of Object.keys(s.request.body?.source ?? {})) members.add(`request:${k}`);
        for (const sel of Object.values(s.capture ?? {})) for (const seg of (typeof sel === 'object' ? sel.field : sel).split('/')) members.add(seg);
        for (const m of s.expect.match ?? []) for (const k of Object.keys(m.where)) for (const seg of k.split('/')) members.add(seg);
      }
      if (failures === before) ok(`${dir}/cases/${g}.json ${c.id}`);
    }
  }
  if (total < MIN_CASES) fail(`${total} cases execute, at least ${MIN_CASES} are required`);
  else ok(`${total} contact and channel write cases executed by the reference`);
  for (const code of Object.keys(REFUSALS)) if (!codes.has(code)) fail(`no case asserts the refusal ${code}`);
  for (const code of ['csrf_failed', 'origin_rejected', 'unauthenticated', 'not_found', 'conflict', 'invalid', 'throttled']) if (!codes.has(code)) fail(`no case asserts the refusal ${code}`);
  for (const op of NEW_OPERATIONS) if (!ops.has(op)) fail(`no case exercises ${op}`);
  for (const op of WRITE_OPERATIONS) for (const mode of ['csrf:wrong', 'origin:foreign']) if (!c_uses(data_all(read), op, mode)) fail(`no case refuses ${op} for ${mode}`);
  for (const mode of ['csrf:wrong', 'csrf:absent', 'origin:foreign']) if (!modes.has(mode)) fail(`no case uses ${mode}`);
  for (const k of ['contact', 'public_key', 'link', 'catalogue', 'key', 'invite']) if (!sources.has(k)) fail(`no case adds from a ${k} source`);
  for (const st of ['queued', 'applied', 'failed']) if (!values.has(st)) fail(`no case asserts the device write status ${st}`);
  for (const f of FAILURES) if (!details.some((d) => d.startsWith(`${f}:`))) fail(`no case asserts the failure ${f}`);
  for (const k of ['contact_add', 'contact_remove', 'channel_add', 'channel_leave']) if (!values.has(k)) fail(`no case asserts the device write kind ${k}`);
  for (const m of ['label', 'revision', 'favourite', 'can_share', 'hash', 'joined', 'slot', 'device_write', 'contact', 'channel', 'invite', 'channel_id', 'request:expected_revision', 'request:key', 'request:link', 'request:public_key', 'request:identity_id', 'request:source', 'max_uses', 'request:max_uses', 'request:expires_in_s']) {
    if (!members.has(m)) fail(`no case asserts the member ${m}`);
  }
  if (!headersSeen.has('retry-after')) fail('no case asserts Retry-After on a throttled answer');
  for (const sw of ['contact_channel_writes', 'invite_max_uses', 'invite_throttle']) if (!switchesUsed.has(sw)) fail(`no case uses the switch ${sw}`);
  for (const a of ['set-reachability', 'read-inventory', 'expire-device-writes', 'expire-invites', 'set-switch']) if (!actions.has(a)) fail(`no case uses the action ${a}`);
  return { checked, failures };
}

const data_all = (read) => GROUPS.flatMap((g) => read(`${g}.json`).cases);
/** Whether some case sends this operation in this CSRF or origin mode. */
const c_uses = (cases, op, mode) => { const [k, v] = mode.split(':'); return cases.some((c) => c.steps.some((s) => s.request?.operation === op && s.request[k] === v)); };
export { replayCase };
