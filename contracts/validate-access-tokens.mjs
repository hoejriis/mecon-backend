// Validates the access tokens contract (contracts/access-tokens/v1): the OpenAPI document and its schemas against the
// reference, the profile against its schema and the reference, the standalone schemas against their examples, the
// fixtures against the schema of the answer they illustrate and against the body a case produces, the case files
// against their schema, and a replay of every case against the reference model of access-tokens-reference.mjs. A
// session lookup step is checked against the session lookup contract's own schemas (draft 9). A case that could prove
// nothing is refused: a request with no expectation, a case that ends on an action, a case citing no rule or one that
// does not exist. After every step of every case the reference's invariants are checked (no secret or hash where it must
// not be, every lifetime within its class's bounds, one audit entry per mint and per revoke). Every rule, every error
// code, every operation, every declared status, every class, every revocation reason and every way in must be asserted
// by a case. Called from validate.mjs.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  TokenService, mergeWorld, sha256, CONTRACT_VERSION, SESSION_LOOKUP_MAJOR, CLASSES, CLASS_LIFETIMES, EXPIRY_FLOOR_S, AREAS, ACCESS,
  RATE_DEFAULT_PER_MIN, RATE_CAP_PER_MIN, LAST_USED_GRANULARITY_S, SECRET_BITS, SECRET_PATTERN, LABEL_MAX, REVOKE_REASONS, REDACTED_REASONS, AUDIT_ACTIONS, ERRORS,
} from './access-tokens-reference.mjs';
import { majorOf } from './validate-common.mjs';

const DIR = 'access-tokens/v1';
/** True when `want` is contained in `have`: objects by key, arrays by length and element, scalars exactly. */
export function subset(want, have) {
  if (want === null || typeof want !== 'object') return want === have;
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => subset(w, have[i]));
  return have !== null && typeof have === 'object' && Object.entries(want).every(([k, v]) => subset(v, have[k]));
}
const OPERATION = { mint: 'mintToken', list: 'listTokens', revoke: 'revokeToken' };
const OK_SCHEMA = { mintToken: 'MintResult', listTokens: 'TokenList', revokeToken: 'Token' };
const PEEKS = ['audit', 'feed', 'frames', 'holds'];
const USE_STATUSES = { api: [200, 401, 403, 404, 429], hold: [101, 403], dfu: [200, 404] };

const HOST_OK = /(^|\.)(example\.org|example|test|invalid)$/;
// The private names are written in pieces so that this file carries none of them; a name here would be a leak of its own.
const j = (...parts) => parts.join('');
const PRIVATE_NAMES = new RegExp([j('dei', 'mos'), j('net', 'cup'), j('mecon', '\\.cloud'), j('hoe', 'jriis'), j('v3', 'test'), j('v4', 'test'), j('wio', 'test'), j('bil', 'bo'), j('\\be', 'dc\\b'), j('no', 'madic'), j('\\bos', 'lo\\b'), j('aar', 'hus'), j('\\/Us', 'ers\\/'), j('\\bF', '[1234]\\b')].join('|'), 'i');
/** A secret in a contract file is a counter or one digit repeated, never anything that could be a real one. */
const SYNTHETIC_SECRET = /^mtk_(0{40,}[0-9a-f]{1,24}|([0-9a-f])\2{63})$/;
export const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  if (PRIVATE_NAMES.test(text)) fail(`${name}: contains a private name`);
  for (const m of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi)) {
    const h = m[0].toLowerCase();
    if (/^\d+(\.\d+)+$/.test(h) || /^[a-z0-9-]+\.(json|mjs|md|yaml|yml)$/.test(h)) continue;
    if (/\.(com|cloud|dk|net|org|io|lan|local|app|dev|eu|me|info|biz|co)$/.test(h) && !HOST_OK.test(h)) fail(`${name}: contains a host name that is not reserved: ${h}`);
  }
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
  for (const m of text.matchAll(/mtk_[0-9a-f]{64}/g)) if (!SYNTHETIC_SECRET.test(m[0])) fail(`${name}: contains a secret that is not an obvious placeholder: ${m[0].slice(0, 12)}...`);
};

