// Executes the Reader API's chat send extension cases (contracts/reader-api/v1/cases: identities, budget, scope, paths,
// compat) against the reference Backend of reader-chat-send-reference.mjs, in the format and with the replay rules of
// cases/README.md: world, clients, substitution of captures, status, schema, body pointers, matches. The static
// validation of the same files against the OpenAPI document is validate-reader-cases.mjs. After every step it checks
// two invariants that no expectation can forget: a key is transmitted at most once and never when it holds a local
// report, and no attempt appears in more than one history message. It also refuses a case that cannot fail (a step with
// no status, a case that never reads the history when it records something) and requires every refusal code, both new
// operations, every new member, every reason a relay is unavailable, a held attempt and both relay actions to be
// asserted or used by at least one case. Called from validate.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { ChatBackend, packetHash, REFUSALS, CONTRACT_VERSION, SEND_AUTHORIZATIONS, RELAY_REASONS } from './reader-chat-send-reference.mjs';

export const GROUPS = ['identities', 'budget', 'scope', 'paths', 'history', 'compat', 'relay'];
export const MIN_CASES = 15;
const VAR = /\$\{([a-z][a-z0-9_]*)\}/g;

const ptr = (doc, p) => {
  if (p === '') return doc;
  let cur = doc;
  for (const raw of p.slice(1).split('/')) {
    const k = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (cur === null || typeof cur !== 'object' || !(k in cur)) return undefined;
    cur = cur[k];
  }
  return cur;
};
const deep = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const subst = (v, caps) => {
  if (typeof v === 'string') {
    const whole = v.match(/^\$\{([a-z][a-z0-9_]*)\}$/);
    if (whole) { if (!(whole[1] in caps)) throw new Error(`\${${whole[1]}} used before it is captured`); return caps[whole[1]]; }
    return v.replace(VAR, (_, n) => { if (!(n in caps)) throw new Error(`\${${n}} used before it is captured`); return caps[n]; });
  }
  if (Array.isArray(v)) return v.map((x) => subst(x, caps));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, caps)]));
  return v;
};
const matches = (item, where) => Object.entries(where).every(([p, want]) => deep(ptr(item, p), want));

/** Replays one case against a fresh backend; returns { errors, backend }. */
export function replayCase(c, world, schemaValidator, mk = (w) => new ChatBackend(w), label = 'no-duplicate-RF invariant') {
  const errors = [];
  const backend = mk(world);
  const caps = {};
  const at = (i, extra = '') => `${c.id} step ${i + 1}${extra}`;
  for (const [i, s] of c.steps.entries()) {
    try {
      if (s.action) { backend.action(s.action, subst(s.args ?? {}, caps)); continue; }
      if (s.observe !== undefined) {
        // What the world's synthetic outside party received (for example the push service), as a list of records.
        const list = backend.observe(s.observe);
        const e = subst(s.expect, caps);
        if (e.count !== undefined && list.length !== e.count) errors.push(`${at(i)}: ${list.length} ${s.observe} observed, expected ${e.count}`);
        for (const m of e.match ?? []) {
          const n = list.filter((it) => matches(it, m.where)).length;
          const met = m.count !== undefined ? n === m.count : n >= m.at_least;
          if (!met) errors.push(`${at(i)}: ${n} ${s.observe} match ${JSON.stringify(m.where)}, expected ${m.count !== undefined ? m.count : `at least ${m.at_least}`}`);
        }
        continue;
      }
      const rq = subst(s.request, caps);
      const res = backend.handle(s.as ?? 'anonymous', rq);
      const e = subst(s.expect, caps);
      if (res.status !== e.status) { errors.push(`${at(i)}: status ${res.status}, expected ${e.status} (${JSON.stringify(res.body).slice(0, 200)})`); continue; }
      if (e.schema) {
        const v = schemaValidator(e.schema);
        if (!v(res.body)) errors.push(`${at(i)}: body does not match ${e.schema}: ${JSON.stringify(v.errors).slice(0, 300)}`);
      }
      for (const [h, want] of Object.entries(e.headers ?? {})) {
        const got = res.headers?.[h.toLowerCase()];
        if (want === 'present' ? got === undefined : want === 'absent' ? got !== undefined : got !== want) errors.push(`${at(i)}: header ${h} is ${JSON.stringify(got)}, expected ${want}`);
      }
      for (const [p, want] of Object.entries(e.body ?? {})) if (!deep(ptr(res.body, p), want)) errors.push(`${at(i)}: ${p} is ${JSON.stringify(ptr(res.body, p))}, expected ${JSON.stringify(want)}`);
      for (const [p, whole] of Object.entries(e.prefix_of ?? {})) { const got = ptr(res.body, p); if (typeof got !== 'string' || got.length === 0 || !whole.startsWith(got)) errors.push(`${at(i)}: ${p} is ${JSON.stringify(got)}, expected a prefix of ${JSON.stringify(whole)}`); }
      for (const m of e.match ?? []) {
        const arr = ptr(res.body, m.at);
        const n = Array.isArray(arr) ? arr.filter((it) => matches(it, m.where)).length : -1;
        if (m.count !== undefined ? n !== m.count : n < m.at_least) errors.push(`${at(i)}: ${n} items at ${m.at || '/'} match ${JSON.stringify(m.where)}, expected ${m.count !== undefined ? m.count : `at least ${m.at_least}`}`);
      }
      for (const [name, sel0] of Object.entries(s.capture ?? {})) {
        const sel = subst(sel0, caps);
        const v = typeof sel === 'string' ? ptr(res.body, sel) : ptr((ptr(res.body, sel.at) ?? []).find((it) => matches(it, sel.where)), sel.field);
        if (v === undefined) errors.push(`${at(i)}: nothing to capture as ${name}`); else caps[name] = v;
      }
      if (!e.schema && s.expect.schema !== null) errors.push(`${at(i)}: no schema`);
    } catch (err) { errors.push(`${at(i)}: ${err.message}`); }
    for (const m of backend.invariantErrors()) errors.push(`${at(i)}: ${label}: ${m}`);
    for (const m of backend.duplicateMessages()) errors.push(`${at(i)}: duplicate history: ${m}`);
  }
  return { errors, backend };
}