/** Replays one case against a fresh reference; returns the mismatch messages. `seen` collects what the case asserted. */
export function replayCase(c, ctx) {
  const { baseWorld, check, seen } = ctx;
  const errors = [];
  const d = new TokenService(mergeWorld(baseWorld, c.setup ?? {}));
  const vars = {};
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do}${s.via ? ` ${s.via}` : ''})`;
  const secretOf = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.secret : v);
  const idOf = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.id : v);
  c.steps.forEach((st, i) => {
    const where = at(i, st);
    let r;
    let op;
    const bearer = st.bearer === undefined ? {} : { bearer: secretOf(st.bearer) };
    switch (st.do) {
      case 'mint': op = 'mintToken'; r = d.mint(st.actor, st.body, bearer); if (st.as && r.body) vars[st.as] = { id: r.body.token.id, secret: r.body.secret }; break;
      case 'list': op = 'listTokens'; r = d.list(st.actor, bearer); break;
      case 'revoke': op = 'revokeToken'; r = d.revoke(st.actor, idOf(st.token), bearer); break;
      case 'use': {
        const secret = secretOf(st.token);
        if (st.via === 'api') r = d.useApi(secret, { area: st.area, write: st.write === true, device: st.device });
        else if (st.via === 'hold') r = d.useHold(secret, st.device);
        else if (st.via === 'dfu') r = d.useDfu(secret, st.job);
        else { errors.push(`${where}: unknown way in ${st.via}`); return; }
        const e = st.expect;
        if (!e) { errors.push(`${where}: a use with no expectation`); break; }
        if (!USE_STATUSES[st.via].includes(r.status)) errors.push(`${where}: status ${r.status} is not an answer of ${st.via}`);
        if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);
        seen.uses.add(`${st.via}:${r.status}`);
        if (r.error) {
          if (!check.Error(r.error)) errors.push(`${where}: error body: ${JSON.stringify(check.Error.errors)}`);
          if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);
          else seen.codes.add(e.code);
          if (e.retry_after_s !== r.retry_after_s) errors.push(`${where}: retry_after_s ${r.retry_after_s}, expected ${e.retry_after_s}`);
          if (e.retryable !== undefined && e.retryable !== r.error.retryable) errors.push(`${where}: retryable ${r.error.retryable}`);
          ctx.refusals[st.via].add(JSON.stringify({ status: r.status, code: r.error.code, message: r.error.message, retryable: r.error.retryable }));
        } else {
          if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);
          if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);
          if (st.via !== 'api' && r.status !== 200 && r.status !== 101) ctx.refusals[st.via].add(String(r.status));
        }
        if (e.fixture) ctx.fixtures[e.fixture] = r.error ?? r.body;
        break;
      }
      case 'lookup': {
        const body = { credential: secretOf(st.credential), purpose: st.purpose, origin: st.origin ?? null, sec_fetch_site: st.sec_fetch_site ?? null, ...(st.credential_kind ? { credential_kind: st.credential_kind } : {}) };
        r = d.lookup(body);
        const e = st.expect;
        if (!e) { errors.push(`${where}: a lookup with no expectation`); break; }
        if (check.LookupRequest && !check.LookupRequest(body)) errors.push(`${where}: the lookup request does not match the session lookup's LookupRequest: ${JSON.stringify(check.LookupRequest.errors)}`);
        if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);
        const schema = r.status === 200 ? check.Caller : check.Denied;
        if (schema && !schema(r.body)) errors.push(`${where}: the answer does not match the session lookup's ${r.status === 200 ? 'Caller' : 'Denied'}: ${JSON.stringify(schema.errors)}`);
        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);
        seen.lookups.add(r.status === 200 ? 'caller' : r.body.reason);
        if (r.status === 200 && 'csrf_token' in r.body) errors.push(`${where}: a CSRF token for an agent token`);
        break;
      }
      case 'tick': d.now += st.seconds; break;
      case 'world': {
        const actor = st.actor ?? 'system';
        if (st.op === 'disable') d.disableAccount(st.user, actor);
        else if (st.op === 'unadmin') d.users[st.user].admin = false;
        else if (st.op === 'readmin') d.users[st.user].admin = true;
        else if (st.op === 'assign') d.assignDevice(st.device, st.user, actor);
        else if (st.op === 'end_assignment') d.assignDevice(st.device, null, actor);
        else if (st.op === 'move_device') d.devices[st.device].fleet = st.fleet;
        else if (st.op === 'revoke_enrolment') d.revokeEnrolment(st.device, actor);
        else if (st.op === 'retire_device') d.retireDevice(st.device, actor);
        else if (st.op === 'remove_owner') d.removeOwner(st.fleet, st.user, actor);
        else if (st.op === 'transfer') d.transferFleet(st.fleet, st.from, st.to, actor);
        else errors.push(`${where}: unknown world action ${st.op}`);
        seen.world.add(st.op);
        break;
      }
      case 'peek': {
        const lists = { audit: d.audit, feed: d.feed, frames: d.frames, holds: d.holds };
        const list = lists[st.what];
        if (!list) { errors.push(`${where}: unknown peek ${st.what}`); break; }
        const e = st.expect;
        if (!e) { errors.push(`${where}: a peek that asserts nothing`); break; }
        if (e.count !== undefined && list.length !== e.count) errors.push(`${where}: ${list.length} ${st.what}, expected ${e.count}`);
        (e.items ?? []).forEach((want, k) => { if (!subset(want, list[k])) errors.push(`${where}: ${st.what}[${k}] is ${JSON.stringify(list[k])}, expected ${JSON.stringify(want)}`); });
        seen.peeks.add(st.what);
        break;
      }
      default: errors.push(`${where}: unknown step`);
    }
    if (OPERATION[st.do]) {
      const e = st.expect;
      if (!e) { errors.push(`${where}: a request with no expectation`); return; }
      if (!ctx.ops[op]) { errors.push(`${where}: operation ${op} is not in the document`); return; }
      seen.ops.add(op);
      if (!ctx.ops[op].statuses.includes(r.status)) errors.push(`${where}: status ${r.status} is not declared for ${op}`);
      else seen.statuses.add(`${op}:${r.status}`);
      if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);
      if (r.error) {
        if (!check.Error(r.error)) errors.push(`${where}: error body: ${JSON.stringify(check.Error.errors)}`);
        if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);
        else seen.codes.add(e.code);
      } else {
        if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);
        const schema = check[OK_SCHEMA[op]];
        if (!schema(r.body)) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}: ${JSON.stringify(schema.errors)}`);
        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);
        const records = op === 'mintToken' ? [r.body.token] : op === 'listTokens' ? r.body.tokens : [r.body];
        for (const rec of records) {
          if (!check.TokenStandalone(rec)) errors.push(`${where}: a record does not match schemas/token.schema.json: ${JSON.stringify(check.TokenStandalone.errors)}`);
          seen.classes.add(rec.class);
          if (rec.revoked_reason) seen.reasons.add(rec.revoked_reason);
          if (rec.class !== 'agent') {
            const hidden = REDACTED_REASONS.includes(rec.revoked_reason);
            if (hidden && rec.binding.device_id !== null) errors.push(`${where}: ${rec.id}, revoked with ${rec.revoked_reason}, still shows its device id`);
            if (!hidden && rec.binding.device_id === null) errors.push(`${where}: ${rec.id} hides its device id, and it is not revoked because its minter lost access`);
            if (hidden) seen.redacted.add(rec.revoked_reason);
          }
        }
        // Outside the answer of its own mint, no secret and no hash is in any answer.
        const text = JSON.stringify(op === 'mintToken' ? r.body.token : r.body);
        for (const s of d.issued) if (text.includes(s)) errors.push(`${where}: a secret is in the answer`);
        for (const row of d.tokens.values()) if (text.includes(row.hash)) errors.push(`${where}: the hash of a secret is in the answer`);
        if (op === 'mintToken' && r.body.token.id && d.tokens.get(r.body.token.id)?.hash !== sha256(r.body.secret)) errors.push(`${where}: the stored hash is not the SHA-256 of the secret`);
      }
      if (e.fixture) ctx.fixtures[e.fixture] = r.error ?? r.body;
      if (st.body !== undefined && op === 'mintToken') {
        const valid = check.MintRequest(st.body);
        if (st.schema_invalid && valid) errors.push(`${where}: marked schema_invalid, and the schema accepts it`);
        else if (!st.schema_invalid && !valid) errors.push(`${where}: request body does not match MintRequest: ${JSON.stringify(check.MintRequest.errors)}`);
      } else if (st.schema_invalid) errors.push(`${where}: schema_invalid on a step with no request body`);
    }
    for (const m of d.invariants()) errors.push(`${where}: ${m}`);
  });
  const last = c.steps[c.steps.length - 1];
  if (!last.expect) errors.push(`${c.id}: the case does not end on an assertion`);
  for (const a of d.audit) {
    if (!check.AuditEntry(a)) errors.push(`${c.id}: an audit entry does not match AuditEntry in the document: ${JSON.stringify(a)}`);
    if (!check.AuditStandalone(a)) errors.push(`${c.id}: an audit entry does not match schemas/audit-entry.schema.json: ${JSON.stringify(a)}`);
    if (a.action === 'token_revoked') seen.reasons.add(a.reason);
  }
  if (check.RevocationItem) for (const item of d.feed) if (!check.RevocationItem(item)) errors.push(`${c.id}: a feed item does not match the session lookup's RevocationItem`);
  return errors;
}

/** Compiles the document and its schemas and reads the world; shared by the validation and by the fixture generator. */
export function buildContext(dir = DIR) {
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const fixRef = (s) => JSON.parse(JSON.stringify(s).replaceAll('"#/components/', '"openapi#/components/'));
  const check = {};
  for (const name of Object.keys(doc.components.schemas)) check[name] = ajv.compile(fixRef({ $ref: `#/components/schemas/${name}` }));
  const tokenSchema = readJson('schemas/token.schema.json');
  ajv.addSchema(tokenSchema);
  check.TokenStandalone = ajv.getSchema(tokenSchema.$id);
  check.AuditStandalone = ajv.compile(readJson('schemas/audit-entry.schema.json'));
  // The session lookup contract's own schemas, when it is beside this one: every lookup a case makes must fit them.
  const lookupPath = join(dir, '../../session-lookup/v1/openapi.yaml');
  let lookupDoc = null;
  if (existsSync(lookupPath)) {
    lookupDoc = parse(readFileSync(lookupPath, 'utf8'));
    ajv.addSchema({ $id: 'session-lookup', components: lookupDoc.components });
    const ref = (s) => JSON.parse(JSON.stringify(s).replaceAll('"#/components/', '"session-lookup#/components/'));
    for (const name of ['LookupRequest', 'Caller', 'Denied', 'RevocationItem']) check[name] = ajv.compile(ref({ $ref: `#/components/schemas/${name}` }));
  }
  const ops = {};
  for (const item of Object.values(doc.paths)) for (const o of Object.values(item)) ops[o.operationId] = { statuses: Object.keys(o.responses).map(Number), op: o };
  const worldFile = readJson('cases/world.json');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && !['cases.schema.json', 'world.json'].includes(f)).sort();
  const files = Object.fromEntries(caseFiles.map((f) => [f, readJson(`cases/${f}`)]));
  const seen = { redacted: new Set(), ops: new Set(), statuses: new Set(), codes: new Set(), classes: new Set(), reasons: new Set(), uses: new Set(), lookups: new Set(), peeks: new Set(), world: new Set() };
  const refusals = { api: new Set(), hold: new Set(), dfu: new Set() };
  const fixtures = {};
  return { ajv, doc, lookupDoc, fixRef, check, ops, worldFile, baseWorld: worldFile.world, caseFiles, files, seen, refusals, fixtures, readJson };
}