export function validateReaderChatSend(dir = 'reader-api/v1') {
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

  // One sendable identity per Companion; the others on it are receive-only delegates.
  const chat = worlds.worlds['chat-send'];
  const sendable = {};
  for (const [name, i] of Object.entries(chat?.identities ?? {})) if (i.device && i.send_authorization === 'authorized') (sendable[i.device] ??= []).push(name);
  for (const [dev, names] of Object.entries(sendable)) if (names.length > 1) fail(`the world puts ${names.length} sendable identities on one Companion (${dev}): ${names.join(', ')}`);

  const codes = new Set();
  const ops = new Set();
  const members = new Set();
  const values = new Set(); // every string an expectation names as a value
  const actions = new Set();
  let total = 0;
  for (const g of GROUPS) {
    const data = read(`${g}.json`);
    for (const c of data.cases) {
      total++;
      const world = worlds.worlds[c.world];
      if (!world) { fail(`${c.id}: unknown world ${c.world}`); continue; }
      const before = failures;
      const { errors, backend } = replayCase(c, world, schemaValidator);
      for (const e of errors) fail(e);
      // A case that cannot fail proves nothing.
      for (const [i, s] of c.steps.entries()) if (s.request && !s.expect?.status) fail(`${c.id} step ${i + 1}: a request that expects no status`);
      const wrote = c.steps.some((s) => s.request && ['createSendAttempt', 'reportLocalSend'].includes(s.request.operation) && [200, 201].includes(s.expect?.status) && s.expect.body?.['/status'] !== 'failed');
      if (wrote && !c.steps.some((s) => s.request?.operation === 'listMessages')) fail(`${c.id}: records a send and never reads the history`);
      for (const s of c.steps) {
        if (s.action) actions.add(s.action);
        if (!s.request) continue;
        for (const v of Object.values(s.expect.body ?? {})) if (typeof v === 'string') values.add(v);
        ops.add(s.request.operation);
        if (s.expect.body?.['/code']) codes.add(s.expect.body['/code']);
        for (const k of Object.keys(s.expect.body ?? {})) for (const seg of k.split('/')) members.add(seg);
        for (const k of Object.keys(s.request.body ?? {})) members.add(`request:${k}`);
        for (const k of Object.keys(s.request.query ?? {})) members.add(`request:${k}`);
        for (const sel of Object.values(s.capture ?? {})) for (const seg of (typeof sel === 'object' ? sel.field : sel).split('/')) members.add(seg);
        for (const m of s.expect.match ?? []) for (const k of Object.keys(m.where)) for (const seg of k.split('/')) members.add(seg);
      }
      if (backend.world !== world) fail(`${c.id}: the reference changed its world`);
      if (failures === before) ok(`${dir}/cases/${g}.json ${c.id}`);
    }
  }
  if (total < MIN_CASES) fail(`${total} cases execute, at least ${MIN_CASES} are required`);
  else ok(`${total} chat send extension cases executed by the reference`);
  for (const code of Object.keys(REFUSALS)) if (!codes.has(code)) fail(`no case asserts the refusal ${code}`);
  for (const op of ['getSendOptions', 'reportLocalSend', 'createSendAttempt', 'listIdentities', 'getSession']) if (!ops.has(op)) fail(`no case exercises ${op}`);
  for (const m of ['primary', 'send_authorization', 'paths', 'scope_id', 'budget', 'used_bytes', 'backend_transmissions', 'matched', 'attempt_id', 'send_extensions', 'heard', 'packet_hash', 'relay_origin', 'relay', 'expires_at']) {
    if (!members.has(m) && !members.has(`request:${m}`)) fail(`no case asserts the member ${m}`);
  }
  for (const a of SEND_AUTHORIZATIONS) if (!JSON.stringify(worlds.worlds['chat-send']).includes(`"${a}"`)) fail(`the world has no identity that is ${a}`);
  for (const reason of RELAY_REASONS) if (!values.has(reason)) fail(`no case asserts the relay reason ${reason}`);
  if (!values.has('duty_held')) fail('no case asserts a held attempt (duty_held)');
  for (const a of ['set-reachability', 'set-duty-cycle', 'set-owner', 'expire-held', 'set-already-heard']) if (!actions.has(a)) fail(`no case uses the action ${a}`);
  for (const code of ['relay_lost', 'relay_no_longer_eligible', 'duty_cycle_hold']) if (![...values].some((v) => v.startsWith(`${code}:`))) fail(`no case asserts the failure detail ${code}`);
  if (!ops.has('listMessages')) fail('no case reads the history');

  // The packet hash of a received packet (draft 26): the golden vectors, reproduced from their bytes by the reference.
  const vec = JSON.parse(readFileSync(join(dir, 'packet-hash-vectors.json'), 'utf8'));
  if (vec.contract !== CONTRACT_VERSION) fail(`packet-hash-vectors.json names ${vec.contract}, the reference models ${CONTRACT_VERSION}`);
  const seen = new Set();
  for (const v of vec.vectors) {
    let got;
    try { got = packetHash(v.payload_type, Buffer.from(v.payload_hex, 'hex'), v.path_len); } catch (e) { fail(`${v.id}: ${e.message}`); continue; }
    if (!/^([0-9a-f]{2})*$/.test(v.payload_hex)) fail(`${v.id}: payload_hex is not whole bytes of lowercase hex`);
    if ((v.payload_type === 9) !== ('path_len' in v)) fail(`${v.id}: path_len is present exactly for a TRACE packet`);
    if (!/^[0-9A-F]{16}$/.test(v.packet_hash)) fail(`${v.id}: ${v.packet_hash} is not 16 uppercase hex digits`);
    else if (got !== v.packet_hash) fail(`${v.id}: the reference computes ${got}, the vector says ${v.packet_hash}`);
    else ok(`${dir}/packet-hash-vectors.json ${v.id}`);
    if (seen.has(v.packet_hash)) fail(`${v.id}: two vectors share the hash ${v.packet_hash}`);
    seen.add(v.packet_hash);
  }
  if (vec.vectors.length < 3) fail(`${vec.vectors.length} packet hash vectors, at least 3 are required`);
  if (!vec.vectors.some((v) => v.payload_type === 9)) fail('no packet hash vector is a TRACE packet');
  // A case that names a packet hash names one of the vectors.
  for (const c of read('packethash.json').cases) {
    for (const st of c.steps) {
      const h = st.action === 'receive-channel-hash' ? st.args.packet_hash : undefined;
      if (h !== undefined && !seen.has(h)) fail(`${c.id}: ${h} is not the hash of a packet hash vector`);
    }
  }
  return { checked, failures };
}