/** Replays every case and returns the bodies the cases mark as fixtures. */
export function produceFixtures(dir = DIR) {
  const ctx = buildContext(dir);
  const errors = [];
  for (const f of Object.values(ctx.files)) for (const c of f.cases) errors.push(...replayCase(c, ctx));
  return { fixtures: ctx.fixtures, errors };
}

export function validateAccessTokens(dir = DIR, { write = false } = {}) {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `access-tokens/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `access-tokens/v1/${m}`); };
  const context = buildContext(dir);
  const { ajv, doc, lookupDoc, fixRef, check, ops, readJson, files, caseFiles, seen, refusals, fixtures } = context;
  const contract = `mecon-access-tokens/${doc.info.version}`;
  if (doc.info.version !== CONTRACT_VERSION) fail(`openapi.yaml version ${doc.info.version} is not the reference's ${CONTRACT_VERSION}`);

  // the document against the reference
  const S = doc.components.schemas;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(S.Error.properties.code.enum, Object.keys(ERRORS))) fail('openapi.yaml Error codes differ from the reference');
  if (!same(S.TokenClass.enum, CLASSES)) fail('openapi.yaml classes differ from the reference');
  if (!same(S.Area.enum, AREAS)) fail('openapi.yaml areas differ from the reference');
  if (!same(S.AgentBinding.properties.access.enum, ACCESS)) fail('openapi.yaml access differs from the reference');
  if (!same(S.RevocationReason.enum, REVOKE_REASONS)) fail('openapi.yaml revocation reasons differ from the reference');
  if (!same(S.AuditEntry.properties.action.enum, AUDIT_ACTIONS)) fail('openapi.yaml audit actions differ from the reference');
  if (S.Secret.pattern !== SECRET_PATTERN) fail('openapi.yaml secret pattern differs from the reference');
  for (const v of S.MintRequest.oneOf) {
    const cls = v.properties.class.const;
    const life = CLASS_LIFETIMES[cls];
    if (!life) { fail(`openapi.yaml MintRequest has a class the reference does not: ${cls}`); continue; }
    if (v.properties.expires_in_s.minimum !== EXPIRY_FLOOR_S || v.properties.expires_in_s.maximum !== life.cap_s) fail(`openapi.yaml MintRequest bounds the expiry of ${cls} otherwise than the reference`);
    if (v.properties.label.maxLength !== LABEL_MAX) fail(`openapi.yaml MintRequest bounds the label of ${cls} otherwise than the reference`);
    if ((cls === 'agent') !== ('rate_limit_per_min' in v.properties)) fail(`openapi.yaml MintRequest: only an agent token has a rate limit (${cls})`);
    if (cls === 'agent' && v.properties.rate_limit_per_min.maximum !== RATE_CAP_PER_MIN) fail('openapi.yaml MintRequest caps the rate limit otherwise than the reference');
  }
  if (S.MintRequest.oneOf.length !== CLASSES.length) fail('openapi.yaml MintRequest has another number of classes than the reference');
  for (const name of ['Token', 'AuditEntry', 'TokenList']) if (/secret|hash/.test(JSON.stringify(S[name].properties))) fail(`openapi.yaml ${name} has a member for the secret or its hash`);
  for (const [name, o] of Object.entries(ops)) if (!o.op.responses['401']) fail(`${name}: no 401 declared`);
  for (const [name, o] of Object.entries(ops)) if (!o.op.responses['403']) fail(`${name}: no 403 declared (token_cannot_mint)`);
  ok(`openapi.yaml (${Object.keys(ops).length} operations; codes, classes, areas, reasons, audit actions and the bounds of each class equal the reference's)`);

  // the session lookup major this contract presents its agent tokens through; what it needs of the document is checked member by member
  if (!lookupDoc) fail('session-lookup/v1/openapi.yaml is not beside this contract');
  else {
    if (majorOf(lookupDoc.info.version) !== SESSION_LOOKUP_MAJOR) fail(`session-lookup/v1 is ${lookupDoc.info.version}, this contract presents agent tokens through major ${SESSION_LOOKUP_MAJOR}`);
    const L = lookupDoc.components.schemas;
    if (!same(L.LookupRequest.properties.credential_kind?.enum, ['cookie', 'agent_token']) || L.LookupRequest.properties.credential_kind?.default !== 'cookie') fail('session-lookup LookupRequest has no credential_kind of cookie (default) and agent_token');
    if (!same(L.Caller.properties.credential?.enum, ['session', 'agent_token']) || L.Caller.required.includes('credential')) fail('session-lookup Caller has no optional credential of session and agent_token');
    if (!L.Denied.properties.reason.enum.includes('out_of_scope')) fail('session-lookup Denied has no out_of_scope');
    if (!same(Object.keys(L.Caller.properties.capabilities.properties).filter((a) => AREAS.includes(a)), AREAS)) fail('an area of this contract is not a capability of the session lookup');
    if (!/\|\s*`out_of_scope`\s*\|/.test(lookupDoc.info.description)) fail('session-lookup has no row for out_of_scope in its facade table');
    ok(`session-lookup/v1 major ${SESSION_LOOKUP_MAJOR} (credential_kind, credential, out_of_scope and the areas)`);
  }

  // the profile
  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  if (profile.session_lookup_major !== SESSION_LOOKUP_MAJOR) fail('profile.json session lookup major differs from the reference');
  if (!same(profile.classes.map((x) => [x.class, x.default_s, x.cap_s]), CLASSES.map((cls) => [cls, CLASS_LIFETIMES[cls].default_s, CLASS_LIFETIMES[cls].cap_s]))) fail('profile.json classes differ from the reference');
  for (const x of profile.classes) if (x.default_s > x.cap_s || x.default_s < EXPIRY_FLOOR_S) fail(`profile.json: the default of ${x.class} is outside its bounds`);
  if (!same(profile.areas, AREAS) || !same(profile.access, ACCESS)) fail('profile.json areas or access differ from the reference');
  if (!same(profile.errors, ERRORS)) fail('profile.json errors differ from the reference');
  if (!same(profile.revoke_reasons, REVOKE_REASONS) || !same(profile.audit_actions, AUDIT_ACTIONS)) fail('profile.json reasons or audit actions differ from the reference');
  if (!same(profile.parameters, { expiry_floor_s: EXPIRY_FLOOR_S, rate_default_per_min: RATE_DEFAULT_PER_MIN, rate_cap_per_min: RATE_CAP_PER_MIN, last_used_granularity_s: LAST_USED_GRANULARITY_S, secret_bits: SECRET_BITS, label_max: LABEL_MAX })) fail('profile.json parameters differ from the reference');
  if (profile.secret_pattern !== SECRET_PATTERN) fail('profile.json secret pattern differs from the reference');
  if (SECRET_BITS !== 256 || !/\{64\}/.test(SECRET_PATTERN)) fail('the secret is not 256 bits in 64 hexadecimal digits');
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(join(dir, '../..', v))) fail(`builds_on.${k}: ${v} is not a contract directory`);
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(`decision ${dc.id} cites a rule that does not exist: ${r}`);
  ok('profile.json (equal to the reference)');

  // the standalone schemas and their examples
  const ex = readJson('fixtures/examples.json');
  if (!check.AuditStandalone(ex.audit_entry) || !check.AuditEntry(ex.audit_entry)) fail('the golden audit entry does not match both schemas');
  for (const n of ['token_record', 'token_record_device']) if (!check.TokenStandalone(ex[n]) || !check.Token(ex[n])) fail(`${n} does not match both token schemas: ${JSON.stringify(check.TokenStandalone.errors)}`);
  for (const [name, bad] of Object.entries(ex.invalid)) {
    const v = name.startsWith('audit') ? check.AuditStandalone : check.TokenStandalone;
    if (v(bad)) fail(`the schema must refuse ${name}`);
  }
  ok(`schemas/audit-entry.schema.json, schemas/token.schema.json and fixtures/examples.json (${Object.keys(ex.invalid).length} documents refused)`);

  // the world and the README
  const { worldFile } = context;
  if (worldFile.contract !== contract) fail(`cases/world.json names ${worldFile.contract}, the document is ${contract}`);
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const fixtureFiles = readdirSync(join(dir, 'fixtures')).filter((f) => f.endsWith('.json')).sort();
  const schemaFiles = readdirSync(join(dir, 'schemas')).filter((f) => f.endsWith('.json')).sort();
  const allFiles = ['openapi.yaml', 'profile.json', 'profile.schema.json', ...schemaFiles.map((f) => `schemas/${f}`), ...fixtureFiles.map((f) => `fixtures/${f}`), 'cases/cases.schema.json', 'cases/world.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of allFiles) if (!readme.includes(`\`${f}\``)) fail(`README.md does not reference ${f}`);
  for (const r of profile.rules) if (!readme.includes(`\`${r.id}\``)) fail(`README.md does not state the rule ${r.id}`);
  for (const dc of profile.decisions) if (!readme.includes(`\`${dc.id}\``)) fail(`README.md does not state the decision ${dc.id}`);
  for (const o of profile.open_choices) if (!readme.includes(o.question)) fail(`README.md does not state the open choice ${o.id}`);
  if (!/## Open choices for the owner\n\n(None|[^|\n]*\n\n\|)/.test(readme)) fail('README.md has no "Open choices for the owner" section');
  for (const [name, text] of [['README.md', readme], ['profile.json', JSON.stringify(profile)], ['openapi.yaml', readFileSync(join(dir, 'openapi.yaml'), 'utf8')], ['cases/world.json', JSON.stringify(worldFile)], ['fixtures/examples.json', JSON.stringify(ex)]]) scan(name, text, fail);
  ok('README.md references every file, rule and decision; no unreserved host name, issue number, private name, token or secret that is not a placeholder');

  // the cases
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const ids = new Set();
  const cited = new Set();
  let caseCount = 0;
  for (const f of caseFiles) {
    const cf = files[f];
    const before = failures;
    scan(`cases/${f}`, JSON.stringify(cf), fail);
    if (!caseSchema(cf)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (cf.contract !== contract) fail(`cases/${f} names ${cf.contract}, the document is ${contract}`);
    for (const c of cf.cases) {
      caseCount++;
      if (ids.has(c.id)) fail(`${c.id}: id repeats`);
      ids.add(c.id);
      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }
      let replayed;
      try { replayed = replayCase(c, context); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.stack}`]; }
      for (const m of replayed) fail(m);
    }
    if (failures === before) ok(`cases/${f} (${cf.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r)) fail(`no case exercises the rule ${r}`);
  for (const code of Object.keys(ERRORS)) if (!seen.codes.has(code)) fail(`no case asserts the error code ${code}`);
  for (const op of Object.keys(ops)) {
    if (!seen.ops.has(op)) fail(`no case calls ${op}`);
    for (const s of ops[op].statuses) if (!seen.statuses.has(`${op}:${s}`)) fail(`${op} declares ${s} and no case produces it`);
  }
  for (const cls of CLASSES) if (!seen.classes.has(cls)) fail(`no case mints a ${cls} token`);
  for (const r of REVOKE_REASONS) if (!seen.reasons.has(r)) fail(`no case revokes a token with the reason ${r}`);
  for (const r of REDACTED_REASONS) if (!seen.redacted.has(r)) fail(`no case lists a device token revoked with ${r}, its device id hidden`);
  for (const [via, statuses] of Object.entries(USE_STATUSES)) for (const s of statuses) if (!seen.uses.has(`${via}:${s}`)) fail(`no case is answered ${s} at ${via}`);
  for (const l of ['caller', 'unknown', 'out_of_scope']) if (!seen.lookups.has(l)) fail(`no lookup is answered ${l}`);
  for (const p of PEEKS) if (!seen.peeks.has(p)) fail(`no case reads the ${p}`);
  for (const w of ['disable', 'revoke_enrolment', 'retire_device', 'remove_owner', 'end_assignment', 'assign', 'transfer']) if (!seen.world.has(w)) fail(`no case makes the change ${w}`);
  // One refusal per way in, whatever the reason: an unknown, expired, revoked or unbound token are not told apart.
  const unauth = [...refusals.api].map((x) => JSON.parse(x)).filter((x) => x.status === 401);
  if (new Set(unauth.map((x) => JSON.stringify(x))).size > 1) fail(`the facade answers an unusable token in more than one way: ${JSON.stringify(unauth)}`);
  if (refusals.hold.size > 1) fail(`the hold socket refuses in more than one way: ${[...refusals.hold]}`);
  if (refusals.dfu.size > 1) fail(`the DFU fetch refuses in more than one way: ${[...refusals.dfu]}`);
  ok(`every rule is cited; every error code, operation, declared status, class, reason and way in is asserted (${caseCount} cases)`);

  // the fixtures: each is referenced by the document, validates against the answer it illustrates, and is the body a case produces
  const refs = new Map();
  const collect = (node) => {
    for (const media of Object.values(node?.content ?? {})) for (const e of Object.values(media.examples ?? {})) if (e.externalValue) refs.set(e.externalValue.replace(/^fixtures\//, ''), media.schema);
  };
  for (const item of Object.values(doc.paths)) for (const o of Object.values(item)) { collect(o.requestBody); for (const r of Object.values(o.responses)) collect(r.$ref ? doc.components.responses[r.$ref.split('/').pop()] : r); }
  for (const r of Object.values(doc.components.responses)) collect(r);
  for (const f of fixtureFiles) if (f !== 'examples.json' && !refs.has(f)) fail(`fixture not referenced by any operation: ${f}`);
  for (const [f, schema] of refs) {
    const path = join(dir, 'fixtures', f);
    if (!existsSync(path) && !write) { fail(`the document references fixtures/${f}, which does not exist`); continue; }
    const name = f.replace(/\.json$/, '');
    if (!(name in fixtures)) { fail(`no case produces the fixture ${name}`); continue; }
    if (write) { writeFileSync(path, `${JSON.stringify(fixtures[name], null, 1)}\n`); continue; }
    const body = readJson(`fixtures/${f}`);
    if (!ajv.compile(fixRef(schema))(body)) fail(`fixtures/${f} does not match the schema of the answer it illustrates`);
    if (JSON.stringify(body) !== JSON.stringify(fixtures[name])) fail(`fixtures/${f} is not the body the case produces`);
    scan(`fixtures/${f}`, JSON.stringify(body), fail);
  }
  for (const name of Object.keys(fixtures)) if (!refs.has(`${name}.json`)) fail(`a case produces the fixture ${name}, which the document does not reference`);
  ok(`fixtures (${refs.size} referenced by the document, each equal to the body a case produces)`);
  return { checked, failures, cases: caseCount, fixtures };
}

if (process.argv[1]?.endsWith('validate-access-tokens.mjs')) {
  const r = validateAccessTokens();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
